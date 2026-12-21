import AppKit
import ApplicationServices
import Carbon
import CryptoKit
import ImageIO
import ScreenCaptureKit
import Security

enum Refused: String, Error {
    case graphicalSession, screenRecording, accessibility, desktopLocked
    case targetUnavailable, staleFrame, hitNotObserved, sheetChanged, frontmostChanged, humanActive, secureInput, invalidInput, unsupportedAction
    case actionUncertain, imageFailed, foregroundRequired
    case focusUnavailable, focusChanged, editableTargetRequired, editableStateUnavailable, geometryChanged, targetAmbiguous, targetNotCapturable, activationFailed
    case desktopBusy
    case observationMismatch, localInputSinceObservation, clickHitUnavailable, clickTargetMismatch, clickTargetChanged
    case hitObservedWithoutBounds, hitInventoryIncomplete, observedHitBoundsChanged, recaptureHitChanged, recaptureHitBoundsChanged
    case dispatchHitChanged, dispatchHitBoundsChanged, pressControlChanged, pressControlNotObserved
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

func captureMatch(_ frame: CGRect, among windows: [SCWindow]) -> SCWindow? {
    let matches = windows.filter { matchingBounds($0.frame, frame) }
    return matches.count == 1 ? matches.first : nil
}

struct RasterDifference: Error, Encodable, Sendable {
    let changed: Int
    let inTargets: Int
    let alphaOnly: Int
    let tiles: Int
    let peakDelta: Int
    let changedWidth: Int
    let changedHeight: Int
    let inWebContent: Int?
    let inFocusedEditable: Int?
}

func requireObservedContent(_ observed: CGImage, current: CGImage, targets: [CGRect] = [],
                            surfaces: () -> (web: CGRect?, editable: CGRect?) = { (nil, nil) }) throws {
    let width = observed.width
    let height = observed.height
    guard width == current.width, height == current.height else { throw Refused.geometryChanged }
    func normalized(_ image: CGImage) throws -> Data {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: width * 4, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let bytes = context.data else { throw Refused.imageFailed }
        context.setBlendMode(.copy)
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return Data(bytes: bytes, count: context.bytesPerRow * context.height)
    }
    let before = try normalized(observed)
    let after = try normalized(current)
    guard before != after else { return }
    var changed = 0
    var inTargets = 0
    var alphaOnly = 0
    var tiles: UInt64 = 0
    var peakDelta = 0
    var minX = width
    var minY = height
    var maxX = -1
    var maxY = -1
    let regions = surfaces()
    var inWebContent = 0
    var inFocusedEditable = 0
    before.withUnsafeBytes { (first: UnsafeRawBufferPointer) in
        after.withUnsafeBytes { (second: UnsafeRawBufferPointer) in
            for index in stride(from: 0, to: first.count, by: 4) {
                let red = abs(Int(first[index]) - Int(second[index]))
                let green = abs(Int(first[index + 1]) - Int(second[index + 1]))
                let blue = abs(Int(first[index + 2]) - Int(second[index + 2]))
                let alpha = abs(Int(first[index + 3]) - Int(second[index + 3]))
                let peak = max(red, green, blue, alpha)
                guard peak != 0 else { continue }
                let pixel = index / 4
                let x = pixel % width
                let y = pixel / width
                changed += 1
                if red == 0 && green == 0 && blue == 0 { alphaOnly += 1 }
                let center = CGPoint(x: CGFloat(x) + 0.5, y: CGFloat(y) + 0.5)
                if targets.contains(where: { $0.contains(center) }) { inTargets += 1 }
                if regions.web?.contains(center) == true { inWebContent += 1 }
                if regions.editable?.contains(center) == true { inFocusedEditable += 1 }
                minX = min(minX, x)
                minY = min(minY, y)
                maxX = max(maxX, x)
                maxY = max(maxY, y)
                tiles |= UInt64(1) << ((y * 8 / height) * 8 + x * 8 / width)
                peakDelta = max(peakDelta, peak)
            }
        }
    }
    throw RasterDifference(changed: changed, inTargets: inTargets, alphaOnly: alphaOnly,
                           tiles: tiles.nonzeroBitCount, peakDelta: peakDelta,
                           changedWidth: maxX - minX + 1, changedHeight: maxY - minY + 1,
                           inWebContent: regions.web.map { _ in inWebContent },
                           inFocusedEditable: regions.editable.map { _ in inFocusedEditable })
}

func shouldSampleMissingHit(bundleID: String, inputKind: String, refusal: Refused, missing: Refused) -> Bool {
    switch bundleID.lowercased() {
    case "com.google.chrome": return refusal == missing || refusal == .hitObservedWithoutBounds
    case "com.apple.safari": return inputKind == "click" && refusal == missing
    default: return false
    }
}

func targetRasterRegion(_ target: CGRect, at point: CGPoint, image: CGRect) -> CGRect {
    target.insetBy(dx: -2, dy: -2)
        .intersection(CGRect(x: point.x - 64, y: point.y - 40, width: 128, height: 80))
        .integral.intersection(image)
}

func corridorIntersects(_ rect: CGRect, from start: CGPoint, to end: CGPoint) -> Bool {
    let area = rect.insetBy(dx: -1, dy: -1)
    var first: CGFloat = 0
    var last: CGFloat = 1
    for (origin, delta, low, high) in [(start.x, end.x - start.x, area.minX, area.maxX),
                                      (start.y, end.y - start.y, area.minY, area.maxY)] {
        if delta == 0 {
            if origin < low || origin > high { return false }
        } else {
            let a = (low - origin) / delta
            let b = (high - origin) / delta
            first = max(first, min(a, b))
            last = min(last, max(a, b))
            if first > last { return false }
        }
    }
    return true
}

func inspectDragSurface<Element>(_ root: Element, from start: CGPoint, to end: CGPoint,
                                 same: (Element, Element) -> Bool, bounds: (Element) -> CGRect?,
                                 children: (Element, Int) throws -> [Element],
                                 inspect: (Element) throws -> Void) throws {
    let deadline = ContinuousClock.now + .milliseconds(300)
    var remaining = 511
    var pending = [root]
    var index = 0
    while index < pending.count {
        guard ContinuousClock.now < deadline else { throw Refused.clickHitUnavailable }
        let element = pending[index]
        index += 1
        if bounds(element).map({ corridorIntersects($0, from: start, to: end) }) != false {
            try inspect(element)
        }
        // AX parent bounds describe the element, without proving its descendants are clipped.
        let descendants = try children(element, remaining)
        guard descendants.count <= remaining else { throw Refused.clickHitUnavailable }
        remaining -= descendants.count
        for child in descendants where !pending.contains(where: { same($0, child) }) {
            pending.append(child)
        }
    }
    guard ContinuousClock.now < deadline else { throw Refused.clickHitUnavailable }
}

func gestureRasterRegions(from start: CGPoint, to end: CGPoint, image: CGRect) -> [CGRect] {
    let dx = end.x - start.x
    let dy = end.y - start.y
    let steps = max(1, min(96, Int(ceil(max(abs(dx), abs(dy)) / 32))))
    return (0..<steps).map { index in
        let first = CGFloat(index) / CGFloat(steps)
        let last = CGFloat(index + 1) / CGFloat(steps)
        let a = CGPoint(x: start.x + first * dx, y: start.y + first * dy)
        let b = CGPoint(x: start.x + last * dx, y: start.y + last * dy)
        return CGRect(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(a.x - b.x), height: abs(a.y - b.y))
            .insetBy(dx: -14, dy: -14).integral.intersection(image)
    }
}

func requireTargetRaster(_ before: CGImage, _ after: CGImage, region: CGRect) throws {
    guard !region.isEmpty, !region.isNull, let first = before.cropping(to: region),
          let second = after.cropping(to: region) else { throw Refused.staleFrame }
    try requireObservedContent(first, current: second)
}

func requireSameSelection<Element>(_ observed: [Element], _ current: [Element],
                                   same: (Element, Element) -> Bool) throws {
    var unmatched = current
    for element in observed {
        guard let index = unmatched.firstIndex(where: { same(element, $0) })
        else { throw Refused.clickTargetChanged }
        unmatched.remove(at: index)
    }
    guard unmatched.isEmpty else { throw Refused.clickTargetChanged }
}

func requireSameSelectionFlag(_ observed: Bool?, _ current: Bool?) throws {
    guard observed == current else { throw Refused.clickTargetChanged }
}

func requireSameSelectionAttributes<Element>(_ observed: [String: [Element]], _ current: [String: [Element]],
                                             same: (Element, Element) -> Bool) throws {
    guard observed.keys.allSatisfy({ current[$0] != nil }) else { throw Refused.clickTargetChanged }
    for (name, selected) in current {
        try requireSameSelection(observed[name] ?? [], selected, same: same)
    }
}

func requireObservedHits<Element>(_ hits: [(element: Element, bounds: CGRect)],
                                  in observed: [(element: Element, bounds: CGRect?)],
                                  same: (Element, Element) -> Bool,
                                  missing: Refused = .hitNotObserved) throws {
    for hit in hits {
        let matches = observed.filter { same($0.element, hit.element) }
        guard !matches.isEmpty else { throw missing }
        guard matches.contains(where: { $0.bounds != nil }) else { throw Refused.hitObservedWithoutBounds }
        guard matches.contains(where: { $0.bounds == hit.bounds }) else { throw Refused.observedHitBoundsChanged }
    }
}

func matchesOriginatingArea<Element>(_ expected: (element: Element, bounds: CGRect)?,
                                     hit: (element: Element, bounds: CGRect)?,
                                     editable: (element: Element, bounds: CGRect)?,
                                     same: (Element, Element) -> Bool) -> Bool {
    guard let expected, let hit, let editable else { return false }
    return same(expected.element, hit.element) && same(expected.element, editable.element) &&
        expected.bounds == hit.bounds && expected.bounds == editable.bounds
}

func provesClickedEditable<Element>(expected: Element?, priorFocus: Element?, focused: Element, pointEditable: Element,
                                    stableHit: Bool, expectedArea: (element: Element, bounds: CGRect)?,
                                    hitArea: (element: Element, bounds: CGRect)?,
                                    editableArea: (element: Element, bounds: CGRect)?,
                                    same: (Element, Element) -> Bool) -> Bool {
    guard same(focused, pointEditable) else { return false }
    if let expected { return same(expected, focused) }
    guard stableHit, let priorFocus,
          matchesOriginatingArea(expectedArea, hit: hitArea, editable: editableArea, same: same) else { return false }
    return !same(priorFocus, focused)
}

func opaqueWindowID(pid: pid_t, launch: Date, window: CGWindowID) -> String {
    let key = "\(pid):\(launch.timeIntervalSinceReferenceDate.bitPattern):\(window)"
    return SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
}

final class DesktopLease {
    private let fd: Int32

    static func path(for identity: String) throws -> String {
        var bytes = [CChar](repeating: 0, count: Int(PATH_MAX))
        let count = confstr(_CS_DARWIN_USER_TEMP_DIR, &bytes, bytes.count)
        guard count > 1, count <= bytes.count else { throw Refused.desktopBusy }
        let directory = URL(fileURLWithPath: String(decoding: bytes.prefix(count - 1).map(UInt8.init(bitPattern:)), as: UTF8.self))
        return directory.appendingPathComponent("ponderosa-desktop-" + identity + ".lock").path
    }

    init(_ identity: String) throws {
        let file = try Self.path(for: identity)
        let handle = open(file, O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC | O_RDWR, 0o600)
        guard handle >= 0 else { throw Refused.desktopBusy }
        var info = stat()
        guard fstat(handle, &info) == 0, info.st_uid == geteuid(), info.st_nlink == 1,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o077 == 0,
              flock(handle, LOCK_EX | LOCK_NB) == 0 else {
            close(handle)
            throw Refused.desktopBusy
        }
        fd = handle
    }

    // Keep the inode stable for other helpers opening the same lock.
    deinit { close(fd) }
}

struct WindowChoice: Encodable {
    let id: String
    let title: String
    let focused: Bool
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

func shortcutEvents(_ key: String?) throws -> [CGEvent] {
    let code: CGKeyCode
    let modifiers: CGEventFlags
    switch key {
    case "Enter", "Return": (code, modifiers) = (CGKeyCode(kVK_Return), [])
    case "Shift+Enter", "Shift+Return": (code, modifiers) = (CGKeyCode(kVK_Return), .maskShift)
    case "Meta+L", "Cmd+L": (code, modifiers) = (CGKeyCode(kVK_ANSI_L), .maskCommand)
    case "Meta+A", "Cmd+A": (code, modifiers) = (CGKeyCode(kVK_ANSI_A), .maskCommand)
    case "Tab": (code, modifiers) = (CGKeyCode(kVK_Tab), [])
    case "Shift+Tab": (code, modifiers) = (CGKeyCode(kVK_Tab), .maskShift)
    default: throw Refused.invalidInput
    }
    return try [true, false].map { down in
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
            throw Refused.unsupportedAction
        }
        event.flags = modifiers
        return event
    }
}

typealias TextKey = (code: CGKeyCode, flags: CGEventFlags)

func currentInputSource() -> TISInputSource? {
    TISCopyCurrentKeyboardInputSource()?.takeRetainedValue()
}

func textKeyMap(_ translate: (CGKeyCode, UInt32) -> [UInt16]) -> [[UInt16]: TextKey] {
    var mapping: [[UInt16]: TextKey] = [:]
    let modifiers: [(Int, CGEventFlags)] = [(0, []), (shiftKey, .maskShift),
                                           (optionKey, .maskAlternate), (shiftKey | optionKey, [.maskShift, .maskAlternate])]
    for (carbon, flags) in modifiers {
        for code in CGKeyCode(0)..<128 {
            let units = translate(code, UInt32(carbon >> 8))
            guard !units.isEmpty else { continue }
            if mapping[units] == nil { mapping[units] = (code, flags) }
        }
    }
    return mapping
}

func layoutTextKeys(_ source: TISInputSource, keyboardType: UInt32) -> [[UInt16]: TextKey] {
    guard let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return [:] }
    let data = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue()
    guard let bytes = CFDataGetBytePtr(data) else { return [:] }
    let layout = UnsafeRawPointer(bytes).assumingMemoryBound(to: UCKeyboardLayout.self)
    return textKeyMap { code, modifiers in
        var deadKey: UInt32 = 0
        var count = 0
        var units = [UInt16](repeating: 0, count: 16)
        let status = UCKeyTranslate(layout, code, UInt16(kUCKeyActionDown), modifiers, keyboardType, 0,
                                    &deadKey, units.count, &count, &units)
        return status == noErr && deadKey == 0 ? Array(units.prefix(count)) : []
    }
}

func textEvents(_ text: String, keys: [[UInt16]: TextKey] = [:], source: CGEventSource? = nil) throws -> [CGEvent] {
    // Keep editing separate from Return and Tab, which can submit or change focus.
    guard !text.unicodeScalars.contains(where: { $0.value < 32 || (127...159).contains($0.value) }) else {
        throw Refused.invalidInput
    }
    return try text.flatMap { character -> [CGEvent] in
        let units = Array(String(character).utf16)
        let key = keys[units]
        return try [true, false].map { down in
            // Unmapped clusters remain best-effort Unicode with no unrelated printable virtual key.
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: key?.code ?? 0xFF, keyDown: down) else {
                throw Refused.unsupportedAction
            }
            event.flags = key?.flags ?? []
            if down && key == nil {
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
    let toX: Int?
    let toY: Int?
    let deltaX: Int?
    let deltaY: Int?
}

struct Request: Decodable, Sendable {
    let id: Int
    let op: String
    let target: String?
    let revision: Int?
    let input: Input?
}

enum BindingStage: String, Error, Encodable, Sendable {
    case observedEditable, observedWebArea, areaMissing, areaAmbiguous, areaGeometry, areaLineage, areaNotObserved
    case expired, windowGeometry, localInput, windowFocus, secureInput, focusMissing, focusOutsideSurface
    case focusNotEditable, focusOutsidePoint, hitUnavailable, hitProtected, hitNotEditable
    case wrongEditable, hitChanged, priorFocusMissing, focusUnchanged, areaChanged, verified
    case pointEditableObserved, pointEditableUnobserved, pointEditableAmbiguous
}

// This categorizes evidence for a refusal. It never returns binding success.
func pointEditableStage<Element>(focused: Element, bounds: CGRect,
                                 observed: [(element: Element, bounds: CGRect)],
                                 same: (Element, Element) -> Bool) -> BindingStage {
    guard observed.contains(where: { same($0.element, focused) && $0.bounds == bounds })
    else { return .pointEditableUnobserved }
    return observed.contains(where: { !same($0.element, focused) }) ? .pointEditableAmbiguous : .pointEditableObserved
}

struct BindingDiagnostic: Encodable, Sendable {
    let origin: BindingStage
    var beforeCapture: BindingStage?
    var afterCapture: BindingStage?
}

enum PointerProofFailure: String, Error, Encodable, Sendable {
    case contextMissing, contextChanged, selectionSnapshotUnavailable, selectionRecheckFailed
}

enum InputDiagnostic: String, Encodable, Sendable {
    case afterCapture, finalDispatch, textPairsInterrupted
    case textReadbackUnchanged, textReadbackOther, textReadbackUnreadable
}

func textReadbackExpiry(before: String, after: String?) -> InputDiagnostic {
    guard let after else { return .textReadbackUnreadable }
    return after == before ? .textReadbackUnchanged : .textReadbackOther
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
    var windowId: String? = nil
    var windowTitle: String? = nil
    var x: Int? = nil
    var y: Int? = nil
    var raster: RasterDifference? = nil
    var binding: BindingDiagnostic? = nil
    var textStatus: String? = nil
    var diagnostic: InputDiagnostic? = nil
    var pointerProof: PointerProofFailure? = nil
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
    private let requestedWindowID: String?
    private var target: NSRunningApplication?
    private var application: AXUIElement?
    private var window: AXUIElement?
    private var captureWindowID: CGWindowID?
    private var windowChoice: WindowChoice?
    private var windowLease: DesktopLease?
    private var foregroundLease: DesktopLease?
    private var observedSheet: AXUIElement?
    private var width = 0
    private var height = 0
    private var observedBounds: CGRect?
    private var observedContent: Data?
    private var observedHits: [(element: AXUIElement, bounds: CGRect?)] = []
    private var observedInventoryIncomplete = false
    private var observedSelections: SelectionSnapshot?
    private var observedContext: [(AXUIElement, AXContext)] = []
    private var textStatus: String?
    private var nextObservationPoints: [CGPoint] = []
    private var observedFocus: AXUIElement?
    private var observedForeground = false
    private var observedFrontPID: pid_t?
    private var intendedEditable: AXUIElement? {
        didSet { intendedEditableArea = nil }
    }
    private var intendedEditableArea: PointerHit?
    private var intendedEditablePoint: CGPoint?
    private var pendingEditableClick: EditableClick?
    private var inputDiagnostic: InputDiagnostic?
    private var pointerProofFailure: PointerProofFailure?
    private var bindingDiagnostic: BindingDiagnostic?
    private var observationStarted: TimeInterval = 0
    private var revision = 0
    private var closing = false

    init(bundleID: String, foreground: Bool, waitForWindow: Bool, initialURL: URL?, requestedWindowID: String?) {
        self.bundleID = bundleID
        self.foreground = foreground
        self.waitForWindow = waitForWindow
        self.initialURL = initialURL
        self.requestedWindowID = requestedWindowID
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Task { @MainActor [self] in
            do {
                try await start()
                output.send(Reply(event: "ready", revision: 0, width: width, height: height,
                                  mode: foregroundLease == nil ? "background" : "foreground",
                                  windowId: windowChoice?.id, windowTitle: windowChoice?.title))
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

    private func runningApps() -> [NSRunningApplication] {
        NSWorkspace.shared.runningApplications.filter {
            $0.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame &&
                $0.activationPolicy == .regular && !$0.isTerminated
        }
    }

    private func applicationElement(_ app: NSRunningApplication) throws -> AXUIElement {
        guard app.activationPolicy == .regular, !app.isTerminated, app.launchDate != nil,
              app.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame else { throw Refused.targetUnavailable }
        let ax = AXUIElementCreateApplication(app.processIdentifier)
        guard AXUIElementSetMessagingTimeout(ax, 0.15) == .success else { throw Refused.targetUnavailable }
        return ax
    }

    private func attach(_ app: NSRunningApplication) throws {
        application = try applicationElement(app)
        target = app
    }

    private struct WindowCandidate {
        let choice: WindowChoice
        let app: NSRunningApplication
        let application: AXUIElement
        let window: AXUIElement
        let capture: SCWindow
    }

    private func windowChoices(_ apps: [NSRunningApplication]) async throws -> [WindowCandidate] {
        guard !apps.isEmpty else { return [] }
        let inventory = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        try assertSession()
        var choices: [WindowCandidate] = []
        for app in apps {
            guard let launch = app.launchDate, let ax = try? applicationElement(app) else { continue }
            let pid = app.processIdentifier
            let captures = inventory.windows.filter { $0.owningApplication?.processID == pid }
            let focused: AXUIElement? = attribute(ax, kAXFocusedWindowAttribute)
            let listed: [AXUIElement] = attribute(ax, kAXWindowsAttribute) ?? []
            // An incomplete inventory cannot prove a unique match in this process.
            guard listed.count <= 64 else { continue }
            let bounded = listed.compactMap { candidate -> (AXUIElement, CGRect)? in
                var owner: pid_t = 0
                guard AXUIElementGetPid(candidate, &owner) == .success, owner == pid,
                      attribute(candidate, kAXMinimizedAttribute) != true, let frame = bounds(candidate)
                else { return nil }
                return (candidate, frame)
            }
            for (candidate, frame) in bounded {
                guard let capture = captureMatch(frame, among: captures),
                      bounded.filter({ matchingBounds($0.1, capture.frame) }).count == 1 else { continue }
                let title: String? = attribute(candidate, kAXTitleAttribute)
                let choice = WindowChoice(id: opaqueWindowID(pid: pid, launch: launch, window: capture.windowID),
                                          title: String((title ?? "").prefix(160)),
                                          focused: focused.map { CFEqual($0, candidate) } ?? false)
                choices.append(WindowCandidate(choice: choice, app: app, application: ax, window: candidate, capture: capture))
            }
        }
        guard choices.count <= 64 else { throw Refused.targetAmbiguous }
        return choices
    }

    func discover() async throws -> [WindowChoice] {
        try assertSession()
        return try await windowChoices(runningApps()).map(\.choice)
    }

    private func start() async throws {
        try assertSession()
        if foreground { foregroundLease = try DesktopLease("foreground") }
        let bundleKey = SHA256.hash(data: Data(bundleID.lowercased().utf8)).map { String(format: "%02x", $0) }.joined()
        let startupLease = try requestedWindowID == nil ? DesktopLease("startup-" + bundleKey) : nil
        defer { withExtendedLifetime(startupLease) {} }
        let apps = runningApps()
        let explicit: WindowCandidate?
        if let requestedWindowID {
            let matches = try await windowChoices(apps).filter { $0.choice.id == requestedWindowID }
            guard matches.count == 1, let match = matches.first else { throw Refused.targetNotCapturable }
            explicit = match
        } else {
            guard apps.count <= 1 else { throw Refused.targetAmbiguous }
            explicit = nil
        }
        let running = explicit?.app ?? apps.first
        if let running, initialURL != nil {
            try attach(running)
            guard let application else { throw Refused.targetUnavailable }
            if let candidate = try initialWindow(application) {
                guard let match = try await windowChoices([running]).first(where: { CFEqual($0.window, candidate) })
                else { throw Refused.targetNotCapturable }
                try pin(match.choice, match.window, match.capture, app: match.app, application: match.application)
            }
        }
        let app: NSRunningApplication
        if let running, initialURL == nil {
            app = running
        } else {
            guard let url = running?.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID),
                  Bundle(url: url)?.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame else {
                throw Refused.targetUnavailable
            }
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            config.addsToRecentItems = false
            if foreground { try assertLocalIdle() }
            if let initialURL {
                app = try await NSWorkspace.shared.open([initialURL], withApplicationAt: url, configuration: config)
                if let running, app.processIdentifier != running.processIdentifier {
                    throw Refused.actionUncertain
                }
            } else {
                app = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
            }
        }
        try attach(app)
        guard let ax = application else { throw Refused.targetUnavailable }
        if let explicit {
            try pin(explicit.choice, explicit.window, explicit.capture, app: explicit.app, application: explicit.application)
        } else if window == nil {
            window = try initialWindow(ax)
        }
        let deadline = ContinuousClock.now + .seconds(waitForWindow ? 10 : 5)
        var activationStarted: TimeInterval?
        var foundWindow = false
        repeat {
            try assertTarget()
            if let activationStarted, userInputSince(activationStarted) { throw Refused.humanActive }
            if explicit == nil {
                let currentApps = runningApps()
                guard currentApps.count <= 1 else { throw Refused.targetAmbiguous }
                guard currentApps.first?.processIdentifier == app.processIdentifier else { throw Refused.targetUnavailable }
            }
            if window == nil { window = try initialWindow(ax) }
            if let (window, captureWindow, frame) = try await selectedWindow() {
                if windowLease == nil {
                    guard let launch = app.launchDate else { throw Refused.targetUnavailable }
                    let id = opaqueWindowID(pid: app.processIdentifier, launch: launch, window: captureWindow.windowID)
                    let title: String? = attribute(window, kAXTitleAttribute)
                    try pin(WindowChoice(id: id, title: String((title ?? "").prefix(160)), focused: hasFocus(window)),
                            window, captureWindow, app: app, application: ax)
                }
                if foreground && !hasFocus(window) && activationStarted == nil {
                    try assertLocalIdle()
                    try assertTarget()
                    guard windowLease != nil, foregroundLease != nil,
                          captureWindowID == captureWindow.windowID,
                          let pinned = currentWindow(), CFEqual(pinned, window), bounds(pinned) == frame
                    else { throw Refused.targetNotCapturable }
                    activationStarted = ProcessInfo.processInfo.systemUptime
                    if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
                        _ = app.activate(options: [])
                    }
                    do { try perform(window, action: kAXRaiseAction) }
                    catch { throw Refused.actionUncertain }
                    continue
                }
                if (!foreground && (explicit != nil || !waitForWindow)) || hasFocus(window) {
                    let scale = min(1, 1600 / max(frame.width, frame.height), sqrt(900_000 / (frame.width * frame.height)))
                    width = max(1, Int(frame.width * scale))
                    height = max(1, Int(frame.height * scale))
                    if foreground {
                        let sheet = try activeSheet(in: window)
                        _ = try await capture(captureWindow, window: window, bounds: frame, sheet: sheet)
                        let confirmed = try await selectedWindow()
                        guard let confirmed, CFEqual(confirmed.0, window), confirmed.1.windowID == captureWindow.windowID,
                              confirmed.2 == frame, hasFocus(window), try sameElement(activeSheet(in: window), sheet)
                        else { throw Refused.activationFailed }
                        if let activationStarted, userInputSince(activationStarted) { throw Refused.humanActive }
                    }
                    return
                }
            }
            let windows: [AXUIElement] = attribute(ax, kAXWindowsAttribute) ?? []
            let ownedWindows = windows.filter(owned)
            foundWindow = foundWindow || !ownedWindows.isEmpty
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
        let windows: [AXUIElement] = attribute(app, kAXWindowsAttribute) ?? []
        let matches = windows.filter(owned)
        guard matches.count <= 1 else { throw Refused.targetAmbiguous }
        return matches.first
    }

    private func assertLocalIdle(frameAge: TimeInterval = 0) throws {
        guard !IsSecureEventInputEnabled() else { throw Refused.secureInput }
        let state = CGEventSourceStateID.hidSystemState
        let held = [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(state, button: $0) } ||
            !CGEventSource.flagsState(state).intersection([.maskShift, .maskControl, .maskAlternate, .maskCommand]).isEmpty
        guard let any = CGEventType(rawValue: UInt32.max) else { throw Refused.humanActive }
        let idle = CGEventSource.secondsSinceLastEventType(state, eventType: any)
        if let refusal = foregroundInputRefusal(idle: idle, frameAge: frameAge, held: held) { throw refusal }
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
        guard foregroundLease != nil else { throw Refused.foregroundRequired }
        if !hasFocus(window) {
            try assertLocalIdle()
            guard !userInputSince(observationStarted) else { throw Refused.localInputSinceObservation }
            try assertTarget()
            if NSWorkspace.shared.frontmostApplication?.processIdentifier != target.processIdentifier {
                _ = target.activate(options: [])
            }
            do { try perform(window, action: kAXRaiseAction) }
            catch { throw Refused.actionUncertain }
            let deadline = ContinuousClock.now + .seconds(2)
            while !hasFocus(window) {
                do { try assertTarget() } catch { throw Refused.actionUncertain }
                guard !userInputSince(observationStarted), ContinuousClock.now < deadline else { throw Refused.actionUncertain }
                try await Task.sleep(for: .milliseconds(100))
            }
        }
        guard let selected = try? await selectedWindow(), CFEqual(selected.0, window), hasFocus(window)
        else { throw Refused.actionUncertain }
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

    private func pin(_ choice: WindowChoice, _ candidate: AXUIElement, _ captured: SCWindow,
                     app: NSRunningApplication, application ax: AXUIElement) throws {
        let next = try DesktopLease(choice.id)
        try assertSession()
        let pid = app.processIdentifier
        var owner: pid_t = 0
        guard getppid() > 1, !app.isTerminated, let launch = app.launchDate,
              app.bundleIdentifier?.caseInsensitiveCompare(bundleID) == .orderedSame,
              captured.owningApplication?.processID == pid,
              opaqueWindowID(pid: pid, launch: launch, window: captured.windowID) == choice.id,
              AXUIElementGetPid(candidate, &owner) == .success, owner == pid,
              let current: [AXUIElement] = attribute(ax, kAXWindowsAttribute),
              current.contains(where: { CFEqual($0, candidate) }),
              let frame = bounds(candidate), matchingBounds(frame, captured.frame),
              attribute(candidate, kAXMinimizedAttribute) != true else { throw Refused.targetNotCapturable }
        target = app
        application = ax
        window = candidate
        captureWindowID = captured.windowID
        windowChoice = choice
        windowLease = next
    }

    private func reconfigure(_ request: Request) async throws {
        guard request.revision == revision else { throw Refused.observationMismatch }
        if request.op == "selectWindow" {
            guard let id = request.target else { throw Refused.invalidInput }
            if id != windowChoice?.id {
                let matches = try await windowChoices(runningApps()).filter { $0.choice.id == id }
                guard matches.count == 1, let match = matches.first else { throw Refused.targetNotCapturable }
                try pin(match.choice, match.window, match.capture, app: match.app, application: match.application)
            }
        } else if foregroundLease == nil {
            foregroundLease = try DesktopLease("foreground")
        }
        observedSheet = nil
        clearWindowObservation()
        revision += 1
    }

    private func clearWindowObservation() {
        observedBounds = nil
        observedContent = nil
        observedHits = []
        observedContext = []
        observedSelections = nil
        nextObservationPoints = []
        observedFocus = nil
        intendedEditable = nil
        intendedEditablePoint = nil
        pendingEditableClick = nil
        bindingDiagnostic = nil
    }

    private func invalidateWindowObservation() {
        clearWindowObservation()
        revision += 1
        output.send(Reply(event: "screenChanged", revision: revision))
    }

    private func selectedWindow() async throws -> (AXUIElement, SCWindow, CGRect)? {
        guard let candidate = currentWindow(), owned(candidate), let frame = bounds(candidate) else { return nil }
        let inventory = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        try assertTarget()
        let captures = inventory.windows.filter { $0.owningApplication?.processID == target?.processIdentifier }
        guard let match = captureMatch(frame, among: captures),
              captureWindowID == nil || match.windowID == captureWindowID,
              let current = currentWindow(), CFEqual(current, candidate), bounds(candidate) == frame
        else { return nil }
        let listed: [AXUIElement] = application.flatMap { attribute($0, kAXWindowsAttribute) } ?? []
        guard listed.count <= 64, listed.filter({ node in
            owned(node) && attribute(node, kAXMinimizedAttribute) != true &&
                (bounds(node).map { matchingBounds($0, match.frame) } ?? false)
        }).count == 1 else { throw Refused.targetAmbiguous }
        return (candidate, match, frame)
    }

    private struct AXContext {
        let parent: AXUIElement?
        let role: String
        let subrole: String?
        let title: String?
        let description: String?
        let enabled: Bool?
        let selected: Bool?
        let editableValue: SHA256.Digest?
        let selection: NSRange?
    }

    private func axContext(_ element: AXUIElement) -> AXContext? {
        let attributes = [kAXParentAttribute, kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute,
                          kAXDescriptionAttribute, kAXEnabledAttribute, kAXSelectedAttribute]
        var result: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &result) == .success,
              let values = result as? [Any], values.count == attributes.count,
              let role = values[1] as? String else { return nil }
        let subrole = values[2] as? String
        guard backgroundSafeRole(role, subrole: subrole) else { return nil }
        let parent: AXUIElement? = attribute(element, kAXParentAttribute)
        var editableValue: SHA256.Digest?
        var selection: NSRange?
        if !IsSecureEventInputEnabled(), role == kAXTextFieldRole || role == kAXTextAreaRole {
            if let value: String = attribute(element, kAXValueAttribute), value.utf8.count <= 16_384 {
                editableValue = SHA256.hash(data: Data(value.utf8))
            }
            var range = CFRange(location: 0, length: 0)
            if let selected: AXValue = attribute(element, kAXSelectedTextRangeAttribute),
               AXValueGetValue(selected, .cfRange, &range), range.location >= 0, range.length >= 0 {
                selection = NSRange(location: range.location, length: range.length)
            }
        }
        return AXContext(parent: parent, role: role, subrole: subrole, title: values[3] as? String,
                         description: values[4] as? String, enabled: values[5] as? Bool, selected: values[6] as? Bool,
                         editableValue: editableValue, selection: selection)
    }

    @discardableResult
    private func checkContext(_ element: AXUIElement, in inventory: [(AXUIElement, AXContext)]) throws -> AXContext {
        guard let expected = inventory.first(where: { CFEqual($0.0, element) })?.1
        else { throw PointerProofFailure.contextMissing }
        guard let current = axContext(element),
              sameElement(expected.parent, current.parent), expected.role == current.role,
              expected.subrole == current.subrole, expected.title == current.title,
              expected.description == current.description, expected.enabled == current.enabled,
              expected.selected == current.selected, expected.editableValue == current.editableValue,
              expected.selection == current.selection else { throw PointerProofFailure.contextChanged }
        return expected
    }

    private func snapshotHits(window: AXUIElement, sheet: AXUIElement?, frame: CGRect, foreground: Bool,
                              points: [CGPoint]) -> (hits: [(element: AXUIElement, bounds: CGRect?)], incomplete: Bool, context: [(AXUIElement, AXContext)]) {
        var pending = [sheet ?? window]
        if let focused = focusedControl(), belongsToInputSurface(focused, window) { pending.append(focused) }
        let deadline = ContinuousClock.now + .milliseconds(650)
        var result: [(element: AXUIElement, bounds: CGRect?)] = []
        // Sample only during inspection. A refused action supplies locations, never AX identities.
        for point in points.prefix(2) where frame.contains(point) && ContinuousClock.now < deadline {
            guard let hit = try? clickHit(point, window: window, foreground: foreground),
                  (try? assertUnprotectedHit(hit, in: window)) != nil else { continue }
            result.append((hit, bounds(hit)))
            if foreground, bundleID.caseInsensitiveCompare("com.google.chrome") == .orderedSame {
                if let editable = editableAncestor(of: hit, within: window) {
                    result.append((editable, bounds(editable)))
                }
                if let area = try? webArea(of: hit, at: point, window: window) {
                    result.append(area)
                }
            }
            if let control = pressableAncestor(of: hit, within: window, point: point) {
                result.append((control, bounds(control)))
            }
        }

        var index = 0
        var cappedChildren = false
        while index < pending.count && index < 512 && ContinuousClock.now < deadline {
            let element = pending[index]
            index += 1
            guard owned(element) else { continue }
            let rect = bounds(element)
            result.append((element, rect.flatMap { $0.intersects(frame) ? $0 : nil }))
            let capacity = 512 - pending.count
            if capacity > 0 {
                let next = children(element)
                cappedChildren = cappedChildren || next.count >= 100 || next.count > capacity
                pending.append(contentsOf: next.prefix(capacity))
            } else {
                cappedChildren = true
            }
        }
        var context: [(AXUIElement, AXContext)] = []
        if foreground {
            let contextDeadline = ContinuousClock.now + .milliseconds(400)
            for (element, geometry) in result.prefix(256) where geometry != nil && ContinuousClock.now < contextDeadline {
                if let recorded = axContext(element) { context.append((element, recorded)) }
            }
        }
        return (result, cappedChildren || index < pending.count, context)
    }

    private struct SelectionContainer {
        let element: AXUIElement
        let selected: [String: [AXUIElement]]
    }

    private struct SelectionSnapshot {
        var containers: [SelectionContainer] = []
        var complete = true
    }

    private func selectedElements(_ element: AXUIElement, attribute: String) throws -> [AXUIElement] {
        var count = 0
        let name = attribute as CFString
        let status = AXUIElementGetAttributeValueCount(element, name, &count)
        if status == .noValue { return [] }
        guard status == .success, (0...64).contains(count) else { throw Refused.clickTargetChanged }
        if count == 0 { return [] }
        var values: CFArray?
        guard AXUIElementCopyAttributeValues(element, name, 0, 65, &values) == .success,
              let elements = values as? [AXUIElement], elements.count == count,
              elements.allSatisfy(owned) else { throw Refused.clickTargetChanged }
        return elements
    }

    private func selectionAttributes(_ element: AXUIElement, deadline: ContinuousClock.Instant) throws -> [String: [AXUIElement]] {
        let attributes = [kAXSelectedChildrenAttribute, kAXSelectedRowsAttribute, kAXSelectedColumnsAttribute,
                          kAXSelectedCellsAttribute]
        var names: CFArray?
        guard ContinuousClock.now < deadline, AXUIElementCopyAttributeNames(element, &names) == .success,
              let supported = names as? [String] else { throw Refused.clickTargetChanged }
        var selected: [String: [AXUIElement]] = [:]
        for name in attributes where supported.contains(name) {
            guard ContinuousClock.now < deadline else { throw Refused.clickTargetChanged }
            selected[name] = try selectedElements(element, attribute: name)
        }
        return selected
    }

    private func selectionFlag(_ element: AXUIElement) throws -> Bool? {
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, kAXSelectedAttribute as CFString, &value)
        if status == .attributeUnsupported || status == .noValue { return nil }
        guard status == .success, let selected = value as? Bool else { throw Refused.clickTargetChanged }
        return selected
    }

    private static let selectionRoles = ["AXList", "AXListBox", "AXTabGroup", "AXTable", "AXOutline", "AXBrowser",
                                         "AXGrid", "AXTree", "AXRadioGroup", "AXCollection"]

    private func snapshotSelections(window: AXUIElement, inventory: [(AXUIElement, AXContext)]) -> SelectionSnapshot {
        let deadline = ContinuousClock.now + .milliseconds(300)
        var snapshot = SelectionSnapshot()
        var checked: [AXUIElement] = []
        for (element, state) in inventory where Self.selectionRoles.contains(state.role) {
            guard belongsToInputSurface(element, window),
                  !checked.contains(where: { CFEqual($0, element) }) else { continue }
            guard ContinuousClock.now < deadline, checked.count < 32 else {
                snapshot.complete = false
                break
            }
            checked.append(element)
            if let selected = try? selectionAttributes(element, deadline: deadline) {
                snapshot.containers.append(SelectionContainer(element: element, selected: selected))
            } else {
                snapshot.complete = false
            }
        }
        return snapshot
    }

    private func requireGestureSelection(_ container: SelectionContainer, context: [(AXUIElement, AXContext)],
                                         window: AXUIElement) throws {
        guard belongsToInputSurface(container.element, window) else { throw Refused.clickTargetChanged }
        try checkContext(container.element, in: context)
        try requireSameSelectionAttributes(container.selected,
                                           selectionAttributes(container.element, deadline: ContinuousClock.now + .milliseconds(75)),
                                           same: CFEqual)
    }

    private func checkSelections(_ snapshot: SelectionSnapshot?,
                                 in inventory: [(AXUIElement, AXContext)], window: AXUIElement) throws {
        guard let snapshot, snapshot.complete else { throw PointerProofFailure.selectionSnapshotUnavailable }
        do {
            let deadline = ContinuousClock.now + .milliseconds(300)
            for container in snapshot.containers {
                guard ContinuousClock.now < deadline, belongsToInputSurface(container.element, window)
                else { throw Refused.clickTargetChanged }
                try checkContext(container.element, in: inventory)
                try requireSameSelectionAttributes(container.selected, selectionAttributes(container.element, deadline: deadline),
                                                   same: CFEqual)
            }
            for (element, state) in inventory {
                guard ContinuousClock.now < deadline, belongsToInputSurface(element, window)
                else { throw Refused.clickTargetChanged }
                try requireSameSelectionFlag(state.selected, selectionFlag(element))
            }
        } catch {
            throw PointerProofFailure.selectionRecheckFailed
        }
    }

    private func frame(passive: Bool) async throws -> Data {
        if !passive {
            observedBounds = nil
            observedContent = nil
            observedHits = []
            observedContext = []
            observedSelections = nil
        }
        let started = ProcessInfo.processInfo.systemUptime
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let wasForeground = frontPID == target?.processIdentifier
        // An unavailable tracked window may be between native transition phases.
        guard currentWindow() != nil else { throw Refused.targetNotCapturable }
        guard let (window, match, before) = try await selectedWindow() else { throw Refused.targetNotCapturable }
        let sheet = try activeSheet(in: window)
        if !sameElement(sheet, observedSheet) {
            observedSheet = sheet
            invalidateWindowObservation()
        }
        let click = passive ? nil : pendingEditableClick
        if !passive { pendingEditableClick = nil }
        let focusAtCaptureStart = click == nil ? nil : focusedControl()
        let beforeBinding = click.map { verifyEditable(after: $0, window: window, frame: before) }
        let focusedBeforeCapture = beforeBinding.flatMap { try? $0.get() }
        let snapshot = passive ? nil : snapshotHits(window: window, sheet: sheet, frame: before,
                                                    foreground: wasForeground, points: nextObservationPoints)
        let selections = snapshot.flatMap { observation in
            wasForeground ? snapshotSelections(window: window, inventory: observation.context) : nil
        }
        if !passive { nextObservationPoints = [] }
        let png = try await capture(match, window: window, bounds: before, sheet: sheet)
        if !passive {
            guard let frontPID, frontPID == NSWorkspace.shared.frontmostApplication?.processIdentifier
            else { throw Refused.focusChanged }
            observedFocus = focusedControl()
            if var click {
                let afterBinding = verifyEditable(after: click, window: window, frame: before)
                let verified = try? afterBinding.get()
                bindingDiagnostic?.beforeCapture = bindingStage(beforeBinding)
                bindingDiagnostic?.afterCapture = bindingStage(afterBinding)
                if let verified, sameElement(verified, focusedBeforeCapture), sameElement(verified, observedFocus) {
                    intendedEditable = verified
                    intendedEditableArea = click.originatingArea
                    intendedEditablePoint = click.location
                } else if click.inspectionsRemaining > 1, click.frame == before, hasFocus(window),
                          sameElement(click.priorFocus, focusAtCaptureStart),
                          ProcessInfo.processInfo.systemUptime - click.started <= 15, !userInputSince(click.started),
                          verified != nil || (sameElement(click.priorFocus, observedFocus) &&
                              (try? recheckHit(click.hit, at: click.location, window: window, foreground: true)) != nil) {
                    // A capture requested immediately after the click can precede the browser focus update.
                    click.inspectionsRemaining -= 1
                    pendingEditableClick = click
                }
            }
            observedForeground = wasForeground
            observedFrontPID = frontPID
            observedBounds = before
            observedContent = png
            observedHits = snapshot?.hits ?? []
            observedContext = snapshot?.context ?? []
            observedSelections = selections
            observedInventoryIncomplete = snapshot?.incomplete ?? false
            observationStarted = started
        }
        return png
    }

    private func capture(_ match: SCWindow, window: AXUIElement, bounds expectedBounds: CGRect,
                         sheet: AXUIElement?) async throws -> Data {
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.showsCursor = false
        config.preservesAspectRatio = false
        let image = try await SCScreenshotManager.captureImage(
            contentFilter: SCContentFilter(desktopIndependentWindow: match), configuration: config)
        try assertTarget()
        guard let current = currentWindow(), CFEqual(current, window), bounds(window) == expectedBounds
        else { throw Refused.geometryChanged }
        guard try sameElement(activeSheet(in: window), sheet) else { throw Refused.sheetChanged }
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 4 * 1024 * 1024 else { throw Refused.imageFailed }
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

    private func assertUnprotectedHit(_ hit: AXUIElement, in window: AXUIElement) throws {
        var node = hit
        for _ in 0..<24 {
            guard owned(node) else { throw Refused.clickTargetMismatch }
            guard (attribute(node, kAXSubroleAttribute) as String?) != kAXSecureTextFieldSubrole
            else { throw Refused.secureInput }
            if CFEqual(node, window) { return }
            guard let parent: AXUIElement = attribute(node, kAXParentAttribute), !CFEqual(node, parent)
            else { break }
            node = parent
        }
        throw Refused.clickTargetMismatch
    }

    private typealias PointerHit = (element: AXUIElement, bounds: CGRect)

    private struct EditableClick {
        let location: CGPoint
        let hit: PointerHit
        let frame: CGRect
        let priorFocus: AXUIElement?
        let expected: AXUIElement?
        let originatingArea: PointerHit?
        let started: TimeInterval
        let diagnosticEditables: [PointerHit]?
        var inspectionsRemaining = 2
    }

    private func diagnosticSurfaces(window: AXUIElement, hit: AXUIElement,
                                    observed: [(element: AXUIElement, bounds: CGRect?)])
        -> (web: CGRect?, editable: CGRect?) {
        func recordedBounds(_ element: AXUIElement) -> CGRect? {
            guard let current = bounds(element),
                  observed.contains(where: { CFEqual($0.element, element) && $0.bounds == current })
            else { return nil }
            return current
        }

        var editable: CGRect?
        if let focused = observedFocus, sameElement(focusedControl(), focused),
           belongsToInputSurface(focused, window), isEditable(focused) {
            editable = recordedBounds(focused)
        }
        var node = hit
        let deadline = ContinuousClock.now + .milliseconds(150)
        for _ in 0..<24 {
            guard ContinuousClock.now < deadline, owned(node), !CFEqual(node, window) else { break }
            if (attribute(node, kAXRoleAttribute) as String?) == "AXWebArea" {
                return (recordedBounds(node), editable)
            }
            guard let parent: AXUIElement = attribute(node, kAXParentAttribute), !CFEqual(parent, node) else { break }
            node = parent
        }
        return (nil, editable)
    }

    private func recheckHit(_ expected: PointerHit, at location: CGPoint,
                            window: AXUIElement, foreground: Bool, afterCapture: Bool = false) throws {
        let identityError: Refused = afterCapture ? .recaptureHitChanged : .dispatchHitChanged
        let geometryError: Refused = afterCapture ? .recaptureHitBoundsChanged : .dispatchHitBoundsChanged
        let current: AXUIElement
        do { current = try clickHit(location, window: window, foreground: foreground) }
        catch Refused.clickHitUnavailable { throw identityError }
        catch Refused.clickTargetMismatch { throw identityError }
        guard CFEqual(expected.element, current) else { throw identityError }
        guard bounds(current) == expected.bounds else { throw geometryError }
        try assertUnprotectedHit(current, in: window)
    }

    private func checkDragCorridor(from start: CGPoint, to end: CGPoint, window: AXUIElement,
                                   checkSelection: (AXUIElement) throws -> Void) throws {
        guard let windowID = captureWindowID,
              let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], windowID) as? [[String: Any]],
              above.count <= 512 else { throw Refused.clickHitUnavailable }
        for item in above {
            guard let geometry = item[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: geometry as CFDictionary), !rect.isInfinite, !rect.isNull
            else { throw Refused.clickHitUnavailable }
            guard !corridorIntersects(rect, from: start, to: end) else { throw Refused.clickTargetMismatch }
        }

        let root = observedSheet ?? window
        try inspectDragSurface(root, from: start, to: end, same: CFEqual, bounds: bounds, children: { element, remaining in
            guard owned(element) else { throw Refused.clickTargetMismatch }
            var count = 0
            let status = AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count)
            if status == .attributeUnsupported || status == .noValue { return [] }
            guard status == .success, count >= 0, count <= remaining else { throw Refused.clickHitUnavailable }
            if count == 0 { return [] }
            var values: CFArray?
            guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, count, &values) == .success,
                  let descendants = values as? [AXUIElement], descendants.count == count else { throw Refused.clickHitUnavailable }
            return descendants
        }, inspect: { element in
            guard owned(element), let role: String = attribute(element, kAXRoleAttribute) else { throw Refused.clickHitUnavailable }
            var subrole: CFTypeRef?
            let subroleStatus = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole)
            guard subroleStatus == .success || subroleStatus == .attributeUnsupported || subroleStatus == .noValue
            else { throw Refused.clickHitUnavailable }
            guard (subrole as? String) != kAXSecureTextFieldSubrole else { throw Refused.secureInput }
            if !CFEqual(element, root), ["AXPopover", "AXMenu", "AXSheet", "AXDialog", "AXWindow"].contains(role) {
                throw Refused.clickTargetMismatch
            }
            if Self.selectionRoles.contains(role) { try checkSelection(element) }
        })
    }

    private func drag(_ input: Input, window: AXUIElement, frame: CGRect,
                      sourceHit: PointerHit, destinationHit: PointerHit, assertInputTarget: () throws -> Void) throws {
        guard foregroundLease != nil, hasFocus(window) else { throw Refused.foregroundRequired }
        guard CGPreflightPostEventAccess() else { throw Refused.accessibility }
        let source = try point(frame, x: input.x, y: input.y, width: width, height: height)
        let destination = try point(frame, x: input.toX, y: input.toY, width: width, height: height)
        guard source != destination else { throw Refused.invalidInput }
        let events = try [
            (CGEventType.leftMouseDown, source), (.leftMouseDragged, destination), (.leftMouseUp, destination),
        ].map { kind, whereTo in
            guard let event = CGEvent(mouseEventSource: nil, mouseType: kind,
                                      mouseCursorPosition: whereTo, mouseButton: .left)
            else { throw Refused.unsupportedAction }
            return event
        }
        try assertInputTarget()
        guard bounds(window) == frame else { throw Refused.geometryChanged }
        try recheckHit(sourceHit, at: source, window: window, foreground: true)
        try recheckHit(destinationHit, at: destination, window: window, foreground: true)
        try assertInputTarget()
        // Dispatch as one bounded gesture so a partial acknowledgement cannot leave the button down.
        for event in events { event.post(tap: .cgSessionEventTap) }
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

    private func webArea(of element: AXUIElement, at location: CGPoint, window: AXUIElement) throws -> PointerHit {
        guard let elementBounds = bounds(element) else { throw BindingStage.areaGeometry }
        var node = element
        var area: PointerHit?
        for _ in 0..<24 {
            guard owned(node) else { throw BindingStage.areaLineage }
            if CFEqual(node, window) {
                guard let area else { throw BindingStage.areaMissing }
                return area
            }
            guard let role: String = attribute(node, kAXRoleAttribute) else { throw BindingStage.areaLineage }
            if role == "AXWebArea" {
                guard area == nil else { throw BindingStage.areaAmbiguous }
                guard let rect = bounds(node), rect.contains(location), rect.contains(elementBounds)
                else { throw BindingStage.areaGeometry }
                area = (node, rect)
            }
            guard let parent: AXUIElement = attribute(node, kAXParentAttribute), !CFEqual(parent, node)
            else { throw BindingStage.areaLineage }
            node = parent
        }
        throw BindingStage.areaLineage
    }

    private func bindingStage(_ result: Result<AXUIElement, BindingStage>?) -> BindingStage? {
        switch result {
        case .success: return .verified
        case .failure(let stage): return stage
        case nil: return nil
        }
    }

    private func verifyEditable(after click: EditableClick, window: AXUIElement,
                                frame: CGRect) -> Result<AXUIElement, BindingStage> {
        guard click.frame == frame else { return .failure(.windowGeometry) }
        guard ProcessInfo.processInfo.systemUptime - click.started <= 15 else { return .failure(.expired) }
        guard !userInputSince(click.started) else { return .failure(.localInput) }
        guard hasFocus(window) else { return .failure(.windowFocus) }
        guard !IsSecureEventInputEnabled() else { return .failure(.secureInput) }
        guard let focused = focusedControl() else { return .failure(.focusMissing) }
        guard belongsToInputSurface(focused, window) else { return .failure(.focusOutsideSurface) }
        guard isEditable(focused) else { return .failure(.focusNotEditable) }
        guard let focusBounds = bounds(focused), focusBounds.contains(click.location)
        else { return .failure(.focusOutsidePoint) }
        guard let hit = try? clickHit(click.location, window: window, foreground: true) else { return .failure(.hitUnavailable) }
        guard (try? assertUnprotectedHit(hit, in: window)) != nil else { return .failure(.hitProtected) }
        if let observed = click.diagnosticEditables {
            guard CFEqual(hit, click.hit.element), bounds(hit) == click.hit.bounds else { return .failure(.hitChanged) }
            guard let prior = click.priorFocus else { return .failure(.priorFocusMissing) }
            guard !CFEqual(prior, focused) else { return .failure(.focusUnchanged) }
            guard (try? assertUnprotectedHit(focused, in: window)) != nil else { return .failure(.hitProtected) }
            if let pointEditable = editableAncestor(of: hit, within: window), !CFEqual(pointEditable, focused) {
                return .failure(.wrongEditable)
            }
            return .failure(pointEditableStage(focused: focused, bounds: focusBounds, observed: observed, same: CFEqual))
        }
        guard let editable = editableAncestor(of: hit, within: window) else { return .failure(.hitNotEditable) }
        guard CFEqual(focused, editable) else { return .failure(.wrongEditable) }
        if let expected = click.expected {
            return CFEqual(expected, focused) ? .success(focused) : .failure(.wrongEditable)
        }
        guard CFEqual(hit, click.hit.element), bounds(hit) == click.hit.bounds else { return .failure(.hitChanged) }
        guard let prior = click.priorFocus else { return .failure(.priorFocusMissing) }
        guard !CFEqual(prior, focused) else { return .failure(.focusUnchanged) }
        do {
            let hitArea = try webArea(of: hit, at: click.location, window: window)
            let editableArea = try webArea(of: editable, at: click.location, window: window)
            guard provesClickedEditable(expected: nil, priorFocus: prior, focused: focused, pointEditable: editable,
                                         stableHit: true, expectedArea: click.originatingArea, hitArea: hitArea,
                                         editableArea: editableArea, same: CFEqual) else { return .failure(.areaChanged) }
        } catch let stage as BindingStage {
            return .failure(stage)
        } catch {
            return .failure(.areaLineage)
        }
        return .success(focused)
    }

    private func boundFocus(in window: AXUIElement) throws -> AXUIElement {
        guard let intendedEditable else { throw Refused.editableTargetRequired }
        guard let focused = focusedControl(), let observedFocus else { throw Refused.focusUnavailable }
        guard CFEqual(focused, observedFocus), CFEqual(focused, intendedEditable),
              belongsToInputSurface(focused, window), isEditable(focused) else { throw Refused.focusChanged }
        let isForeground = NSWorkspace.shared.frontmostApplication?.processIdentifier == target?.processIdentifier
        if intendedEditableArea != nil && !isForeground { throw Refused.focusChanged }
        if let location = intendedEditablePoint, isForeground {
            let hit = try clickHit(location, window: window, foreground: true)
            try assertUnprotectedHit(hit, in: window)
            guard bounds(focused)?.contains(location) == true,
                  let editable = editableAncestor(of: hit, within: window), CFEqual(editable, focused)
            else { throw Refused.clickTargetChanged }
            if let area = intendedEditableArea {
                guard matchesOriginatingArea(area, hit: try? webArea(of: hit, at: location, window: window),
                                             editable: try? webArea(of: focused, at: location, window: window), same: CFEqual)
                else { throw Refused.clickTargetChanged }
            }
        }
        return focused
    }

    private func postForegroundText(_ text: String, window: AXUIElement, bounds: CGRect,
                                    verifyFirst: () throws -> Void = {}, assertInputTarget: () throws -> Void) throws {
        guard let inputSource = currentInputSource(), let eventSource = CGEventSource(stateID: .privateState)
        else { throw Refused.unsupportedAction }
        let keyboardType = UInt32(LMGetKbdType())
        eventSource.keyboardType = keyboardType
        let events = try textEvents(text, keys: layoutTextKeys(inputSource, keyboardType: keyboardType), source: eventSource)
        try verifyFirst()
        try postForeground(events, window: window, bounds: bounds, reportsTextProgress: true) {
            try assertInputTarget()
            guard let current = currentInputSource(), CFEqual(inputSource, current),
                  UInt32(LMGetKbdType()) == keyboardType else { throw Refused.focusChanged }
        }
    }

    private func postForeground(_ events: [CGEvent], window: AXUIElement, bounds observed: CGRect,
                                point: CGPoint? = nil, expectedHit: PointerHit? = nil,
                                expectedFocus: AXUIElement? = nil, reportsTextProgress: Bool = false,
                                assertInputTarget: () throws -> Void) throws {
        guard let pid = target?.processIdentifier else { throw Refused.targetUnavailable }
        guard foregroundLease != nil, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        else { throw Refused.foregroundRequired }
        guard CGPreflightPostEventAccess() else { throw Refused.accessibility }
        for index in stride(from: 0, to: events.count, by: 2) {
            do {
                if let point {
                    guard let expectedHit else { throw Refused.clickTargetChanged }
                    try recheckHit(expectedHit, at: point, window: window, foreground: true)
                } else if let expectedFocus {
                    guard let focused = focusedControl(), CFEqual(expectedFocus, focused),
                          belongsToInputSurface(focused, window),
                          backgroundSafeRole(attribute(focused, kAXRoleAttribute), subrole: attribute(focused, kAXSubroleAttribute))
                    else { throw Refused.focusChanged }
                } else {
                    _ = try boundFocus(in: window)
                }
                try assertInputTarget()
                guard bounds(window) == observed else { throw Refused.geometryChanged }
                guard hasFocus(window) else { throw Refused.focusChanged }
            } catch {
                if index > 0 {
                    if reportsTextProgress { inputDiagnostic = .textPairsInterrupted }
                    throw Refused.actionUncertain
                }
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
        let content = observedContent
        let hits = observedHits
        let context = observedContext
        let selections = observedSelections
        pendingEditableClick = nil
        observedBounds = nil
        observedContent = nil
        observedHits = []
        observedContext = []
        observedSelections = nil
        let assertInputTarget = {
            try self.assertTarget()
            guard let current = self.currentWindow(), CFEqual(current, window) else { throw Refused.focusChanged }
            guard try self.sameElement(self.activeSheet(in: window), self.observedSheet) else { throw Refused.sheetChanged }
            guard !IsSecureEventInputEnabled() else { throw Refused.secureInput }
            guard let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier,
                  frontPID == self.observedFrontPID else { throw Refused.frontmostChanged }
            if self.observedForeground {
                guard self.hasFocus(window), self.sameElement(self.focusedControl(), self.observedFocus)
                else { throw Refused.focusChanged }
                guard self.foregroundLease != nil else { throw Refused.foregroundRequired }
                try self.assertLocalIdle(frameAge: ProcessInfo.processInfo.systemUptime - self.observationStarted)
            } else {
                guard self.sameElement(self.focusedControl(), self.observedFocus) else { throw Refused.focusChanged }
            }
        }
        try assertInputTarget()
        let foreground = observedForeground
        if !foreground && (input.kind == "drag" || input.kind == "scroll") { throw Refused.foregroundRequired }
        let needsPointerProof = ["click", "drag", "scroll"].contains(input.kind) || (input.kind == "move" && foreground)
        var pointerHits: [PointerHit] = []
        var gesturePoints: [CGPoint] = []
        let scopedGesture = foreground && (input.kind == "drag" || input.kind == "scroll")
        let checkGestureContext = {
            for hit in pointerHits { try self.checkContext(hit.element, in: context) }
            guard input.kind == "drag" else { return }
            let start = gesturePoints[0]
            let end = gesturePoints[1]
            var checked: [AXUIElement] = []
            let checkSelection = { (element: AXUIElement) in
                guard !checked.contains(where: { CFEqual($0, element) }) else { return }
                guard let container = selections?.containers.first(where: { CFEqual($0.element, element) })
                else { throw PointerProofFailure.selectionSnapshotUnavailable }
                checked.append(element)
                do {
                    try self.requireGestureSelection(container, context: context, window: window)
                } catch {
                    throw PointerProofFailure.selectionRecheckFailed
                }
            }
            for (element, state) in context where Self.selectionRoles.contains(state.role) {
                guard let geometry = hits.first(where: { CFEqual($0.element, element) })?.bounds,
                      corridorIntersects(geometry, from: start, to: end) else { continue }
                try checkSelection(element)
            }
            try self.checkDragCorridor(from: start, to: end, window: window, checkSelection: checkSelection)
        }
        if needsPointerProof {
            guard ProcessInfo.processInfo.systemUptime - observationStarted <= 15,
                  let content, let source = CGImageSourceCreateWithData(content as CFData, nil),
                  let original = CGImageSourceCreateImageAtIndex(source, 0, nil),
                  let (candidate, match, frame) = try await selectedWindow(),
                  CFEqual(candidate, window), frame == observed else { throw Refused.staleFrame }
            try assertInputTarget()
            var locations = [try point(observed, x: input.x, y: input.y, width: width, height: height)]
            if input.kind == "drag" {
                locations.append(try point(observed, x: input.toX, y: input.toY, width: width, height: height))
            }
            if scopedGesture { gesturePoints = locations }
            pointerHits = try locations.map { location in
                let hit = try clickHit(location, window: window, foreground: foreground)
                try assertUnprotectedHit(hit, in: window)
                guard let rect = bounds(hit) else { throw Refused.clickHitUnavailable }
                return (hit, rect)
            }
            if scopedGesture {
                for (location, hit) in zip(locations, pointerHits) {
                    guard hit.bounds.contains(location) else { throw Refused.clickTargetMismatch }
                }
            }
            let missing: Refused = observedInventoryIncomplete ? .hitInventoryIncomplete : .hitNotObserved
            do {
                try requireObservedHits(pointerHits, in: hits, same: CFEqual, missing: missing)
            } catch let refusal as Refused {
                if (foreground && refusal == missing) || (scopedGesture && refusal == .hitObservedWithoutBounds) ||
                    shouldSampleMissingHit(bundleID: bundleID, inputKind: input.kind, refusal: refusal, missing: missing) {
                    nextObservationPoints = locations
                }
                throw refusal
            }
            let png = try await capture(match, window: window, bounds: observed, sheet: observedSheet)
            guard let source = CGImageSourceCreateWithData(png as CFData, nil),
                  let current = CGImageSourceCreateImageAtIndex(source, 0, nil),
                  ProcessInfo.processInfo.systemUptime - observationStarted <= 15 else { throw Refused.staleFrame }
            try assertInputTarget()
            for (index, hit) in pointerHits.enumerated() {
                try recheckHit(hit, at: locations[index], window: window, foreground: foreground, afterCapture: true)
            }
            let scaleX = CGFloat(width) / observed.width
            let scaleY = CGFloat(height) / observed.height
            func project(_ rect: CGRect) -> CGRect {
                CGRect(x: (rect.minX - observed.minX) * scaleX, y: (rect.minY - observed.minY) * scaleY,
                       width: rect.width * scaleX, height: rect.height * scaleY)
            }
            if foreground {
                do {
                    if scopedGesture {
                        try checkGestureContext()
                        let image = CGRect(x: 0, y: 0, width: width, height: height)
                        let pixels = gesturePoints.map {
                            CGPoint(x: ($0.x - observed.minX) * scaleX, y: ($0.y - observed.minY) * scaleY)
                        }
                        let regions = input.kind == "scroll"
                            ? [targetRasterRegion(project(pointerHits[0].bounds), at: pixels[0], image: image)]
                            : gestureRasterRegions(from: pixels[0], to: pixels[1], image: image)
                        for region in regions { try requireTargetRaster(original, current, region: region) }
                    } else {
                        for (index, hit) in pointerHits.enumerated() {
                            let state = try checkContext(hit.element, in: context)
                            // A focused editable with unchanged readable state has semantic evidence for caret repaint.
                            if input.kind == "click", sameElement(hit.element, observedFocus),
                               state.editableValue != nil, state.selection != nil { continue }
                            let position = locations[index]
                            let pixel = CGPoint(x: (position.x - observed.minX) * scaleX, y: (position.y - observed.minY) * scaleY)
                            let target = project(hit.bounds)
                            guard target.contains(pixel) else { throw Refused.clickTargetMismatch }
                            let region = targetRasterRegion(target, at: pixel,
                                                            image: CGRect(x: 0, y: 0, width: width, height: height))
                            try requireTargetRaster(original, current, region: region)
                        }
                        try checkSelections(selections, in: context, window: window)
                    }
                } catch let failure as PointerProofFailure {
                    inputDiagnostic = .afterCapture
                    pointerProofFailure = failure
                    // A partial semantic inventory may be supplemented by an explicit fresh inspection.
                    if pointerHits.contains(where: { hit in !context.contains { CFEqual($0.0, hit.element) } }) {
                        nextObservationPoints = locations
                    }
                    throw Refused.clickTargetChanged
                }
            } else {
                try requireObservedContent(original, current: current, targets: pointerHits.map { project($0.bounds) }) {
                    guard pointerHits.count == 1, let hit = pointerHits.first else { return (nil, nil) }
                    let regions = diagnosticSurfaces(window: window, hit: hit.element, observed: hits)
                    return (regions.web.map(project), regions.editable.map(project))
                }
            }
        }
        let assertPointerTarget = {
            try assertInputTarget()
            if foreground {
                do {
                    if scopedGesture {
                        try checkGestureContext()
                        for (location, hit) in zip(gesturePoints, pointerHits) {
                            try self.recheckHit(hit, at: location, window: window, foreground: foreground)
                        }
                    } else {
                        try self.checkSelections(selections, in: context, window: window)
                        for hit in pointerHits { try self.checkContext(hit.element, in: context) }
                    }
                } catch let failure as PointerProofFailure {
                    self.inputDiagnostic = .finalDispatch
                    self.pointerProofFailure = failure
                    throw Refused.clickTargetChanged
                }
                guard ProcessInfo.processInfo.systemUptime - self.observationStarted <= 15
                else { throw Refused.staleFrame }
                try assertInputTarget()
            }
        }
        do {
            switch input.kind {
            case "click":
                let location = try point(observed, x: input.x, y: input.y, width: width, height: height)
                guard let hit = pointerHits.first else { throw Refused.staleFrame }
                try recheckHit(hit, at: location, window: window, foreground: foreground)
                let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
                let backgroundFocus = foreground ? nil : focusedControl()
                let editableHit = editableAncestor(of: hit.element, within: window)
                if !foreground, let editableHit, let backgroundFocus, CFEqual(editableHit, backgroundFocus),
                   belongsToInputSurface(editableHit, window), writable(editableHit, kAXSelectedTextAttribute) {
                    try assertPointerTarget()
                    guard bounds(window) == observed else { throw Refused.geometryChanged }
                    try recheckHit(hit, at: location, window: window, foreground: foreground)
                    intendedEditable = editableHit
                    intendedEditablePoint = location
                    dispatch = "virtual"
                    break
                }
                if foreground {
                    bindingDiagnostic = nil
                    intendedEditable = nil
                    intendedEditablePoint = nil
                }
                if let control = pressableAncestor(of: hit.element, within: window, point: location),
                   belongsToInputSurface(control, window),
                   backgroundSafeRole(attribute(control, kAXRoleAttribute), subrole: attribute(control, kAXSubroleAttribute)),
                   foreground || (backgroundFocus != nil && [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole].contains(
                    attribute(control, kAXRoleAttribute) as String? ?? "")) {
                    try assertPointerTarget()
                    guard bounds(window) == observed else { throw Refused.geometryChanged }
                    try recheckHit(hit, at: location, window: window, foreground: foreground)
                    guard let currentControl = pressableAncestor(of: hit.element, within: window, point: location),
                          CFEqual(currentControl, control) else { throw Refused.pressControlChanged }
                    guard let controlBounds = bounds(control) else { throw Refused.clickHitUnavailable }
                    do {
                        try requireObservedHits([(control, controlBounds)], in: hits, same: CFEqual,
                                                missing: .pressControlNotObserved)
                    } catch let refusal as Refused {
                        if bundleID.caseInsensitiveCompare("com.google.chrome") == .orderedSame &&
                            (refusal == .pressControlNotObserved || refusal == .hitObservedWithoutBounds) {
                            nextObservationPoints = [location]
                        }
                        throw refusal
                    }
                    try assertPointerTarget()
                    do {
                        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == frontPID else { throw Refused.focusChanged }
                        try perform(control, action: kAXPressAction)
                        if !foreground {
                            do { try assertPointerTarget() } catch { throw Refused.actionUncertain }
                            guard bounds(window) == observed else { throw Refused.actionUncertain }
                            if let backgroundFocus, belongsToInputSurface(backgroundFocus, window),
                               isEditable(backgroundFocus), writable(backgroundFocus, kAXSelectedTextAttribute) {
                                intendedEditable = backgroundFocus
                                intendedEditablePoint = nil
                            }
                        }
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
                    let chrome = bundleID.caseInsensitiveCompare("com.google.chrome") == .orderedSame
                    let recorded = editableHit.flatMap { editable -> AXUIElement? in
                        guard let rect = bounds(editable),
                              hits.contains(where: { CFEqual($0.element, editable) && $0.bounds == rect }) else { return nil }
                        return editable
                    }
                    var area: PointerHit?
                    var originStage: BindingStage = .observedEditable
                    if chrome, recorded == nil {
                        do {
                            let origin = try webArea(of: hit.element, at: location, window: window)
                            guard hits.contains(where: { CFEqual($0.element, origin.element) && $0.bounds == origin.bounds })
                            else { throw BindingStage.areaNotObserved }
                            area = origin
                            originStage = .observedWebArea
                        } catch let stage as BindingStage {
                            originStage = stage
                        } catch {
                            originStage = .areaLineage
                        }
                    }
                    let diagnosticEditables: [PointerHit]? = originStage == .areaMissing ? hits.compactMap { item in
                        guard let rect = item.bounds, rect.contains(location),
                              let state = context.first(where: { CFEqual($0.0, item.element) })?.1,
                              [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(state.role),
                              state.enabled != false else { return nil }
                        return (item.element, rect)
                    } : nil
                    let priorFocus = focusedControl()
                    let started = ProcessInfo.processInfo.systemUptime
                    try postForeground(events, window: window, bounds: observed, point: location, expectedHit: hit) {
                        try assertPointerTarget()
                        if let area {
                            guard let current = try? webArea(of: hit.element, at: location, window: window),
                                  CFEqual(area.element, current.element), area.bounds == current.bounds
                            else { throw Refused.clickTargetChanged }
                        }
                    }
                    if chrome { bindingDiagnostic = BindingDiagnostic(origin: originStage) }
                    if chrome && (recorded != nil || area != nil || diagnosticEditables != nil) {
                        pendingEditableClick = EditableClick(location: location, hit: hit, frame: observed,
                                                             priorFocus: priorFocus, expected: recorded,
                                                             originatingArea: area, started: started,
                                                             diagnosticEditables: diagnosticEditables)
                    } else if !chrome, let editableHit {
                        intendedEditable = editableHit
                        intendedEditablePoint = location
                    }
                    dispatch = "foreground"
                } else if foreground, let editableHit {
                    intendedEditable = editableHit
                    intendedEditablePoint = location
                }
            case "move", "scroll":
                if input.kind == "move" && !observedForeground {
                    _ = try point(observed, x: input.x, y: input.y, width: width, height: height)
                    dispatch = "virtual"
                    break
                }
                guard foregroundLease != nil, hasFocus(window) else { throw Refused.foregroundRequired }
                guard CGPreflightPostEventAccess() else { throw Refused.accessibility }
                let location = try point(observed, x: input.x, y: input.y, width: width, height: height)
                guard let hit = pointerHits.first else { throw Refused.staleFrame }
                let event: CGEvent?
                if input.kind == "scroll" {
                    guard let x = input.deltaX, let y = input.deltaY, (-1200...1200).contains(x),
                          (-1200...1200).contains(y), x != 0 || y != 0 else { throw Refused.invalidInput }
                    event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                                    wheel1: -Int32(y), wheel2: -Int32(x), wheel3: 0)
                    event?.location = location
                } else {
                    event = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                                    mouseCursorPosition: location, mouseButton: .left)
                }
                guard let event else { throw Refused.unsupportedAction }
                try assertPointerTarget()
                guard bounds(window) == observed else { throw Refused.geometryChanged }
                try recheckHit(hit, at: location, window: window, foreground: true)
                try assertPointerTarget()
                event.post(tap: .cgSessionEventTap)
                dispatch = "foreground"
            case "drag":
                intendedEditable = nil
                intendedEditablePoint = nil
                guard pointerHits.count >= 2 else { throw Refused.staleFrame }
                try drag(input, window: window, frame: observed, sourceHit: pointerHits[0], destinationHit: pointerHits[1],
                         assertInputTarget: assertPointerTarget)
                dispatch = "foreground"
            case "type":
                let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
                let foreground = frontPID == target?.processIdentifier
                guard let text = input.text, !text.isEmpty, text.utf8.count <= 1024 else { throw Refused.invalidInput }
                if foreground, intendedEditable == nil, bindingDiagnostic == nil,
                   let focused = observedFocus, sameElement(focusedControl(), focused),
                   belongsToInputSurface(focused, window), isEditable(focused) {
                    intendedEditable = focused
                    intendedEditablePoint = nil
                }
                let editable = try boundFocus(in: window)
                guard !text.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
                    throw Refused.invalidInput
                }
                var selection = CFRange(location: 0, length: 0)
                guard let before: String = attribute(editable, kAXValueAttribute),
                      let selected: AXValue = attribute(editable, kAXSelectedTextRangeAttribute),
                      AXValueGetValue(selected, .cfRange, &selection),
                      let expected = replacingSelection(in: before, range: selection, with: text)
                else {
                    guard foreground else { throw Refused.editableStateUnavailable }
                    try postForegroundText(text, window: window, bounds: observed,
                                       assertInputTarget: assertInputTarget)
                    dispatch = "foreground"
                    textStatus = "sent"
                    break
                }
                guard expected != before else { throw Refused.invalidInput }
                let verifySelection = {
                    try assertInputTarget()
                    var actual = CFRange(location: 0, length: 0)
                    guard let value: String = attribute(editable, kAXValueAttribute), value == before,
                          let range: AXValue = attribute(editable, kAXSelectedTextRangeAttribute),
                          AXValueGetValue(range, .cfRange, &actual),
                          actual.location == selection.location, actual.length == selection.length
                    else { throw Refused.focusChanged }
                }
                if !foreground && writable(editable, kAXSelectedTextAttribute) {
                    try verifySelection()
                    guard bounds(window) == observed else { throw Refused.geometryChanged }
                    _ = try boundFocus(in: window)
                    try assertInputTarget()
                    guard AXUIElementSetAttributeValue(editable, kAXSelectedTextAttribute as CFString, text as CFString) == .success
                    else { throw Refused.actionUncertain }
                } else {
                    guard foreground else { throw Refused.foregroundRequired }
                    try postForegroundText(text, window: window, bounds: observed,
                                           verifyFirst: verifySelection, assertInputTarget: assertInputTarget)
                }
                // Read only the bound field. A successful dispatch alone is not proof of editing.
                let deadline = ContinuousClock.now + .milliseconds(400)
                while true {
                    guard !closing else { throw Refused.actionUncertain }
                    do { try assertTarget() } catch { throw Refused.actionUncertain }
                    if !foreground {
                        do { try assertInputTarget() } catch { throw Refused.actionUncertain }
                        guard bounds(window) == observed, sameElement(focusedControl(), editable)
                        else { throw Refused.actionUncertain }
                    }
                    let after: String? = attribute(editable, kAXValueAttribute)
                    if after == expected { break }
                    guard ContinuousClock.now < deadline else {
                        if foreground { inputDiagnostic = textReadbackExpiry(before: before, after: after) }
                        throw Refused.actionUncertain
                    }
                    try await Task.sleep(for: .milliseconds(50))
                }
                dispatch = foreground ? "foreground" : "accessibility"
                textStatus = "verified"
            case "key":
                guard observedForeground, foregroundLease != nil else { throw Refused.foregroundRequired }
                let events = try shortcutEvents(input.key)
                switch input.key {
                case "Meta+L", "Cmd+L", "Tab", "Shift+Tab":
                    if input.key == "Meta+L" || input.key == "Cmd+L" {
                        guard ["com.google.chrome", "com.apple.safari"].contains(bundleID.lowercased()),
                              observedSheet == nil else { throw Refused.unsupportedAction }
                    }
                    guard let focused = observedFocus else { throw Refused.focusUnavailable }
                    try postForeground(events, window: window, bounds: observed, expectedFocus: focused,
                                       assertInputTarget: assertInputTarget)
                    intendedEditable = nil
                    intendedEditablePoint = nil
                default:
                    try postForeground(events, window: window, bounds: observed, assertInputTarget: assertInputTarget)
                }
            case "menu":
                guard foregroundLease != nil, hasFocus(window) else { throw Refused.foregroundRequired }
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
        }
        revision += 1
        return dispatch
    }

    private func receive(_ request: Request) async {
        guard !closing else { return }
        if request.op == "close" { end(id: request.id); return }
        inputDiagnostic = nil
        pointerProofFailure = nil
        do {
            try assertTarget()
            switch request.op {
            case "frame", "preview":
                let png = try await frame(passive: request.op == "preview")
                output.send(Reply(id: request.id, ok: true, revision: revision, png: png))
            case "handoff":
                output.send(Reply(id: request.id, ok: true, ready: try localReady(request.target)))
            case "selectWindow", "enterForeground":
                try await reconfigure(request)
                output.send(Reply(id: request.id, ok: true, revision: revision,
                                  mode: foregroundLease == nil ? "background" : "foreground",
                                  windowId: windowChoice?.id, windowTitle: windowChoice?.title))
            case "input":
                guard let window else { throw Refused.targetUnavailable }
                let dispatch: String?
                textStatus = nil
                if request.input?.kind == "focus" {
                    try await focus(request, window: window)
                    dispatch = nil
                } else {
                    dispatch = try await apply(request, window: window)
                }
                let pointer = ["foreground", "accessibility", "virtual"].contains(dispatch ?? "") ? request.input : nil
                let x = pointer?.kind == "drag" ? pointer?.toX : pointer?.x
                let y = pointer?.kind == "drag" ? pointer?.toY : pointer?.y
                output.send(Reply(id: request.id, ok: true, dispatch: dispatch, revision: revision, x: x, y: y, textStatus: textStatus))
            default:
                throw Refused.invalidInput
            }
        } catch let difference as RasterDifference {
            output.send(Reply(id: request.id, ok: false, code: "contentChanged", raster: difference))
        } catch let error as Refused {
            output.send(Reply(id: request.id, ok: false, code: error.rawValue,
                              binding: error == .editableTargetRequired ? bindingDiagnostic : nil,
                              diagnostic: inputDiagnostic, pointerProof: pointerProofFailure))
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
    static func main() async throws {
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["--self-test"]:
            let frame = CGRect(x: -100, y: 80, width: 200, height: 100)
            let first = try point(frame, x: 0, y: 0, width: 100, height: 50)
            precondition(first == CGPoint(x: -99, y: 81))
            precondition(matchingBounds(frame, frame.offsetBy(dx: 1, dy: 1)))
            let fixtureLock = "self-test-" + UUID().uuidString
            let fixtureFile = try DesktopLease.path(for: fixtureLock)
            defer { try? FileManager.default.removeItem(atPath: fixtureFile) }
            do {
                let owner = try DesktopLease(fixtureLock)
                defer { withExtendedLifetime(owner) {} }
                do {
                    _ = try DesktopLease(fixtureLock)
                    preconditionFailure("an occupied native lease was acquired twice")
                } catch Refused.desktopBusy {}
            }
            _ = try DesktopLease(fixtureLock)
            guard let bitmap = CGContext(data: nil, width: 8, height: 8, bitsPerComponent: 8,
                                         bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                         bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { preconditionFailure("could not create the content-proof fixture") }
            bitmap.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
            bitmap.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
            let observed = bitmap.makeImage()!
            let image = NSBitmapImageRep(cgImage: observed)
            let png = image.representation(using: .png, properties: [:])!
            let tiff = image.representation(using: .tiff, properties: [:])!
            precondition(png != tiff)
            func decode(_ data: Data) -> CGImage {
                let source = CGImageSourceCreateWithData(data as CFData, nil)!
                return CGImageSourceCreateImageAtIndex(source, 0, nil)!
            }
            try requireObservedContent(decode(png), current: decode(tiff))
            // The button at the top-left is unchanged, but selection elsewhere has changed.
            bitmap.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
            bitmap.fill(CGRect(x: 7, y: 0, width: 1, height: 1))
            try requireTargetRaster(observed, bitmap.makeImage()!, region: CGRect(x: 0, y: 0, width: 2, height: 2))
            typealias SelectionState = (flag: Bool?, attributes: [String: [Int]])
            let absent: SelectionState = (nil, [:])
            func authorizeSelection(_ current: SelectionState, atDispatch: SelectionState) throws {
                func check(_ state: SelectionState) throws {
                    try requireSameSelectionFlag(absent.flag, state.flag)
                    try requireSameSelectionAttributes(absent.attributes, state.attributes, same: ==)
                }
                try check(current)
                try requireTargetRaster(observed, bitmap.makeImage()!, region: CGRect(x: 0, y: 0, width: 2, height: 2))
                try check(atDispatch)
            }
            try authorizeSelection(absent, atDispatch: absent)
            try authorizeSelection(absent, atDispatch: (nil, ["children": []]))
            try requireSameSelectionFlag(false, false)
            for changed: SelectionState in [(true, [:]), (false, [:]), (nil, ["children": [1]])] {
                for (current, final) in [(changed, absent), (absent, changed)] {
                    do {
                        try authorizeSelection(current, atDispatch: final)
                        preconditionFailure("new off-target selection state authorized input")
                    } catch Refused.clickTargetChanged {}
                }
            }
            do {
                try requireSameSelectionFlag(false, nil)
                preconditionFailure("loss of the observed selection flag authorized input")
            } catch Refused.clickTargetChanged {}
            try requireSameSelection([1, 2], [2, 1], same: ==)
            for changed in [[1], [1, 3]] {
                do {
                    try requireSameSelection([1, 2], changed, same: ==)
                    preconditionFailure("removed or replaced selection authorized input")
                } catch Refused.clickTargetChanged {}
            }
            do {
                try requireTargetRaster(observed, bitmap.makeImage()!, region: CGRect(x: 6, y: 6, width: 2, height: 2))
                preconditionFailure("a replacement at the target authorized input")
            } catch is RasterDifference {}
            do {
                try requireObservedContent(observed, current: bitmap.makeImage()!)
                preconditionFailure("changed context authorized a pointer action")
            } catch let difference as RasterDifference {
                precondition(difference.changed == 1 && difference.inTargets == 0 && difference.alphaOnly == 0 &&
                             difference.tiles == 1 && difference.peakDelta == 255 &&
                             difference.changedWidth == 1 && difference.changedHeight == 1 &&
                             difference.inWebContent == nil && difference.inFocusedEditable == nil)
            }
            let topRight = CGRect(x: 7, y: 7, width: 1, height: 1)
            do {
                try requireObservedContent(observed, current: bitmap.makeImage()!, targets: [topRight]) {
                    (CGRect(x: 0, y: 4, width: 8, height: 4), CGRect(x: 0, y: 0, width: 3, height: 3))
                }
                preconditionFailure("a changed target authorized pointer input")
            } catch let difference as RasterDifference {
                precondition(difference.inTargets == 1 && difference.inWebContent == 1 && difference.inFocusedEditable == 0)
            }
            let source = CGRect(x: 0, y: 0, width: 10, height: 10)
            let destination = CGRect(x: 50, y: 50, width: 10, height: 10)
            let hits = [(1, source), (2, destination)]
            let observedHits: [(element: Int, bounds: CGRect?)] = [(1, source), (2, destination)]
            try requireObservedHits(hits, in: observedHits, same: ==)
            do {
                try requireObservedHits([(3, source)], in: [(3, nil)], same: ==)
                preconditionFailure("a target with no observed bounds was accepted")
            } catch Refused.hitObservedWithoutBounds {}
            do {
                try requireObservedHits([(3, source)], in: observedHits, same: ==, missing: .hitInventoryIncomplete)
                preconditionFailure("a target missing from a partial inventory was accepted")
            } catch Refused.hitInventoryIncomplete {}
            func samples(_ app: String, _ input: String, _ refusal: Refused, missing: Refused = .hitNotObserved) -> Bool {
                shouldSampleMissingHit(bundleID: app, inputKind: input, refusal: refusal, missing: missing)
            }
            precondition(samples("com.apple.Safari", "click", .hitNotObserved))
            precondition(samples("com.apple.Safari", "click", .hitInventoryIncomplete, missing: .hitInventoryIncomplete))
            precondition(!samples("com.apple.Safari", "scroll", .hitNotObserved))
            precondition(!samples("com.apple.Safari", "click", .hitObservedWithoutBounds))
            precondition(!samples("com.apple.Safari", "click", .observedHitBoundsChanged))
            precondition(!samples("com.apple.Safari", "click", .secureInput))
            precondition(!samples("com.apple.TextEdit", "click", .hitNotObserved))
            precondition(samples("com.google.Chrome", "drag", .hitObservedWithoutBounds))
            let sampled = observedHits + [(3, source)]
            try requireObservedHits([(3, source)], in: sampled, same: ==)
            do {
                try requireObservedHits([(4, source)], in: sampled, same: ==)
                preconditionFailure("the sampled point authorized a replacement")
            } catch Refused.hitNotObserved {}
            for changed in [[(3, source), (2, destination)], [(1, source), (3, destination)],
                            [(1, source), (2, destination.offsetBy(dx: 1, dy: 0))]] {
                do {
                    try requireObservedHits(changed, in: observedHits, same: ==)
                    preconditionFailure("changed drag endpoint authorized a gesture")
                } catch Refused.hitNotObserved {
                    precondition(changed.contains { $0.0 == 3 })
                } catch Refused.observedHitBoundsChanged {
                    precondition(changed[1].1 != destination)
                }
            }
            let area = (element: 10, bounds: CGRect(x: 0, y: 0, width: 100, height: 100))
            precondition(pointEditableStage(focused: 10, bounds: area.bounds, observed: [area, area], same: ==) == .pointEditableObserved)
            precondition(pointEditableStage(focused: 11, bounds: area.bounds, observed: [area], same: ==) == .pointEditableUnobserved)
            precondition(pointEditableStage(focused: 10, bounds: area.bounds.offsetBy(dx: 1, dy: 0),
                                            observed: [area], same: ==) == .pointEditableUnobserved)
            precondition(pointEditableStage(focused: 10, bounds: area.bounds,
                                            observed: [area, (11, area.bounds)], same: ==) == .pointEditableAmbiguous)
            let replacedArea = (element: 11, bounds: area.bounds)
            let movedArea = (element: 10, bounds: area.bounds.offsetBy(dx: 1, dy: 0))
            precondition(matchesOriginatingArea(area, hit: area, editable: area, same: ==))
            precondition(!matchesOriginatingArea(area, hit: replacedArea, editable: replacedArea, same: ==))
            precondition(!matchesOriginatingArea(area, hit: area, editable: replacedArea, same: ==))
            precondition(!matchesOriginatingArea(area, hit: movedArea, editable: movedArea, same: ==))
            precondition(!matchesOriginatingArea(area, hit: nil, editable: area, same: ==))
            precondition(!matchesOriginatingArea(area, hit: area, editable: nil, same: ==))
            precondition(!matchesOriginatingArea(nil, hit: area, editable: area, same: ==))
            func provesFallback(prior: Int?, focus: Int = 2, hit: Int = 2, stable: Bool = true,
                                hitArea: (element: Int, bounds: CGRect)?,
                                editableArea: (element: Int, bounds: CGRect)?) -> Bool {
                provesClickedEditable(expected: nil, priorFocus: prior, focused: focus, pointEditable: hit,
                                      stableHit: stable, expectedArea: area, hitArea: hitArea, editableArea: editableArea, same: ==)
            }
            precondition(provesFallback(prior: 1, hitArea: area, editableArea: area))
            precondition(!provesFallback(prior: nil, hitArea: area, editableArea: area))
            precondition(!provesFallback(prior: 2, hitArea: area, editableArea: area))
            precondition(!provesFallback(prior: 1, focus: 3, hitArea: area, editableArea: area))
            precondition(!provesFallback(prior: 1, stable: false, hitArea: area, editableArea: area))
            precondition(!provesFallback(prior: 1, hitArea: replacedArea, editableArea: replacedArea))
            precondition(!provesFallback(prior: 1, hitArea: movedArea, editableArea: movedArea))
            precondition(provesClickedEditable(expected: 2, priorFocus: 2, focused: 2, pointEditable: 2,
                                               stableHit: false, expectedArea: nil, hitArea: nil, editableArea: nil, same: ==))
            let launch = Date(timeIntervalSinceReferenceDate: 42)
            let windowID = opaqueWindowID(pid: 10, launch: launch, window: 5)
            precondition(windowID.count == 64 && windowID == opaqueWindowID(pid: 10, launch: launch, window: 5))
            precondition(windowID != opaqueWindowID(pid: 10, launch: launch, window: 6))
            precondition(windowID != opaqueWindowID(pid: 11, launch: launch, window: 5))
            precondition(windowID != opaqueWindowID(pid: 10, launch: launch.addingTimeInterval(1), window: 5))
            precondition(!matchingBounds(frame, frame.offsetBy(dx: 3, dy: 0)))
            precondition(textReadbackExpiry(before: "seed", after: "seed") == .textReadbackUnchanged)
            precondition(textReadbackExpiry(before: "seed", after: "different") == .textReadbackOther)
            precondition(textReadbackExpiry(before: "seed", after: nil) == .textReadbackUnreadable)
            precondition(!backgroundSafeRole(kAXTextFieldRole, subrole: kAXSecureTextFieldSubrole))
            precondition(backgroundWindow(tracked: nil, listed: [1], same: ==) == 1)
            precondition(backgroundWindow(tracked: nil, listed: [1, 2], same: ==) == nil)
            precondition(backgroundWindow(tracked: 2, listed: [1, 2], same: ==) == 2)
            precondition(backgroundWindow(tracked: 2, listed: [1], same: ==) == nil)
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
            let enter = try shortcutEvents("Enter")
            precondition(enter.map(\.type) == [.keyDown, .keyUp] && enter[0].flags.isEmpty)
            let lineBreak = try shortcutEvents("Shift+Return")
            precondition(lineBreak.allSatisfy { $0.flags == .maskShift })
            let locationKey = try shortcutEvents("Cmd+L")
            precondition(locationKey.allSatisfy {
                $0.flags == .maskCommand && $0.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_ANSI_L)
            })
            let selectAll = try shortcutEvents("Meta+A")
            precondition(selectAll.allSatisfy {
                $0.flags == .maskCommand && $0.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_ANSI_A)
            })
            let tab = try shortcutEvents("Tab")
            precondition(tab.allSatisfy {
                $0.flags.isEmpty && $0.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_Tab)
            })
            for blocked in ["Cmd+Tab", "Cmd+Q", "Cmd+Space", "Alt+Tab"] {
                do {
                    _ = try shortcutEvents(blocked)
                    preconditionFailure("an unapproved foreground shortcut was accepted")
                } catch Refused.invalidInput {}
            }
            let synthetic = textKeyMap { code, modifier in
                guard code == 42 else { return [] }
                switch modifier {
                case UInt32(shiftKey >> 8): return Array("Z".utf16)
                case 0: return Array("z".utf16)
                default: return []
                }
            }
            let mapped = try textEvents("zZ", keys: synthetic)
            precondition(mapped.map { $0.getIntegerValueField(.keyboardEventKeycode) } == [42, 42, 42, 42])
            precondition(mapped.map(\.flags) == [[], [], .maskShift, .maskShift])
            // Same geometry and pixels offer no replacement identity, including a role change.
            do {
                try requireObservedHits([(2, frame)], in: [(1, frame)], same: ==, missing: .hitNotObserved)
                preconditionFailure("a replaced gesture surface was accepted")
            } catch Refused.hitNotObserved {}
            let narrow = CGRect(x: 34, y: 19, width: 1, height: 2)
            precondition(corridorIntersects(narrow, from: CGPoint(x: 20, y: 20), to: CGPoint(x: 100, y: 20)))
            precondition(![20, 40, 60, 80, 100].contains { narrow.contains(CGPoint(x: $0, y: 20)) })
            precondition(!corridorIntersects(narrow.offsetBy(dx: 0, dy: 4), from: CGPoint(x: 20, y: 20), to: CGPoint(x: 100, y: 20)))
            let fixtureBounds = [0: CGRect(x: 0, y: 0, width: 120, height: 120),
                                 1: CGRect(x: 20, y: 70, width: 50, height: 30), 2: narrow]
            let fixtureChildren = [0: [1, 1], 1: [0, 2], 2: []]
            try requireTargetRaster(observed, observed, region: CGRect(x: 0, y: 0, width: 8, height: 8))
            var inspected: [Int] = []
            var posted = false
            do {
                try inspectDragSurface(0, from: CGPoint(x: 20, y: 20), to: CGPoint(x: 100, y: 20),
                                       same: ==, bounds: { fixtureBounds[$0] },
                                       children: { node, _ in fixtureChildren[node] ?? [] },
                                       inspect: { node in
                    inspected.append(node)
                    if node == 2 { throw Refused.secureInput }
                })
                posted = true
            } catch Refused.secureInput {}
            precondition(!posted && inspected == [0, 2])
            do {
                try inspectDragSurface(0, from: .zero, to: CGPoint(x: 1, y: 1), same: ==,
                                       bounds: { _ in nil }, children: { _, _ in Array(repeating: 1, count: 512) },
                                       inspect: { _ in })
                preconditionFailure("an incomplete drag traversal was accepted")
            } catch Refused.clickHitUnavailable {}
            let corridor = gestureRasterRegions(from: CGPoint(x: 20, y: 20), to: CGPoint(x: 150, y: 150),
                                               image: CGRect(x: 0, y: 0, width: 180, height: 180))
            precondition(corridor.contains { $0.contains(CGPoint(x: 85, y: 85)) })
            precondition(!corridor.contains { $0.contains(CGPoint(x: 20, y: 150)) })
            guard let gestureBitmap = CGContext(data: nil, width: 180, height: 180, bitsPerComponent: 8,
                                                bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { preconditionFailure("could not create gesture fixture") }
            gestureBitmap.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
            gestureBitmap.fill(CGRect(x: 0, y: 0, width: 180, height: 180))
            let gestureObserved = gestureBitmap.makeImage()!
            gestureBitmap.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
            gestureBitmap.fill(CGRect(x: 20, y: 29, width: 1, height: 1))
            let offPath = gestureBitmap.makeImage()!
            for region in corridor { try requireTargetRaster(gestureObserved, offPath, region: region) }
            gestureBitmap.fill(CGRect(x: 85, y: 94, width: 1, height: 1))
            let changedPath = gestureBitmap.makeImage()!
            do {
                for region in corridor { try requireTargetRaster(gestureObserved, changedPath, region: region) }
                preconditionFailure("a changed drag corridor was accepted")
            } catch is RasterDifference {}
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
        case let args where args.count == 2 && args[0] == "--discover":
            let bundleID = args[1]
            guard bundleID.utf8.count <= 160 else { exit(1) }
            let driver = BackgroundApp(bundleID: bundleID, foreground: false, waitForWindow: false,
                                       initialURL: nil, requestedWindowID: nil)
            do {
                let windows = try await driver.discover()
                print(String(decoding: try JSONEncoder().encode(windows), as: UTF8.self))
            } catch let error as Refused {
                print("{\"code\":\"\(error.rawValue)\"}")
            }
        default:
            var args = Array(CommandLine.arguments.dropFirst())
            var windowID: String?
            if args.count == 5, args[3] == "--window" {
                guard args[4].range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { exit(1) }
                windowID = args.removeLast()
                args.removeLast()
            }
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
                                       waitForWindow: args[2] == "wait", initialURL: url, requestedWindowID: windowID)
            let app = NSApplication.shared
            app.delegate = driver
            withExtendedLifetime(driver) { app.run() }
        }
    }
}
