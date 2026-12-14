import AppKit
import Carbon
import ScreenCaptureKit
import Security
import os

enum Refused: String, Error {
    case graphicalSession, screenRecording, accessibility, inputMonitoring, desktopLocked
    case displayChanged, imageFailed, staleFrame, humanActive, secureInput, invalidInput, unsupportedInput, interruptedInput
}

func permissionFailure() -> Refused? {
    var attributes = SessionAttributeBits()
    guard SessionGetInfo(callerSecuritySession, nil, &attributes) == errAuthorizationSuccess,
          attributes.contains(.sessionHasGraphicAccess) else { return .graphicalSession }
    guard CGPreflightScreenCaptureAccess() else { return .screenRecording }
    guard CGPreflightPostEventAccess() else { return .accessibility }
    guard CGPreflightListenEventAccess() else { return .inputMonitoring }
    return nil
}

struct DisplayLayout: Equatable {
    struct Display: Equatable {
        let id: CGDirectDisplayID
        let bounds: CGRect
    }

    let displays: [Display]
    let bounds: CGRect
    let width: Int
    let height: Int

    init(_ displays: [Display]) throws {
        let bounds = displays.reduce(CGRect.null) { $0.union($1.bounds) }
        guard !bounds.isEmpty, bounds.width.isFinite, bounds.height.isFinite,
              displays.allSatisfy({ !$0.bounds.isEmpty }) else { throw Refused.displayChanged }
        let scale = min(1, 1920 / max(bounds.width, bounds.height), sqrt(950_000 / (bounds.width * bounds.height)))
        self.displays = displays
        self.bounds = bounds
        self.width = max(1, Int(bounds.width * scale))
        self.height = max(1, Int(bounds.height * scale))
    }

    static func current() throws -> Self {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(UInt32(ids.count), &ids, &count) == .success,
              count > 0, count < ids.count else { throw Refused.displayChanged }
        return try Self(ids.prefix(Int(count)).sorted().compactMap { id in
            CGDisplayMirrorsDisplay(id) == kCGNullDirectDisplay ? Display(id: id, bounds: CGDisplayBounds(id)) : nil
        })
    }

    func pixels(_ display: Display) -> CGRect {
        let x = CGFloat(width) / bounds.width
        let y = CGFloat(height) / bounds.height
        // Quartz mouse coordinates start at the top, and bitmap drawing starts at the bottom.
        func column(_ coordinate: CGFloat) -> CGFloat { floor((coordinate - bounds.minX) * x) }
        func row(_ coordinate: CGFloat) -> CGFloat { floor((bounds.maxY - coordinate) * y) }
        return CGRect(x: column(display.bounds.minX), y: row(display.bounds.maxY),
                      width: column(display.bounds.maxX) - column(display.bounds.minX),
                      height: row(display.bounds.minY) - row(display.bounds.maxY))
    }

    func point(x: Int?, y: Int?) throws -> CGPoint {
        guard let x, let y, x >= 0, y >= 0, x < width, y < height else { throw Refused.invalidInput }
        // Invert the same pixel placement used for capture, including one-pixel rounding at display edges.
        for display in displays {
            let box = pixels(display)
            let target = CGPoint(x: CGFloat(x) + 0.5, y: CGFloat(height - y) - 0.5)
            if box.contains(target) {
                return CGPoint(x: display.bounds.minX + (target.x - box.minX) * display.bounds.width / box.width,
                               y: display.bounds.minY + (box.maxY - target.y) * display.bounds.height / box.height)
            }
        }
        throw Refused.invalidInput
    }
}
struct Input: Decodable, Sendable {
    let kind: String
    let text: String?
    let key: String?
    let x: Int?
    let y: Int?
    let toX: Int?
    let toY: Int?
    let dx: Int?
    let dy: Int?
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
    private let queue = DispatchQueue(label: "ponderosa.desktop.output")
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

private let inputGate = NSLock()
private let stopping = OSAllocatedUnfairLock(initialState: false)
private let inputEvents: [CGEventType] = [
    .keyDown, .keyUp, .flagsChanged, .mouseMoved, .scrollWheel,
    .leftMouseDown, .leftMouseUp, .leftMouseDragged,
    .rightMouseDown, .rightMouseUp, .rightMouseDragged,
    .otherMouseDown, .otherMouseUp, .otherMouseDragged,
]

@MainActor
final class DesktopDriver: NSObject, NSApplicationDelegate {
    private let output = Output()
    private let marker = Int64.random(in: 1...Int64.max)
    private var layout: DisplayLayout?
    private var source: CGEventSource?
    private var tap: CFMachPort?
    private var revision = 0
    private var frontmost: pid_t?
    private var observation: (revision: Int, app: pid_t, hardware: [UInt32])?
    private var humanUntil = ContinuousClock.now
    private var nextNotice = ContinuousClock.now
    private var closing = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            try assertDesktop()
            let layout = try DisplayLayout.current()
            let context = Unmanaged.passUnretained(self).toOpaque()
            let mask = inputEvents.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
            guard let source = CGEventSource(stateID: .privateState),
                  let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                       options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, pointer in
                           // The tap's run-loop source is installed only on the main thread.
                           MainActor.assumeIsolated {
                               if let pointer {
                                   Unmanaged<DesktopDriver>.fromOpaque(pointer).takeUnretainedValue()
                                       .observe(type, marker: event.getIntegerValueField(.eventSourceUserData))
                               }
                           }
                           return Unmanaged.passUnretained(event)
                       }, userInfo: context),
                  let listener = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
                throw Refused.inputMonitoring
            }
            frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier
            self.layout = layout
            self.source = source
            self.tap = tap
            source.userData = marker
            source.localEventsSuppressionInterval = 0
            CFRunLoopAddSource(CFRunLoopGetMain(), listener, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            guard CGEvent.tapIsEnabled(tap: tap) else { throw Refused.inputMonitoring }
            for name in [NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.screensDidSleepNotification,
                         NSWorkspace.willSleepNotification] {
                NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(sessionUnavailable(_:)),
                                                                  name: name, object: nil)
            }
            output.send(Reply(event: "ready", revision: 0, width: layout.width, height: layout.height, mode: "foreground"))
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

    @objc private func sessionUnavailable(_ notification: Notification) { end() }

    private func observe(_ type: CGEventType, marker: Int64) {
        guard !closing else { return }
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            end()
            return
        }
        guard marker != self.marker else { return }
        observation = nil
        let now = ContinuousClock.now
        humanUntil = now + .milliseconds(350)
        // A burst of mouse moves invalidates the observation immediately but needs only bounded notifications.
        if now >= nextNotice {
            nextNotice = now + .milliseconds(250)
            revision += 1
            output.send(Reply(event: "localInput", revision: revision))
        }
    }

    private func assertDesktop() throws {
        if let failure = permissionFailure() { throw failure }
        if let tap, !CGEvent.tapIsEnabled(tap: tap) { throw Refused.inputMonitoring }
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionOnConsoleKey as String] as? Bool == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true,
              NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "com.apple.loginwindow" else {
            throw Refused.desktopLocked
        }
    }

    private func hardwareCounts() -> [UInt32] {
        inputEvents.map { CGEventSource.counterForEventType(.hidSystemState, eventType: $0) }
    }

    private func frontmostProcess() -> pid_t? {
        let app = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if app != frontmost {
            frontmost = app
            observation = nil
            revision += 1
            output.send(Reply(event: "screenChanged", revision: revision))
        }
        return app
    }

    private func frame(_ layout: DisplayLayout) async throws -> Data {
        let app = frontmostProcess()
        let startRevision = revision
        let hardware = hardwareCounts()
        let visible = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let canvas = CGContext(data: nil, width: layout.width, height: layout.height, bitsPerComponent: 8,
                bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw Refused.imageFailed }

        canvas.setFillColor(NSColor.black.cgColor)
        canvas.fill(CGRect(x: 0, y: 0, width: layout.width, height: layout.height))
        for display in layout.displays {
            let rect = layout.pixels(display)
            guard rect.width > 0, rect.height > 0,
                  let visibleDisplay = visible.displays.first(where: { $0.displayID == display.id }) else {
                throw Refused.displayChanged
            }
            let configuration = SCStreamConfiguration()
            configuration.width = Int(rect.width)
            configuration.height = Int(rect.height)
            configuration.showsCursor = true
            let filter = SCContentFilter(display: visibleDisplay, excludingWindows: [])
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            guard !closing else { throw Refused.staleFrame }
            canvas.draw(image, in: rect)
        }
        try assertDesktop()
        guard try DisplayLayout.current() == layout else { throw Refused.displayChanged }
        guard let image = canvas.makeImage(),
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 4 * 1024 * 1024 else { throw Refused.imageFailed }
        // A Viewer can keep receiving pixels during input, but those pixels cannot authorize a write.
        let currentApp = frontmostProcess()
        if let app, app == currentApp, startRevision == revision, hardware == hardwareCounts(),
           ContinuousClock.now >= humanUntil {
            observation = (revision, app, hardware)
        }
        return png
    }

    private func receive(_ request: Request) async {
        guard !closing else { return }
        if request.op == "close" { end(id: request.id); return }
        do {
            try assertDesktop()
            guard let layout, try DisplayLayout.current() == layout else { throw Refused.displayChanged }
            let reply: Reply
            switch request.op {
            case "frame":
                observation = nil
                let png = try await frame(layout)
                guard !closing else { return }
                reply = Reply(id: request.id, ok: true, revision: revision, png: png)
            case "input":
                try apply(request, layout: layout)
                reply = Reply(id: request.id, ok: true, revision: revision)
            default:
                throw Refused.invalidInput
            }
            output.send(reply)
        } catch let error as Refused {
            output.send(Reply(id: request.id, ok: false, code: error.rawValue))
            switch error {
            case .graphicalSession, .screenRecording, .accessibility, .inputMonitoring, .desktopLocked, .displayChanged, .interruptedInput:
                end()
            default:
                break
            }
        } catch {
            output.send(Reply(id: request.id, ok: false, code: "nativeFailure"))
            end()
        }
    }

    private func apply(_ request: Request, layout: DisplayLayout) throws {
        guard let input = request.input, let source else { throw Refused.invalidInput }
        let frame = observation
        observation = nil
        guard ContinuousClock.now >= humanUntil else { throw Refused.humanActive }
        guard let frame, frame.revision == request.revision, frame.revision == revision else { throw Refused.staleFrame }
        let batches = try desktopEvents(input, source: source, layout: layout)
        try assertDesktop()
        guard !IsSecureEventInputEnabled() else { throw Refused.secureInput }
        guard try DisplayLayout.current() == layout else { throw Refused.displayChanged }
        let heldModifiers: CGEventFlags = [.maskShift, .maskControl, .maskAlternate, .maskCommand]
        guard CGEventSource.flagsState(.hidSystemState).intersection(heldModifiers).isEmpty,
              ![CGMouseButton.left, .right, .center].contains(where: { CGEventSource.buttonState(.hidSystemState, button: $0) })
              else { throw Refused.humanActive }
        for (index, events) in batches.enumerated() {
            try inputGate.withLock {
                guard getppid() > 1, !stopping.withLock({ $0 }) else { exit(0) }
                guard frame.app == frontmostProcess(), frame.hardware == hardwareCounts(), !IsSecureEventInputEnabled() else {
                    throw index == 0 ? Refused.staleFrame : Refused.interruptedInput
                }
                for event in events {
                    event.setIntegerValueField(.eventSourceUserData, value: marker)
                    event.post(tap: .cghidEventTap)
                }
            }
        }
        revision += 1
    }

    private func end(id: Int? = nil) {
        guard !closing else { return }
        closing = true
        observation = nil
        if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
        output.send(id.map { Reply(id: $0, ok: true) } ?? Reply(event: "closed"), exitAfter: true)
    }
}

private let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
    "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
    "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29, "o": 31, "u": 32, "i": 34, "p": 35,
    "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, "enter": 36, "return": 36, "tab": 48, "space": 49,
    "backspace": 51, "escape": 53, "home": 115, "page_up": 116, "delete": 117, "end": 119,
    "page_down": 121, "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]

func keyboardShortcut(_ key: String) throws -> (CGKeyCode, CGEventFlags) {
    let parts = key.lowercased().split(separator: "+", omittingEmptySubsequences: false)
    guard parts.count <= 4, let name = parts.last, let code = keyCodes[String(name)] else { throw Refused.unsupportedInput }
    var flags = CGEventFlags()
    for modifier in parts.dropLast() {
        let flag: CGEventFlags
        switch modifier {
        case "super": flag = .maskCommand
        case "control", "ctrl": flag = .maskControl
        case "alt": flag = .maskAlternate
        case "shift": flag = .maskShift
        default: throw Refused.unsupportedInput
        }
        guard !flags.contains(flag) else { throw Refused.invalidInput }
        flags.insert(flag)
    }
    return (code, flags)
}

func desktopEvents(_ input: Input, source: CGEventSource, layout: DisplayLayout) throws -> [[CGEvent]] {
    func key(_ code: CGKeyCode, _ flags: CGEventFlags = [], unicode: [UInt16] = []) throws -> [CGEvent] {
        try [true, false].map { down in
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else {
                throw Refused.unsupportedInput
            }
            event.flags = flags
            if !unicode.isEmpty { event.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: unicode) }
            return event
        }
    }

    func mouse(_ type: CGEventType, _ point: CGPoint, _ button: CGMouseButton = .left, count: Int64 = 0) throws -> CGEvent {
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            throw Refused.unsupportedInput
        }
        event.setIntegerValueField(.mouseEventClickState, value: count)
        return event
    }

    switch input.kind {
    case "key":
        guard let name = input.key else { throw Refused.invalidInput }
        let (code, flags) = try keyboardShortcut(name)
        return [try key(code, flags)]
    case "type":
        guard let text = input.text, !text.isEmpty, text.utf8.count <= 1024 else { throw Refused.invalidInput }
        var units: [UInt16] = []
        var batches: [[CGEvent]] = []
        for scalar in text.unicodeScalars {
            switch scalar.value {
            case 9, 10:
                if !units.isEmpty { batches.append(try key(0, unicode: units)); units.removeAll() }
                batches.append(try key(scalar.value == 9 ? 48 : 36))
            case 0..<32, 127:
                throw Refused.invalidInput
            default:
                let next = Array(String(scalar).utf16)
                if units.count + next.count > 20 { batches.append(try key(0, unicode: units)); units.removeAll() }
                units += next
            }
        }
        if !units.isEmpty { batches.append(try key(0, unicode: units)) }
        return batches
    default:
        let point = try layout.point(x: input.x, y: input.y)
        switch input.kind {
        case "move":
            return [[try mouse(.mouseMoved, point)]]
        case "click":
            return try [[mouse(.leftMouseDown, point, count: 1), mouse(.leftMouseUp, point, count: 1)]]
        case "double_click":
            return try [[mouse(.leftMouseDown, point, count: 1), mouse(.leftMouseUp, point, count: 1),
                        mouse(.leftMouseDown, point, count: 2), mouse(.leftMouseUp, point, count: 2)]]
        case "right_click":
            return try [[mouse(.rightMouseDown, point, .right, count: 1), mouse(.rightMouseUp, point, .right, count: 1)]]
        case "drag":
            let end = try layout.point(x: input.toX, y: input.toY)
            let delta = CGPoint(x: (end.x - point.x) / 8, y: (end.y - point.y) / 8)
            let steps = try (1...8).map { step in
                let position = CGPoint(x: point.x + delta.x * CGFloat(step), y: point.y + delta.y * CGFloat(step))
                let event = try mouse(.leftMouseDragged, position)
                event.setIntegerValueField(.mouseEventDeltaX, value: Int64(delta.x.rounded()))
                event.setIntegerValueField(.mouseEventDeltaY, value: Int64(delta.y.rounded()))
                return event
            }
            return try [[mouse(.leftMouseDown, point, count: 1)] + steps + [mouse(.leftMouseUp, end)]]
        case "scroll":
            guard let dx = input.dx, let dy = input.dy, (-1200...1200).contains(dx), (-1200...1200).contains(dy),
                  dx != 0 || dy != 0,
                  let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                      wheel1: Int32(-dy), wheel2: Int32(-dx), wheel3: 0) else { throw Refused.invalidInput }
            event.location = point
            return [[event]]
        default:
            throw Refused.unsupportedInput
        }
    }
}

@main
struct DesktopHelper {
    @MainActor
    static func main() throws {
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["--self-test"]:
            let layout = try DisplayLayout([
                .init(id: 1, bounds: CGRect(x: 0, y: 0, width: 100, height: 100)),
                .init(id: 2, bounds: CGRect(x: -100, y: -50, width: 100, height: 100)),
            ])
            let first = try layout.point(x: 0, y: 0)
            let second = try layout.point(x: 100, y: 50)
            precondition(first == CGPoint(x: -99.5, y: -49.5) && second == CGPoint(x: 0.5, y: 0.5))
            do {
                _ = try layout.point(x: 100, y: 0)
                preconditionFailure("display gap was accepted")
            } catch Refused.invalidInput {}
            let (code, flags) = try keyboardShortcut("Super+Shift+t")
            precondition(code == 17 && flags == [.maskCommand, .maskShift])
            do {
                _ = try keyboardShortcut("Super+Super+t")
                preconditionFailure("duplicate modifier accepted")
            } catch Refused.invalidInput {}
            let pipe = Pipe()
            let frame = Data("{\"id\":1,\"op\":\"frame\"}\n".utf8)
            try pipe.fileHandleForWriting.write(contentsOf: frame)
            let watchdog = DispatchWorkItem { exit(1) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 2, execute: watchdog)
            var bytes = [UInt8](repeating: 0, count: 4096)
            let count = readPipe(pipe.fileHandleForReading.fileDescriptor, into: &bytes)
            watchdog.cancel()
            precondition(count == frame.count && Data(bytes.prefix(count)) == frame)
            print("PASS desktop coordinates, keyboard shortcuts and short requests on an open pipe")
        case ["--preflight"]:
            print(permissionFailure()?.rawValue ?? "ready")
        case ["--request-permission", "screenRecording"]:
            if permissionFailure() == .screenRecording { _ = CGRequestScreenCaptureAccess() }
        case ["--request-permission", "accessibility"]:
            if permissionFailure() == .accessibility { _ = CGRequestPostEventAccess() }
        case ["--request-permission", "inputMonitoring"]:
            if permissionFailure() == .inputMonitoring { _ = CGRequestListenEventAccess() }
        case ["--serve"]:
            guard privateChannel(STDIN_FILENO), privateChannel(STDOUT_FILENO), getppid() > 1 else { exit(1) }
            if let failure = permissionFailure() {
                print("{\"event\":\"unavailable\",\"code\":\"\(failure.rawValue)\"}")
                return
            }
            // Finish a started down/up sequence before exiting. Stop never waits for the request pipe.
            Darwin.signal(SIGTERM, SIG_IGN)
            let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
            stop.setEventHandler {
                stopping.withLock { $0 = true }
                inputGate.withLock { exit(0) }
            }
            stop.resume()
            let driver = DesktopDriver()
            let app = NSApplication.shared
            app.delegate = driver
            withExtendedLifetime((driver, stop)) { app.run() }
        default:
            exit(1)
        }
    }
}
