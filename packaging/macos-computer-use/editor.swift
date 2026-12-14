import AppKit
import Security
import ScreenCaptureKit

enum Refused: String, Error {
    case permission, graphicalSession, activationFailed, windowServerMissing, inventoryMissing, inventoryFailed
    case wrongWindow, windowHidden, geometryChanged, imageFailed
    case staleFrame, focusRequired, humanActive, unsupportedInput, invalidInput
}

struct EditorFence {
    let window: Int
    private(set) var revision = 0
    private(set) var humanUntil = ContinuousClock.now

    mutating func localInput() {
        humanUntil = ContinuousClock.now + .milliseconds(650)
        revision += 1
    }

    func verify(window: Int, revision: Int) throws {
        guard self.window == window else { throw Refused.wrongWindow }
        guard self.revision == revision else { throw Refused.staleFrame }
    }

    mutating func authorizeEdit(window: Int, revision: Int) throws {
        try verify(window: window, revision: revision)
        self.revision += 1
    }
}

@MainActor
final class EditorWindow: NSWindow {
    var fence: EditorFence?
    var localInput: ((Int) -> Void)?
    var closed: (() -> Void)?

    override func close() {
        closed?()
        super.close()
    }

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .keyDown, .keyUp, .flagsChanged, .leftMouseDown, .leftMouseUp, .leftMouseDragged,
            .rightMouseDown, .rightMouseUp, .rightMouseDragged, .otherMouseDown, .otherMouseUp,
            .otherMouseDragged, .scrollWheel:
            fence?.localInput()
            if let revision = fence?.revision { localInput?(revision) }
        default:
            break
        }
        super.sendEvent(event)
    }

    func framePNG(revision: Int) async throws -> Data {
        guard CGPreflightScreenCaptureAccess() else { throw Refused.permission }
        let id = windowNumber
        let bounds = frame
        guard let windowID = CGWindowID(exactly: id), id > 0 else { throw Refused.windowServerMissing }
        let owner = ProcessInfo.processInfo.processIdentifier
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        var lastFailure = Refused.windowServerMissing
        repeat {
            try verifyFrame(id: id, bounds: bounds, revision: revision)
            let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]]
            if info?.contains(where: {
                ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID &&
                    ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == owner
            }) == true {
                lastFailure = .inventoryMissing
                let content: SCShareableContent
                do {
                    content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                } catch {
                    throw Refused.inventoryFailed
                }
                if let ownWindow = content.windows.first(where: {
                    $0.windowID == windowID && $0.owningApplication?.processID == owner
                }) {
                    try verifyFrame(id: id, bounds: bounds, revision: revision)
                    return try await capture(ownWindow, id: id, bounds: bounds, revision: revision)
                }
            }
            try await Task.sleep(for: .milliseconds(100))
        } while clock.now < deadline
        throw lastFailure
    }

    private func verifyFrame(id: Int, bounds: NSRect, revision: Int) throws {
        guard isVisible else { throw Refused.windowHidden }
        guard windowNumber == id, let fence else { throw Refused.wrongWindow }
        guard frame == bounds else { throw Refused.geometryChanged }
        try fence.verify(window: id, revision: revision)
    }

    private func capture(_ target: SCWindow, id: Int, bounds: NSRect, revision: Int) async throws -> Data {
        let configuration = SCStreamConfiguration()
        configuration.width = 640
        configuration.height = 360
        configuration.showsCursor = false
        let filter = SCContentFilter(desktopIndependentWindow: target)
        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        } catch {
            throw Refused.imageFailed
        }
        guard CGPreflightScreenCaptureAccess() else { throw Refused.permission }
        try verifyFrame(id: id, bounds: bounds, revision: revision)
        guard image.width == 640, image.height == 360,
            let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
            png.count <= 4 * 1024 * 1024 else { throw Refused.imageFailed }
        return png
    }

}

struct Input: Decodable, Sendable {
    let kind: String
    let text: String?
    let key: String?
}

struct Request: Decodable, Sendable {
    let id: Int
    let op: String
    let revision: Int?
    let input: Input?
}

struct Reply: Encodable, Sendable {
    var id: Int? = nil
    var event: String? = nil
    var ok: Bool? = nil
    var code: String? = nil
    var revision: Int? = nil
    var width: Int? = nil
    var height: Int? = nil
    var mode: String? = nil
    var png: Data? = nil
}

final class Output: Sendable {
    private let queue = DispatchQueue(label: "ponderosa.editor.output")
    private let pending = DispatchSemaphore(value: 8)

    func send(_ reply: Reply, exitAfter: Bool = false) {
        guard pending.wait(timeout: .now()) == .success else { exit(1) }
        queue.async {
            defer { self.pending.signal() }
            guard var bytes = try? JSONEncoder().encode(reply) else { exit(1) }
            bytes.append(10)
            let watchdog = DispatchWorkItem { exit(1) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 4, execute: watchdog)
            do { try FileHandle.standardOutput.write(contentsOf: bytes) }
            catch { exit(1) }
            watchdog.cancel()
            if exitAfter { exit(0) }
        }
    }
}

func readPipe(_ descriptor: Int32, into bytes: inout [UInt8]) -> Int {
    var count: Int
    repeat {
        count = bytes.withUnsafeMutableBytes { read(descriptor, $0.baseAddress, $0.count) }
    } while count < 0 && errno == EINTR
    return count
}

func readRequests(_ receive: @escaping @Sendable (Request, DispatchSemaphore) -> Void) {
    DispatchQueue.global().async {
        var buffer = Data()
        var lastID = -1
        let finished = DispatchSemaphore(value: 0)
        // A sender keeps stdin open after writing each short request.
        var bytes = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = readPipe(STDIN_FILENO, into: &bytes)
            if count == 0 { exit(0) }
            guard count > 0 else { exit(1) }
            buffer.append(contentsOf: bytes.prefix(count))
            while let end = buffer.firstIndex(of: 10) {
                let line = buffer.prefix(upTo: end)
                guard line.count <= 8192,
                    let request = try? JSONDecoder().decode(Request.self, from: line),
                    request.id > lastID, request.id <= 9_007_199_254_740_991 else { exit(1) }
                lastID = request.id
                buffer.removeSubrange(...end)
                receive(request, finished)
                // Late native replies cannot outlive their parent command.
                guard finished.wait(timeout: .now() + 12) == .success else { exit(1) }
            }
            guard buffer.count <= 8192 else { exit(1) }
        }
    }
}

@MainActor
final class EditorDriver: NSObject, NSApplicationDelegate {
    private let output = Output()
    private var window: EditorWindow?
    private var editor: NSTextView?
    private var observation: (revision: Int, bounds: NSRect)?
    private var closing = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let watchdog = DispatchWorkItem { exit(1) }
        DispatchQueue.global().asyncAfter(deadline: .now() + 12, execute: watchdog)
        Task { @MainActor [self] in
            do {
                try await start()
                watchdog.cancel()
                output.send(Reply(event: "ready", revision: 0, width: 640, height: 360, mode: "foreground"))
                readRequests { [weak self] request, finished in
                    Task { @MainActor in
                        defer { finished.signal() }
                        await self?.receive(request)
                    }
                }
            } catch let error as Refused {
                output.send(Reply(event: "unavailable", code: error.rawValue), exitAfter: true)
            } catch {
                output.send(Reply(event: "unavailable", code: "startupFailed"), exitAfter: true)
            }
        }
    }

    private func start() async throws {
        guard graphicalSession() else { throw Refused.graphicalSession }
        guard CGPreflightScreenCaptureAccess() else { throw Refused.permission }
        let app = NSApplication.shared
        // AppKit can refuse a redundant transition when the bundle is already regular.
        guard app.activationPolicy() == .regular || app.setActivationPolicy(.regular) else {
            throw Refused.activationFailed
        }
        let bounds = NSRect(x: 0, y: 0, width: 640, height: 360)
        let window = EditorWindow(contentRect: bounds, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        let scroll = NSScrollView(frame: bounds)
        let editor = NSTextView(frame: scroll.contentView.bounds)
        editor.isRichText = false
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.autoresizingMask = [.width]
        scroll.documentView = editor
        scroll.hasVerticalScroller = true
        window.contentView = scroll
        window.title = "Ponderosa Computer Use Editor"
        window.isReleasedWhenClosed = false
        window.center()
        window.initialFirstResponder = editor
        window.makeFirstResponder(editor)
        window.makeKeyAndOrderFront(nil)
        app.activate()
        window.displayIfNeeded()
        self.window = window
        self.editor = editor

        let deadline = ContinuousClock.now + .seconds(3)
        while (!window.isVisible || window.windowNumber <= 0), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        guard window.isVisible else { throw Refused.windowHidden }
        guard window.windowNumber > 0 else { throw Refused.windowServerMissing }
        window.fence = EditorFence(window: window.windowNumber)
        window.localInput = { [weak self] revision in
            self?.observation = nil
            self?.output.send(Reply(event: "localInput", revision: revision))
        }
        window.closed = { [weak self] in self?.end() }
        _ = try await window.framePNG(revision: 0)
    }

    private func receive(_ request: Request) async {
        guard !closing else { return }
        if request.op == "close" {
            end(id: request.id)
            return
        }
        do {
            guard let window, let fence = window.fence else { throw Refused.wrongWindow }
            guard CGPreflightScreenCaptureAccess() else { throw Refused.permission }
            let reply: Reply
            switch request.op {
            case "frame":
                observation = nil
                let bounds = window.frame
                let png = try await window.framePNG(revision: fence.revision)
                guard !closing else { return }
                guard window.frame == bounds else { throw Refused.geometryChanged }
                observation = (fence.revision, bounds)
                reply = Reply(id: request.id, ok: true, revision: fence.revision, png: png)
            case "input":
                let revision = try apply(request, to: window)
                reply = Reply(id: request.id, ok: true, revision: revision)
            default:
                throw Refused.invalidInput
            }
            output.send(reply)
        } catch let error as Refused {
            output.send(Reply(id: request.id, ok: false, code: error.rawValue))
            if error == .permission || error == .wrongWindow || error == .windowHidden { end() }
        } catch {
            output.send(Reply(id: request.id, ok: false, code: "nativeFailure"))
            end()
        }
    }

    private func apply(_ request: Request, to window: EditorWindow) throws -> Int {
        guard getppid() > 1 else { exit(1) }
        guard let editor, editor.window === window, var fence = window.fence,
            let input = request.input, let revision = request.revision else { throw Refused.invalidInput }
        guard window.isVisible, window.isKeyWindow, NSApplication.shared.isActive,
            window.firstResponder === editor else {
            throw Refused.focusRequired
        }
        guard ContinuousClock.now >= fence.humanUntil else { throw Refused.humanActive }
        let pending: NSEvent.EventTypeMask = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown,
            .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp, .rightMouseDragged,
            .otherMouseDown, .otherMouseUp, .otherMouseDragged, .scrollWheel]
        guard NSApplication.shared.nextEvent(matching: pending, until: .distantPast, inMode: .default, dequeue: false) == nil else {
            throw Refused.humanActive
        }
        guard let observation, observation.revision == revision else { throw Refused.staleFrame }
        guard observation.bounds == window.frame else { throw Refused.geometryChanged }
        let command = try editorCommand(input)
        try fence.authorizeEdit(window: window.windowNumber, revision: revision)
        self.observation = nil
        window.fence = fence
        switch command {
        case let .text(text):
            editor.insertText(text, replacementRange: editor.selectedRange())
        case let .selector(selector):
            editor.doCommand(by: selector)
        }
        window.displayIfNeeded()
        return fence.revision
    }

    private func end(id: Int? = nil) {
        guard !closing else { return }
        closing = true
        observation = nil
        window?.localInput = nil
        window?.closed = nil
        window?.orderOut(nil)
        DispatchQueue.global().asyncAfter(deadline: .now() + 2) { exit(1) }
        output.send(id.map { Reply(id: $0, ok: true) } ?? Reply(event: "closed"), exitAfter: true)
    }
}

enum EditorCommand {
    case text(String)
    case selector(Selector)
}

func editorCommand(_ input: Input) throws -> EditorCommand {
    switch input.kind {
    case "type":
        guard let text = input.text, !text.isEmpty, text.utf8.count <= 1024,
            text.unicodeScalars.allSatisfy({ $0 == "\n" || $0 == "\t" || ($0.value >= 32 && $0.value != 127) })
        else { throw Refused.invalidInput }
        return .text(text)
    case "key":
        switch input.key {
        case "Return", "Enter": return .text("\n")
        case "Tab": return .text("\t")
        case "BackSpace": return .selector(#selector(NSResponder.deleteBackward(_:)))
        case "Delete": return .selector(#selector(NSResponder.deleteForward(_:)))
        case "Left": return .selector(#selector(NSResponder.moveLeft(_:)))
        case "Right": return .selector(#selector(NSResponder.moveRight(_:)))
        case "Up": return .selector(#selector(NSResponder.moveUp(_:)))
        case "Down": return .selector(#selector(NSResponder.moveDown(_:)))
        default: throw Refused.unsupportedInput
        }
    default:
        throw Refused.unsupportedInput
    }
}

func graphicalSession() -> Bool {
    var attributes = SessionAttributeBits()
    return SessionGetInfo(callerSecuritySession, nil, &attributes) == errAuthorizationSuccess
        && attributes.contains(.sessionHasGraphicAccess)
}

func privateChannel(_ descriptor: Int32) -> Bool {
    var info = stat()
    guard fstat(descriptor, &info) == 0 else { return false }
    let type = info.st_mode & S_IFMT
    return type == S_IFIFO || (type == S_IFSOCK && {
        var peer = sockaddr_storage()
        var size = socklen_t(MemoryLayout.size(ofValue: peer))
        let available = withUnsafeMutablePointer(to: &peer) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getpeername(descriptor, $0, &size) == 0 }
        }
        return available && Int32(peer.ss_family) == AF_UNIX
    }())
}

@main
struct EditorHelper {
    @MainActor
    static func main() throws {
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["--self-test"]:
            var fence = EditorFence(window: 52)
            try fence.authorizeEdit(window: 52, revision: 0)
            fence.localInput()
            do {
                try fence.authorizeEdit(window: 52, revision: 1)
                preconditionFailure("stale frame admitted")
            } catch Refused.staleFrame {}
            do {
                try fence.authorizeEdit(window: 53, revision: 2)
                preconditionFailure("foreign window admitted")
            } catch Refused.wrongWindow {}
            do {
                _ = try editorCommand(Input(kind: "click", text: nil, key: nil))
                preconditionFailure("unsupported input admitted")
            } catch Refused.unsupportedInput {}
            _ = try editorCommand(Input(kind: "type", text: "fixture", key: nil))
            let pipe = Pipe()
            let frame = Data("{\"id\":1,\"op\":\"frame\"}\n".utf8)
            try pipe.fileHandleForWriting.write(contentsOf: frame)
            let watchdog = DispatchWorkItem { exit(1) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 2, execute: watchdog)
            var bytes = [UInt8](repeating: 0, count: 4096)
            let count = readPipe(pipe.fileHandleForReading.fileDescriptor, into: &bytes)
            watchdog.cancel()
            try pipe.fileHandleForWriting.close()
            precondition(count == frame.count && Data(bytes.prefix(count)) == frame)
            print("PASS frame fencing, scoped input allowlist and short requests on an open pipe")
        case ["--preflight"]:
            let graphical = graphicalSession()
            let granted = graphical && CGPreflightScreenCaptureAccess()
            print("{\"graphicalSession\":\(graphical),\"screenRecording\":\(granted)}")
        case ["--request-screen-recording"]:
            if graphicalSession() { _ = CGRequestScreenCaptureAccess() }
        case ["--serve"]:
            guard privateChannel(STDIN_FILENO), privateChannel(STDOUT_FILENO), getppid() > 1 else { exit(1) }
            guard graphicalSession(), CGPreflightScreenCaptureAccess() else {
                let code = graphicalSession() ? "permission" : "graphicalSession"
                print("{\"event\":\"unavailable\",\"code\":\"\(code)\"}")
                return
            }
            let helper = EditorDriver()
            let app = NSApplication.shared
            app.delegate = helper
            withExtendedLifetime(helper) { app.run() }
        default:
            exit(1)
        }
    }
}
