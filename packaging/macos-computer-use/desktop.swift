import AppKit
import ApplicationServices
import Carbon
import ScreenCaptureKit
import Security

enum Refused: String, Error {
    case graphicalSession, screenRecording, accessibility, desktopLocked
    case targetUnavailable, staleFrame, humanActive, secureInput, invalidInput, unsupportedAction
    case actionUncertain, imageFailed, foregroundRequired
    case focusUnavailable, focusChanged, editableTargetRequired, geometryChanged, targetAmbiguous, targetNotCapturable, activationFailed
    case observationMismatch, localInputSinceObservation, clickHitUnavailable, clickTargetMismatch, clickTargetChanged
}

func hasGraphicalSession() -> Bool {
    var attributes = SessionAttributeBits()
    return SessionGetInfo(callerSecuritySession, nil, &attributes) == errAuthorizationSuccess
        && attributes.contains(.sessionHasGraphicAccess)
}

func permissionFailure() -> Refused? {
    guard hasGraphicalSession() else { return .graphicalSession }
    guard CGPreflightScreenCaptureAccess() else { return .screenRecording }
    guard AXIsProcessTrusted() else { return .accessibility }
    return nil
}

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    var items: CFArray?
    guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, 100, &items) == .success
    else { return [] }
    return items as? [AXUIElement] ?? []
}

func bounds(_ element: AXUIElement) -> CGRect? {
    guard let position: AXValue = attribute(element, kAXPositionAttribute),
          let size: AXValue = attribute(element, kAXSizeAttribute) else { return nil }
    var point = CGPoint.zero
    var extent = CGSize.zero
    guard AXValueGetValue(position, .cgPoint, &point), AXValueGetValue(size, .cgSize, &extent) else { return nil }
    let rect = CGRect(origin: point, size: extent)
    return rect.isEmpty || rect.isInfinite ? nil : rect
}

func matchingBounds(_ first: CGRect, _ second: CGRect) -> Bool {
    abs(first.minX - second.minX) <= 2 && abs(first.minY - second.minY) <= 2 &&
        abs(first.width - second.width) <= 2 && abs(first.height - second.height) <= 2
}

func backgroundWindow<Window>(tracked: Window?, listed: [Window], same: (Window, Window) -> Bool) -> Window? {
    if let tracked { return listed.first { same($0, tracked) } }
    return listed.count == 1 ? listed.first : nil
}

func newFocusedWindow<Window>(before: [Window], after: [Window], focused: Window?,
                              same: (Window, Window) -> Bool) -> Window? {
    let added = after.filter { candidate in !before.contains { same($0, candidate) } }
    guard added.count == 1, let candidate = added.first, let focused, same(candidate, focused) else { return nil }
    return candidate
}

func replacingSelection(in value: String, range: CFRange, with text: String) -> String? {
    let original = value as NSString
    guard range.location >= 0, range.length >= 0, range.location <= original.length,
          range.length <= original.length - range.location else { return nil }
    return original.replacingCharacters(in: NSRange(location: range.location, length: range.length), with: text)
}

func foregroundInputRefusal(idle: TimeInterval, frameAge: TimeInterval, held: Bool) -> Refused? {
    guard idle.isFinite, idle >= 0.65, !held else { return .humanActive }
    return idle < frameAge ? .localInputSinceObservation : nil
}

func returnEvents(_ key: String?) throws -> [CGEvent] {
    guard let key, ["Enter", "Return", "Shift+Enter", "Shift+Return"].contains(key) else {
        throw Refused.invalidInput
    }
    return try [true, false].map { down in
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_Return), keyDown: down) else {
            throw Refused.unsupportedAction
        }
        event.flags = key.hasPrefix("Shift+") ? .maskShift : []
        return event
    }
}

func textEvents(_ text: String) throws -> [CGEvent] {
    // Keep editing separate from Return and Tab, which can submit or change focus.
    guard !text.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
        throw Refused.invalidInput
    }
    return try text.flatMap { character -> [CGEvent] in
        let units = Array(String(character).utf16)
        return try [true, false].map { down in
            // Use an unmapped keycode so a client that ignores Unicode does not type a different letter.
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0xFF, keyDown: down) else {
                throw Refused.unsupportedAction
            }
            event.flags = []
            if down {
                units.withUnsafeBufferPointer {
                    event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress)
                }
            }
            return event
        }
    }
}

func point(_ frame: CGRect, x: Int?, y: Int?, width: Int, height: Int) throws -> CGPoint {
    guard let x, let y, x >= 0, y >= 0, x < width, y < height else { throw Refused.invalidInput }
    return CGPoint(x: frame.minX + (CGFloat(x) + 0.5) * frame.width / CGFloat(width),
                   y: frame.minY + (CGFloat(y) + 0.5) * frame.height / CGFloat(height))
}

func backgroundSafeRole(_ role: String?, subrole: String?) -> Bool {
    role != nil && subrole != kAXSecureTextFieldSubrole
}

struct Input: Decodable, Sendable {
    let kind: String
    let key: String?
    let text: String?
    let path: [String]?
    let x: Int?
    let y: Int?
}

struct Request: Decodable, Sendable {
    let id: Int
    let op: String
    let target: String?
    let revision: Int?
    let input: Input?
}

struct Reply: Encodable, Sendable {
    var id: Int? = nil
    var event: String? = nil
    var ok: Bool? = nil
    var ready: Bool? = nil
    var dispatch: String? = nil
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

@MainActor
final class BackgroundApp: NSObject, NSApplicationDelegate {
    private let output = Output()
    private let bundleID: String
    private let foreground: Bool
    private let waitForWindow: Bool
    private let initialURL: URL?
    private var target: NSRunningApplication?
    private var application: AXUIElement?
    private var window: AXUIElement?
    private var captureWindowID: CGWindowID?
    private var successorEvidence: (windows: [AXUIElement], started: TimeInterval)?
    private var observedSheet: AXUIElement?
    private var width = 0
    private var height = 0
    private var observedBounds: CGRect?
    private var observedFocus: AXUIElement?
    private var observedForeground = false
    private var intendedEditable: AXUIElement?
    private var intendedEditablePoint: CGPoint?
    private var observationStarted: TimeInterval = 0
    private var revision = 0
    private var closing = false

    init(bundleID: String, foreground: Bool, waitForWindow: Bool, initialURL: URL?) {
        self.bundleID = bundleID
        self.foreground = foreground
        self.waitForWindow = waitForWindow
        self.initialURL = initialURL
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Task { @MainActor [self] in
            do {
                try await start()
                output.send(Reply(event: "ready", revision: 0, width: width, height: height, mode: "separate"))
                readRequests { [weak self] request, finished in
                    Task { @MainActor in
                        defer { finished.signal() }
                        await self?.receive(request)
                    }
                }
            } catch let error as Refused {
                output.send(Reply(event: "unavailable", code: error.rawValue), exitAfter: true)
            } catch {
                output.send(Reply(event: "unavailable", code: "targetUnavailable"), exitAfter: true)
            }
        }
    }

    private func assertSession() throws {
        if let failure = permissionFailure() { throw failure }
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session[kCGSessionOnConsoleKey as String] as? Bool == true,
              session[kCGSessionLoginDoneKey as String] as? Bool == true,
              NSWorkspace.shared.frontmostApplication?.bundleIdentifier != "com.apple.loginwindow" else {
            throw Refused.desktopLocked
        }
    }

    private func start() async throws {
        try assertSession()
        let candidates = NSWorkspace.shared.runningApplications.filter {
            $0.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame && !$0.isTerminated
        }
        guard candidates.count <= 1 else { throw Refused.targetAmbiguous }
        let app: NSRunningApplication
        if let running = candidates.first, initialURL == nil {
            app = running
        } else {
            guard let url = candidates.first?.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID),
                  Bundle(url: url)?.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame else {
                throw Refused.targetUnavailable
            }
            let config = NSWorkspace.OpenConfiguration()
            config.activates = foreground
            config.addsToRecentItems = false
            if foreground { try assertLocalIdle() }
            if let initialURL {
                app = try await NSWorkspace.shared.open([initialURL], withApplicationAt: url, configuration: config)
                if let running = candidates.first, app.processIdentifier != running.processIdentifier {
                    throw Refused.actionUncertain
                }
            } else {
                app = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
            }
        }
        guard app.activationPolicy == .regular,
              app.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame else { throw Refused.targetUnavailable }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        guard AXUIElementSetMessagingTimeout(ax, 0.15) == .success else { throw Refused.targetUnavailable }
        target = app
        application = ax
        var intended: AXUIElement?
        if foreground && NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
            intended = try initialWindow(ax)
            try assertLocalIdle()
            _ = app.activate(options: [])
            if let intended { _ = AXUIElementPerformAction(intended, kAXRaiseAction as CFString) }
        }
        let deadline = ContinuousClock.now + .seconds(waitForWindow ? 10 : 5)
        var attemptedRestore = false
        var foundWindow = false
        repeat {
            try assertTarget()
            let front = NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
            if (!foreground && !waitForWindow) || front,
               let (window, captureWindow, frame) = try await selectedWindow(),
               intended.map({ CFEqual($0, window) }) ?? true,
               (!foreground && !waitForWindow) || hasFocus(window) {
                let scale = min(1, 1600 / max(frame.width, frame.height), sqrt(900_000 / (frame.width * frame.height)))
                width = max(1, Int(frame.width * scale))
                height = max(1, Int(frame.height * scale))
                self.window = window
                captureWindowID = captureWindow.windowID
                return
            }
            let windows: [AXUIElement] = attribute(ax, kAXWindowsAttribute) ?? []
            let ownedWindows = windows.filter(owned)
            foundWindow = foundWindow || !ownedWindows.isEmpty
            if !attemptedRestore {
                if let candidate = backgroundWindow(tracked: nil, listed: ownedWindows,
                                                    same: { CFEqual($0, $1) }),
                   attribute(candidate, kAXMinimizedAttribute) == true,
                   writable(candidate, kAXMinimizedAttribute) {
                    // Restore only on explicit open. If the user minimizes it later, leave it alone.
                    try assertTarget()
                    attemptedRestore = true
                    _ = AXUIElementSetAttributeValue(candidate, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                }
            }
            try await Task.sleep(for: .milliseconds(150))
        } while ContinuousClock.now < deadline
        if initialURL != nil { throw Refused.actionUncertain }
        if foreground && NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
            throw Refused.activationFailed
        }
        if foundWindow { throw Refused.targetNotCapturable }
        throw Refused.targetUnavailable
    }

    private func initialWindow(_ app: AXUIElement) throws -> AXUIElement? {
        if let window = currentWindow() { return window }
        let windows: [AXUIElement] = attribute(app, kAXWindowsAttribute) ?? []
        let matches = windows.filter(owned)
        guard matches.count <= 1 else { throw Refused.targetAmbiguous }
        return matches.first
    }

    private func assertLocalIdle() throws {
        guard !IsSecureEventInputEnabled() else { throw Refused.secureInput }
        let state = CGEventSourceStateID.hidSystemState
        let held = [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(state, button: $0) } ||
            !CGEventSource.flagsState(state).intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).isEmpty
        guard let any = CGEventType(rawValue: UInt32.max),
              foregroundInputRefusal(idle: CGEventSource.secondsSinceLastEventType(state, eventType: any),
                                     frameAge: 0, held: held) == nil else { throw Refused.humanActive }
    }

    private func hasFocus(_ window: AXUIElement) -> Bool {
        guard let application, let target,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier,
              let focused: AXUIElement = attribute(application, kAXFocusedWindowAttribute) else { return false }
        if CFEqual(focused, window) { return true }
        guard let sheet = try? activeSheet(in: window) else { return false }
        return CFEqual(sheet, focused)
    }

    private func focus(_ request: Request, window: AXUIElement) async throws {
        guard request.revision == revision, let observed = observedBounds,
              let current = currentWindow(), CFEqual(window, current),
              bounds(window) == observed, try sameElement(activeSheet(in: window), observedSheet),
              let target else { throw Refused.staleFrame }
        observedBounds = nil
        successorEvidence = nil
        if !hasFocus(window) {
            try assertLocalIdle()
            try assertTarget()
            if NSWorkspace.shared.frontmostApplication?.processIdentifier != target.processIdentifier {
                _ = target.activate(options: [])
            }
            _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            let deadline = ContinuousClock.now + .seconds(2)
            while !hasFocus(window) {
                try assertTarget()
                guard ContinuousClock.now < deadline else { throw Refused.activationFailed }
                try await Task.sleep(for: .milliseconds(100))
            }
        }
        guard try await selectedWindow() != nil else { throw Refused.targetNotCapturable }
        revision += 1
    }

    private func localReady(_ state: String?) throws -> Bool {
        guard let window, currentWindow() != nil else { throw Refused.targetUnavailable }
        guard hasFocus(window), try sameElement(activeSheet(in: window), observedSheet) else { return false }
        if state == "window" { return true }
        guard state == "control" else { throw Refused.invalidInput }
        guard !IsSecureEventInputEnabled(), let element = focusedControl(),
              belongsToInputSurface(element, window), isEditable(element) else { return false }
        if let intendedEditable {
            return CFEqual(intendedEditable, element)
        }
        // Manual focus may establish a target only after the operator acts on the observed window.
        guard observationStarted > 0, let any = CGEventType(rawValue: UInt32.max),
              CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: any) <
                ProcessInfo.processInfo.systemUptime - observationStarted,
              observedFocus.map({ !CFEqual($0, element) }) ?? true else { return false }
        intendedEditable = element
        intendedEditablePoint = nil
        return true
    }

    private func assertTarget() throws {
        try assertSession()
        guard getppid() > 1, let target, !target.isTerminated,
              target.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame
        else { throw Refused.targetUnavailable }
    }

    private func owned(_ element: AXUIElement) -> Bool {
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success && pid == target?.processIdentifier
    }

    private func currentWindow() -> AXUIElement? {
        guard let application else { return nil }
        func eligible(_ candidate: AXUIElement) -> Bool {
            let minimized: Bool? = attribute(candidate, kAXMinimizedAttribute)
            return owned(candidate) && minimized != true && bounds(candidate) != nil
        }
        let listed: [AXUIElement] = attribute(application, kAXWindowsAttribute) ?? []
        if let window { return backgroundWindow(tracked: window, listed: listed.filter(eligible), same: CFEqual) }
        let focused: AXUIElement? = attribute(application, kAXFocusedWindowAttribute)
        let main: AXUIElement? = attribute(application, kAXMainWindowAttribute)
        if let preferred = [focused, main].compactMap({ $0 }).first(where: eligible) { return preferred }
        return backgroundWindow(tracked: nil, listed: listed.filter(eligible), same: CFEqual)
    }

    private func activeSheet(in window: AXUIElement) throws -> AXUIElement? {
        let sheets = children(window).filter { child in
            let role: String? = attribute(child, kAXRoleAttribute)
            return owned(child) && role == kAXSheetRole
        }
        guard sheets.count <= 1 else { throw Refused.focusChanged }
        return sheets.first
    }

    private func userInputSince(_ start: TimeInterval) -> Bool {
        guard let any = CGEventType(rawValue: UInt32.max) else { return true }
        let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: any)
        return !idle.isFinite || idle < ProcessInfo.processInfo.systemUptime - start
    }

    private func followSuccessor() async throws {
        guard let application, let tracked = window, let evidence = successorEvidence,
              evidence.windows.contains(where: { CFEqual($0, tracked) }) else { return }
        guard ProcessInfo.processInfo.systemUptime - evidence.started <= 3,
              !userInputSince(evidence.started) else { successorEvidence = nil; return }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target?.processIdentifier else { return }
        let listed: [AXUIElement] = attribute(application, kAXWindowsAttribute) ?? []
        let focused: AXUIElement? = attribute(application, kAXFocusedWindowAttribute)
        guard let candidate = newFocusedWindow(before: evidence.windows, after: listed.filter(owned),
                                              focused: focused, same: CFEqual),
              !CFEqual(candidate, tracked), let frame = bounds(candidate) else { return }
        let inventory = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        try assertTarget()
        let matches = inventory.windows.filter {
            $0.owningApplication?.processID == target?.processIdentifier && matchingBounds($0.frame, frame)
        }
        guard matches.count == 1, let captured = matches.first, captured.windowID != captureWindowID,
              !userInputSince(evidence.started), hasFocus(candidate), bounds(candidate) == frame else { return }
        successorEvidence = nil
        window = candidate
        captureWindowID = captured.windowID
        observedSheet = nil
        invalidateWindowObservation()
    }

    private func invalidateWindowObservation() {
        observedBounds = nil
        observedFocus = nil
        intendedEditable = nil
        intendedEditablePoint = nil
        revision += 1
        output.send(Reply(event: "screenChanged", revision: revision))
    }

    private func selectedWindow() async throws -> (AXUIElement, SCWindow, CGRect)? {
        guard let candidate = currentWindow(), owned(candidate), let frame = bounds(candidate) else { return nil }
        let inventory = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        try assertTarget()
        let matches = inventory.windows.filter {
            $0.owningApplication?.processID == target?.processIdentifier && matchingBounds($0.frame, frame) &&
                (captureWindowID == nil || $0.windowID == captureWindowID)
        }
        if matches.count > 1 { throw Refused.targetAmbiguous }
        guard matches.count == 1, let match = matches.first else { return nil }
        return (candidate, match, frame)
    }

    private func frame(passive: Bool) async throws -> Data {
        if !passive { observedBounds = nil }
        let started = ProcessInfo.processInfo.systemUptime
        let wasForeground = NSWorkspace.shared.frontmostApplication?.processIdentifier == target?.processIdentifier
        try await followSuccessor()
        // An unavailable tracked window may be between native transition phases.
        guard currentWindow() != nil else { throw Refused.targetNotCapturable }
        guard let (window, match, before) = try await selectedWindow() else { throw Refused.targetNotCapturable }
        let sheet = try activeSheet(in: window)
        if !sameElement(sheet, observedSheet) {
            observedSheet = sheet
            invalidateWindowObservation()
        }
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.showsCursor = false
        config.preservesAspectRatio = false
        let image = try await SCScreenshotManager.captureImage(
            contentFilter: SCContentFilter(desktopIndependentWindow: match), configuration: config)
        try assertTarget()
        guard let current = currentWindow(), CFEqual(current, window), bounds(window) == before,
              try sameElement(activeSheet(in: window), sheet) else { throw Refused.geometryChanged }
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 4 * 1024 * 1024 else { throw Refused.imageFailed }
        if !passive {
            guard wasForeground == (NSWorkspace.shared.frontmostApplication?.processIdentifier == target?.processIdentifier)
            else { throw Refused.focusChanged }
            observedFocus = focusedControl()
            observedForeground = wasForeground
            observedBounds = before
            observationStarted = started
        }
        return png
    }

    private func writable(_ element: AXUIElement, _ name: String) -> Bool {
        var enabled = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, name as CFString, &enabled) == .success && enabled.boolValue
    }

    private func perform(_ element: AXUIElement, action: String) throws {
        guard owned(element) else { throw Refused.targetUnavailable }
        let result = AXUIElementPerformAction(element, action as CFString)
        if result == .actionUnsupported || result == .notImplemented { throw Refused.unsupportedAction }
        guard result == .success else { throw Refused.actionUncertain }
    }

    private func focusedControl() -> AXUIElement? {
        guard let target else { return nil }
        let focused: AXUIElement? = application.flatMap { attribute($0, kAXFocusedUIElementAttribute) }
        if let focused, owned(focused) { return focused }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier else { return nil }
        let system = AXUIElementCreateSystemWide()
        _ = AXUIElementSetMessagingTimeout(system, 0.15)
        let current: AXUIElement? = attribute(system, kAXFocusedUIElementAttribute)
        return current.flatMap { owned($0) ? $0 : nil }
    }

    private func sameElement(_ lhs: AXUIElement?, _ rhs: AXUIElement?) -> Bool {
        if let lhs, let rhs { return CFEqual(lhs, rhs) }
        return lhs == nil && rhs == nil
    }

    private func belongsToInputSurface(_ element: AXUIElement, _ window: AXUIElement) -> Bool {
        guard belongsToWindow(element, window) else { return false }
        guard let sheet = observedSheet else { return true }
        var node = element
        for _ in 0..<24 {
            guard owned(node) else { return false }
            if CFEqual(node, sheet) { return true }
            guard let parent: AXUIElement = attribute(node, kAXParentAttribute), !CFEqual(parent, node)
            else { return false }
            node = parent
        }
        return false
    }

    private func belongsToWindow(_ element: AXUIElement, _ window: AXUIElement) -> Bool {
        var node = element
        for _ in 0..<24 {
            guard owned(node) else { return false }
            if CFEqual(node, window) { return true }
            if let owner: AXUIElement = attribute(node, kAXWindowAttribute), CFEqual(owner, window) { return true }
            guard let parent: AXUIElement = attribute(node, kAXParentAttribute), !CFEqual(parent, node) else { return false }
            node = parent
        }
        return false
    }

    private func clickHit(_ point: CGPoint, window: AXUIElement, foreground: Bool) throws -> AXUIElement {
        guard let application else { throw Refused.targetUnavailable }
        let root = foreground ? AXUIElementCreateSystemWide() : application
        if foreground { _ = AXUIElementSetMessagingTimeout(root, 0.15) }
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit) == .success,
              let hit else { throw Refused.clickHitUnavailable }
        guard belongsToInputSurface(hit, window) else { throw Refused.clickTargetMismatch }
        return hit
    }

    private func pressableAncestor(of hit: AXUIElement, within window: AXUIElement, point: CGPoint) -> AXUIElement? {
        var node = hit
        for _ in 0..<24 {
            guard owned(node), !CFEqual(node, window) else { return nil }
            var actions: CFArray?
            if bounds(node)?.contains(point) == true,
               AXUIElementCopyActionNames(node, &actions) == .success,
               (actions as? [String])?.contains(kAXPressAction) == true { return node }
            guard let parent: AXUIElement = attribute(node, kAXParentAttribute),
                  !CFEqual(parent, node), belongsToWindow(parent, window) else { return nil }
            node = parent
        }
        return nil
    }

    private func isEditable(_ element: AXUIElement) -> Bool {
        let role: String? = attribute(element, kAXRoleAttribute)
        let subrole: String? = attribute(element, kAXSubroleAttribute)
        let enabled: Bool? = attribute(element, kAXEnabledAttribute)
        return enabled != false && backgroundSafeRole(role, subrole: subrole) &&
            (role == kAXTextAreaRole || role == kAXTextFieldRole ||
                (role == kAXComboBoxRole && writable(element, kAXSelectedTextAttribute)))
    }

    private func editableAncestor(of hit: AXUIElement, within window: AXUIElement) -> AXUIElement? {
        var node = hit
        for _ in 0..<24 {
            guard belongsToWindow(node, window), !CFEqual(node, window) else { return nil }
            if isEditable(node) { return node }
            guard let parent: AXUIElement = attribute(node, kAXParentAttribute), !CFEqual(parent, node)
            else { return nil }
            node = parent
        }
        return nil
    }

    private func boundFocus(in window: AXUIElement) throws -> AXUIElement {
        guard let intendedEditable else { throw Refused.editableTargetRequired }
        guard let focused = focusedControl(), let observedFocus else { throw Refused.focusUnavailable }
        guard CFEqual(focused, observedFocus), CFEqual(focused, intendedEditable),
              belongsToInputSurface(focused, window), isEditable(focused) else { throw Refused.focusChanged }
        if let location = intendedEditablePoint,
           NSWorkspace.shared.frontmostApplication?.processIdentifier == target?.processIdentifier {
            let hit = try clickHit(location, window: window, foreground: true)
            guard let editable = editableAncestor(of: hit, within: window), CFEqual(editable, focused)
            else { throw Refused.clickTargetChanged }
        }
        return focused
    }

    private func postForeground(_ events: [CGEvent], window: AXUIElement, bounds observed: CGRect,
                                point: CGPoint? = nil, expectedHit: AXUIElement? = nil,
                                assertInputTarget: () throws -> Void) throws {
        guard let pid = target?.processIdentifier else { throw Refused.targetUnavailable }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { throw Refused.foregroundRequired }
        guard CGPreflightPostEventAccess() else { throw Refused.accessibility }
        for index in stride(from: 0, to: events.count, by: 2) {
            do {
                if let point {
                    let hit = try clickHit(point, window: window, foreground: true)
                    guard let expectedHit, CFEqual(hit, expectedHit) else { throw Refused.clickTargetChanged }
                } else {
                    _ = try boundFocus(in: window)
                }
                try assertInputTarget()
                guard bounds(window) == observed else { throw Refused.geometryChanged }
                guard hasFocus(window) else { throw Refused.focusChanged }
            } catch {
                if index > 0 { throw Refused.actionUncertain }
                throw error
            }
            events[index].post(tap: .cgSessionEventTap)
            events[index + 1].post(tap: .cgSessionEventTap)
        }
    }

    private func apply(_ request: Request, window: AXUIElement) async throws -> String? {
        guard let input = request.input, request.revision == revision,
              let observed = observedBounds else { throw Refused.observationMismatch }
        guard bounds(window) == observed else { throw Refused.geometryChanged }
        var dispatch: String?
        observedBounds = nil
        let started = ProcessInfo.processInfo.systemUptime
        let windows: [AXUIElement]? = application.flatMap { attribute($0, kAXWindowsAttribute) }
        successorEvidence = nil
        let assertInputTarget = {
            try self.assertTarget()
            guard let current = self.currentWindow(), CFEqual(current, window),
                  try self.sameElement(self.activeSheet(in: window), self.observedSheet) else { throw Refused.focusChanged }
            let isForeground = NSWorkspace.shared.frontmostApplication?.processIdentifier == self.target?.processIdentifier
            guard !self.observedForeground || isForeground else { throw Refused.focusChanged }
            if isForeground {
                guard self.hasFocus(window) else { throw Refused.focusChanged }
                guard !IsSecureEventInputEnabled() else { throw Refused.secureInput }
                let state = CGEventSourceStateID.hidSystemState
                let held = [CGMouseButton.left, .right, .center].contains {
                    CGEventSource.buttonState(state, button: $0)
                } || !CGEventSource.flagsState(state).intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).isEmpty
                // Quartz defines the all-events sentinel as UInt32.max.
                guard let anyInput = CGEventType(rawValue: UInt32.max) else { throw Refused.humanActive }
                let idle = CGEventSource.secondsSinceLastEventType(state, eventType: anyInput)
                let age = ProcessInfo.processInfo.systemUptime - self.observationStarted
                if let refusal = foregroundInputRefusal(idle: idle, frameAge: age, held: held) { throw refusal }
            }
        }
        try assertInputTarget()
        do {
            switch input.kind {
            case "click":
                let location = try point(observed, x: input.x, y: input.y, width: width, height: height)
                let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier == target?.processIdentifier
                let hit = try clickHit(location, window: window, foreground: foreground)
                intendedEditable = nil
                intendedEditablePoint = nil
                let editableHit = editableAncestor(of: hit, within: window)
                if let control = pressableAncestor(of: hit, within: window, point: location),
                   belongsToInputSurface(control, window),
                   backgroundSafeRole(attribute(control, kAXRoleAttribute), subrole: attribute(control, kAXSubroleAttribute)) {
                    try assertInputTarget()
                    guard bounds(window) == observed else { throw Refused.geometryChanged }
                    let currentHit = try clickHit(location, window: window, foreground: foreground)
                    guard let currentControl = pressableAncestor(of: currentHit, within: window, point: location),
                          CFEqual(currentControl, control) else { throw Refused.clickTargetChanged }
                    try assertInputTarget()
                    do {
                        try perform(control, action: kAXPressAction)
                        dispatch = "accessibility"
                    } catch Refused.unsupportedAction {
                        // An explicit no-op may use the verified foreground path.
                    }
                }
                if dispatch == nil {
                    guard foreground else { throw Refused.foregroundRequired }
                    let events = try [CGEventType.leftMouseDown, .leftMouseUp].map { type in
                        guard let event = CGEvent(mouseEventSource: nil, mouseType: type,
                                                  mouseCursorPosition: location, mouseButton: .left) else {
                            throw Refused.unsupportedAction
                        }
                        event.setIntegerValueField(.mouseEventClickState, value: 1)
                        return event
                    }
                    try postForeground(events, window: window, bounds: observed, point: location, expectedHit: hit,
                                       assertInputTarget: assertInputTarget)
                    dispatch = "foreground"
                }
                intendedEditable = editableHit
                intendedEditablePoint = editableHit == nil ? nil : location
            case "type":
                guard let text = input.text, !text.isEmpty, text.utf8.count <= 1024 else { throw Refused.invalidInput }
                let editable = try boundFocus(in: window)
                guard !text.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
                    throw Refused.invalidInput
                }
                var selection = CFRange(location: 0, length: 0)
                guard let before: String = attribute(editable, kAXValueAttribute),
                      let selected: AXValue = attribute(editable, kAXSelectedTextRangeAttribute),
                      AXValueGetValue(selected, .cfRange, &selection),
                      let expected = replacingSelection(in: before, range: selection, with: text), expected != before
                else { throw Refused.editableTargetRequired }
                let verifySelection = {
                    try assertInputTarget()
                    var actual = CFRange(location: 0, length: 0)
                    guard let value: String = attribute(editable, kAXValueAttribute), value == before,
                          let range: AXValue = attribute(editable, kAXSelectedTextRangeAttribute),
                          AXValueGetValue(range, .cfRange, &actual),
                          actual.location == selection.location, actual.length == selection.length
                    else { throw Refused.focusChanged }
                }
                if writable(editable, kAXSelectedTextAttribute) {
                    try verifySelection()
                    guard bounds(window) == observed else { throw Refused.geometryChanged }
                    _ = try boundFocus(in: window)
                    guard AXUIElementSetAttributeValue(editable, kAXSelectedTextAttribute as CFString, text as CFString) == .success
                    else { throw Refused.actionUncertain }
                } else {
                    let events = try textEvents(text)
                    try verifySelection()
                    try postForeground(events, window: window, bounds: observed,
                                       assertInputTarget: assertInputTarget)
                }
                // Read only the bound field. A successful dispatch alone is not proof of editing.
                let deadline = ContinuousClock.now + .milliseconds(400)
                while true {
                    guard !closing else { throw Refused.actionUncertain }
                    do { try assertTarget() } catch { throw Refused.actionUncertain }
                    if let after: String = attribute(editable, kAXValueAttribute), after == expected { break }
                    guard ContinuousClock.now < deadline else { throw Refused.actionUncertain }
                    try await Task.sleep(for: .milliseconds(50))
                }
            case "key":
                try postForeground(returnEvents(input.key), window: window, bounds: observed,
                                   assertInputTarget: assertInputTarget)
            case "menu":
                guard let path = input.path, (2...4).contains(path.count), let application,
                      var element: AXUIElement = attribute(application, kAXMenuBarAttribute) else { throw Refused.invalidInput }
                for title in path {
                    let direct = children(element).flatMap { child -> [AXUIElement] in
                        let role: String? = attribute(child, kAXRoleAttribute)
                        return role == kAXMenuRole ? children(child) : [child]
                    }
                    let matches = direct.filter { node in
                        let name: String? = attribute(node, kAXTitleAttribute)
                        return owned(node) && name == title
                    }
                    guard matches.count == 1, let next = matches.first else { throw Refused.unsupportedAction }
                    element = next
                }
                guard observedSheet == nil else { throw Refused.focusChanged }
                try assertInputTarget()
                guard bounds(window) == observed else { throw Refused.geometryChanged }
                try perform(element, action: kAXPressAction)
            default:
                throw Refused.unsupportedAction
            }
        } catch Refused.actionUncertain {
            if let windows, input.kind != "type" { successorEvidence = (windows.filter(owned), started) }
            throw Refused.actionUncertain
        }
        if let windows, input.kind != "type" { successorEvidence = (windows.filter(owned), started) }
        revision += 1
        return dispatch
    }

    private func receive(_ request: Request) async {
        guard !closing else { return }
        if request.op == "close" { end(id: request.id); return }
        do {
            try assertTarget()
            switch request.op {
            case "frame", "preview":
                let png = try await frame(passive: request.op == "preview")
                output.send(Reply(id: request.id, ok: true, revision: revision, png: png))
            case "handoff":
                output.send(Reply(id: request.id, ok: true, ready: try localReady(request.target)))
            case "input":
                guard let window else { throw Refused.targetUnavailable }
                let dispatch: String?
                if request.input?.kind == "focus" {
                    try await focus(request, window: window)
                    dispatch = nil
                } else {
                    dispatch = try await apply(request, window: window)
                }
                output.send(Reply(id: request.id, ok: true, dispatch: dispatch, revision: revision))
            default:
                throw Refused.invalidInput
            }
        } catch let error as Refused {
            output.send(Reply(id: request.id, ok: false, code: error.rawValue))
            switch error {
            case .graphicalSession, .screenRecording, .accessibility, .desktopLocked, .targetUnavailable:
                end()
            default:
                break
            }
        } catch {
            output.send(Reply(id: request.id, ok: false, code: "imageFailed"))
        }
    }

    private func end(id: Int? = nil) {
        guard !closing else { return }
        closing = true
        observedBounds = nil
        output.send(id.map { Reply(id: $0, ok: true) } ?? Reply(event: "closed"), exitAfter: true)
    }
}

@main
struct DesktopHelper {
    @MainActor
    static func main() throws {
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["--self-test"]:
            let frame = CGRect(x: -100, y: 80, width: 200, height: 100)
            let first = try point(frame, x: 0, y: 0, width: 100, height: 50)
            precondition(first == CGPoint(x: -99, y: 81))
            precondition(matchingBounds(frame, frame.offsetBy(dx: 1, dy: 1)))
            precondition(!matchingBounds(frame, frame.offsetBy(dx: 3, dy: 0)))
            precondition(!backgroundSafeRole(kAXTextFieldRole, subrole: kAXSecureTextFieldSubrole))
            precondition(backgroundWindow(tracked: nil, listed: [1], same: ==) == 1)
            precondition(backgroundWindow(tracked: nil, listed: [1, 2], same: ==) == nil)
            precondition(backgroundWindow(tracked: 2, listed: [1, 2], same: ==) == 2)
            precondition(backgroundWindow(tracked: 2, listed: [1], same: ==) == nil)
            precondition(newFocusedWindow(before: [1], after: [1, 2], focused: 2, same: ==) == 2)
            precondition(newFocusedWindow(before: [1, 2], after: [1, 2], focused: 2, same: ==) == nil)
            precondition(newFocusedWindow(before: [1], after: [1, 2, 3], focused: 2, same: ==) == nil)
            precondition(newFocusedWindow(before: [1], after: [1, 2], focused: 1, same: ==) == nil)
            precondition(replacingSelection(in: "a😀b", range: CFRange(location: 1, length: 2), with: "new") == "anewb")
            precondition(replacingSelection(in: "old", range: CFRange(location: 2, length: 2), with: "new") == nil)
            precondition(CGEventType(rawValue: UInt32.max) != nil)
            precondition(foregroundInputRefusal(idle: 0.1, frameAge: 0.05, held: false) == .humanActive)
            precondition(foregroundInputRefusal(idle: 3, frameAge: 1, held: true) == .humanActive)
            precondition(foregroundInputRefusal(idle: 2, frameAge: 3, held: false) == .localInputSinceObservation)
            precondition(foregroundInputRefusal(idle: 3, frameAge: 2, held: false) == nil)
            precondition(foregroundInputRefusal(idle: 18, frameAge: 15, held: false) == nil)
            do {
                _ = try point(frame, x: 100, y: 0, width: 100, height: 50)
                preconditionFailure("out-of-window click was accepted")
            } catch Refused.invalidInput {}
            let enter = try returnEvents("Enter")
            precondition(enter.map(\.type) == [.keyDown, .keyUp] && enter[0].flags.isEmpty)
            let lineBreak = try returnEvents("Shift+Return")
            precondition(lineBreak.allSatisfy { $0.flags == .maskShift })
            let emoji = try textEvents("😀")
            precondition(emoji.map(\.type) == [.keyDown, .keyUp])
            precondition(NSEvent(cgEvent: emoji[0])?.characters == "😀")
            do {
                _ = try textEvents("text\n")
                preconditionFailure("text action accepted an implicit Return")
            } catch Refused.invalidInput {}
            let pipe = Pipe()
            let data = Data("{\"id\":1,\"op\":\"frame\"}\n".utf8)
            try pipe.fileHandleForWriting.write(contentsOf: data)
            let watchdog = DispatchWorkItem { exit(1) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 2, execute: watchdog)
            var bytes = [UInt8](repeating: 0, count: 4096)
            let count = readPipe(pipe.fileHandleForReading.fileDescriptor, into: &bytes)
            watchdog.cancel()
            precondition(count == data.count && Data(bytes.prefix(count)) == data)
            print("PASS app window coordinates, protected text exclusion and short requests on an open pipe")
        case ["--preflight"]:
            guard hasGraphicalSession() else {
                print(#"{"code":"graphicalSession"}"#)
                return
            }
            print(#"{"code":"available","screenRecording":\#(CGPreflightScreenCaptureAccess()),"accessibility":\#(AXIsProcessTrusted())}"#)
        case ["--request-permission", "screenRecording"]:
            if hasGraphicalSession() && !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        case ["--request-permission", "accessibility"]:
            if hasGraphicalSession() && !AXIsProcessTrusted() {
                // Use the documented key without importing the legacy mutable C global.
                let key = "AXTrustedCheckOptionPrompt"
                _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
            }
        default:
            let args = Array(CommandLine.arguments.dropFirst())
            guard (3...4).contains(args.count), args[0] == "--serve", args[1].utf8.count <= 160,
                  ["foreground", "background", "wait"].contains(args[2]),
                  privateChannel(STDIN_FILENO), privateChannel(STDOUT_FILENO), getppid() > 1 else { exit(1) }
            if let failure = permissionFailure() {
                print("{\"event\":\"unavailable\",\"code\":\"\(failure.rawValue)\"}")
                return
            }
            let url = args.count == 4 ? URL(string: args[3]) : nil
            if args.count == 4 {
                guard ["com.google.chrome", "com.apple.safari"].contains(args[1].lowercased()),
                      args[3].utf8.count <= 2048,
                      let url, ["https", "http"].contains(url.scheme ?? ""), url.host != nil else { exit(1) }
            }
            let driver = BackgroundApp(bundleID: args[1], foreground: args[2] == "foreground",
                                       waitForWindow: args[2] == "wait", initialURL: url)
            let app = NSApplication.shared
            app.delegate = driver
            withExtendedLifetime(driver) { app.run() }
        }
    }
}
