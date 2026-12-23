// The MacBook's notch as a small island, driven by the Command Center.
//
//   grows for six seconds   a Claude chat or a board task finished, failed or now waits for the owner: says which
//   a sign and a count      what has not been looked at yet, in the colour of the most urgent one
//   a list                  while the pointer rests on the notch: open chats, and tasks that failed or wait.
//                           A click on a chat brings its Terminal tab to the front
//   nothing                 everything else, including a Command Center that is off
//
//   red     a task failed or was escalated since the last look
//   violet  a task waits for the owner (proposed, escalated, or in review by him), until he decides
//   green   a chat finished; until the last look, its next prompt or ten minutes (server.py)
//
// "The last look": closing the list. What already failed or finished when the program starts counts
// as seen, so a restart never brings old news.
//
// The window never takes focus. Only the click needs a permission (Automation, for Terminal). It is only as large as what it shows, so it
// covers no click elsewhere. While nothing changes only a 5-second poll runs.
//
//   notch                               run (launchd starts it like this)
//   notch --show quiet|rest|drop|list [done|needs|failed]
//                                       show one state with sample data, without polling
//   notch --open <pid>                  what a click does
import AppKit
import SwiftUI

enum Light: Int { case idle, working, done, needs, failed }

struct Task: Decodable { let id: String; let title: String?; let status: String; let reviewer: String? }
/// A Claude session. `finished` is set for the first ten minutes after it went idle.
struct Session: Decodable { let name: String?; let kind: String?; let status: String?; let started: String?; let finished: String?; let pid: String? }
/// `error` names the sources that could not be read; their data is old or empty.
struct Board: Decodable { let tasks: [Task]; let sessions: [Session]?; let owner: String?; let error: [String: String]? }

/// One line of the list, and what the island says when it grows.
struct Item: Equatable { let id: String; let title: String; var light: Light; var pid: String? }

/// Turns polls into items. No clock, no screen: see selfCheck().
struct Watch {
    private var known: [String: String]?
    private var failed: Set<String> = [], finished: Set<String>?, seen: Set<String> = []
    private var tasks: [Item] = [], chats: [Item] = []

    /// Everything for the list, the most urgent first.
    var items: [Item] {
        (tasks + chats).enumerated().sorted { ($1.element.light.rawValue, $0.offset) < ($0.element.light.rawValue, $1.offset) }.map(\.element)
    }
    /// What has not been looked at, or still waits.
    var news: [Item] { items.filter { $0.light.rawValue >= Light.done.rawValue } }

    /// The owner has looked at these items.
    mutating func look(at shown: some Sequence<Item>) {
        let ids = Set(shown.map(\.id))
        failed.subtract(ids)
        seen.formUnion((finished ?? []).filter { ids.contains(String($0.prefix { $0 != " " })) })
        tasks = tasks.compactMap { item in
            item.light != .failed || !ids.contains(item.id) ? item : known?[item.id] == "escalated" ? Item(id: item.id, title: item.title, light: .needs) : nil
        }
        for i in chats.indices where chats[i].light == .done && ids.contains(chats[i].id) { chats[i].light = .idle }
    }

    /// Takes a poll in and returns what happened since the last one, the most urgent first.
    mutating func read(_ board: Board) -> [Item] {
        ((board.error?["tasks"] == nil ? read(board.tasks, owner: board.owner ?? "owner") : []) + (board.sessions.map { read($0, stale: board.error?["sessions"] != nil) } ?? [])).sorted { $0.light.rawValue > $1.light.rawValue }
    }

    private mutating func read(_ all: [Task], owner: String) -> [Item] {
        let now = Dictionary(all.map { ($0.id, $0.status) }, uniquingKeysWith: { $1 })
        let trouble = Set(now.filter { $0.value == "failed" || $0.value == "escalated" }.keys)
        let before = tasks
        if let known { failed = failed.union(trouble.filter { known[$0] != now[$0] }).intersection(trouble) }
        tasks = all.compactMap { task in
            let waits = ["proposed", "escalated"].contains(task.status) || (task.status == "review" && task.reviewer == owner)
            let light: Light? = failed.contains(task.id) ? .failed : waits ? .needs : nil
            return light.map { Item(id: task.id, title: name(task), light: $0) }
        }
        defer { known = now }
        guard let known else { return [] }
        let done = all.filter { $0.status == "done" && known[$0.id] != "done" }.map { Item(id: $0.id, title: name($0), light: .done) }
        return tasks.filter { item in known[item.id] != now[item.id] || !before.contains { $0.id == item.id } } + done
    }

    private func name(_ task: Task) -> String { "\(task.id) \(task.title ?? "")" }

    /// `stale`: the chats could not be read, so an old pid may be another chat's by now and a click does nothing.
    private mutating func read(_ sessions: [Session], stale: Bool) -> [Item] {
        func stamp(_ chat: Session) -> String? { chat.finished.map { "\(chat.started ?? "") \($0)" } }
        let open = sessions.filter { $0.kind == "interactive" && $0.status != nil }
        let before = finished, now = Set(open.compactMap(stamp))
        finished = now
        seen = before == nil ? now : seen // stamps are unique, and a chat that is away for one poll stays seen
        func item(_ chat: Session) -> Item {
            let fresh = stamp(chat).map { !seen.contains($0) } ?? false
            return Item(id: chat.started ?? "", title: chat.name ?? "Chat", light: fresh ? .done : chat.status == "idle" ? .idle : .working, pid: stale ? nil : chat.pid)
        }
        chats = open.map(item)
        return open.filter { chat in stamp(chat).map { !(before ?? now).union(seen).contains($0) } ?? false }.map(item)
    }
}

// ---------- drawing ----------

enum Mode: String { case quiet, rest, drop, list }

func hex(_ v: UInt32, _ alpha: Double = 1) -> Color {
    Color(.sRGB, red: Double(v >> 16) / 255, green: Double(v >> 8 & 255) / 255, blue: Double(v & 255) / 255, opacity: alpha)
}
let bone = hex(0xf1fbf8)

extension Light {
    var color: Color { // --accent, --limit, the logo's green and blue, from the Command Center
        [.failed: hex(0xff8f8f), .needs: hex(0xbcabff), .done: hex(0x8ff0cf), .working: hex(0x7fb4ff)][self] ?? hex(0xf1fbf8, 0.58)
    }
    /// The aurora along the lower edge, left to right: a bright foot and the veil above it.
    var aurora: (foot: [Color], veil: [Color]) {
        switch self {
        case .failed: ([hex(0xe06a6a), hex(0xc85f7c), hex(0x9a5f9e), hex(0x7b5fb8)], [hex(0x7a2f3a), hex(0x9a3f4c), hex(0x6a3a68), hex(0x4e3a80)])
        case .needs: ([hex(0x9a7be6), hex(0x8a80ea), hex(0x6f8fe6), hex(0x5fa8d0)], [hex(0x5a4596), hex(0x6450a8), hex(0x44589e), hex(0x2f6a8a)])
        default: ([hex(0x5fd6b4), hex(0x4fb7b0), hex(0x5f8fe0), hex(0x9a7be6)], [hex(0x1e6f63), hex(0x2f9d86), hex(0x3a5fa8), hex(0x5a4596)])
        }
    }
    var word: String { [.failed: "Problem", .needs: "Decide", .done: "Finished", .working: "Working"][self] ?? "Idle" }
    var sentence: String { [.failed: "Stopped with a problem", .needs: "Waiting for your decision"][self] ?? "Finished, your turn" }
    var symbol: String { [.failed: "xmark", .needs: "exclamationmark"][self] ?? "checkmark" }
}

final class Island: ObservableObject {
    static let rows = 7, row: CGFloat = 40, top: CGFloat = 10
    let notch: CGSize
    @Published var mode = Mode.quiet
    @Published var items: [Item] = []
    @Published var news: [Item] = []
    @Published var said: [Item] = [] // what the grown island talks about
    var sentence: String { (said.first?.light ?? .done).sentence + (said.count > 1 ? ", and \(said.count - 1) more" : "") }
    /// Closed and at rest: all but invisible, as macOS slides the window along when desktops change. Not fully, or it may miss the pointer.
    @Published var asleep = true
    @Published var hovered: Int? // the row under the pointer
    var open: (Item) -> Void = { _ in }
    init(notch: CGSize) { self.notch = notch }

    var listed: ArraySlice<Item> { items.prefix(Island.rows) }
    /// The row at this distance from the top of the screen, if a click there opens something.
    func row(at y: CGFloat) -> Int? {
        let index = Int(((y - notch.height - Island.top) / Island.row).rounded(.down))
        return mode == .list && listed.indices.contains(index) && listed[index].pid != nil ? index : nil
    }
    /// The body, without the two small curves that lead into the screen's edge. Even widths keep it on whole points.
    func size(_ mode: Mode) -> CGSize {
        switch mode {
        case .quiet: CGSize(width: notch.width - 3, height: notch.height - 1) // hidden behind the housing
        case .rest: CGSize(width: notch.width + 63, height: notch.height)
        case .drop: CGSize(width: 372, height: notch.height + 66)
        case .list: CGSize(width: 384, height: notch.height + 22 + Island.row * CGFloat(max(1, listed.count + (items.count > Island.rows ? 1 : 0))))
        }
    }
}

/// Square into the screen's edge, round at the bottom.
struct Housing: Shape {
    var ear: CGFloat, radius: CGFloat
    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { .init(ear, radius) }
        set { (ear, radius) = (newValue.first, newValue.second) }
    }
    func path(in r: CGRect) -> Path {
        Path { p in
            p.move(to: .init(x: r.minX - ear, y: r.minY))
            p.addQuadCurve(to: .init(x: r.minX, y: r.minY + ear), control: .init(x: r.minX, y: r.minY))
            p.addArc(tangent1End: .init(x: r.minX, y: r.maxY), tangent2End: .init(x: r.midX, y: r.maxY), radius: radius)
            p.addArc(tangent1End: .init(x: r.maxX, y: r.maxY), tangent2End: .init(x: r.maxX, y: r.minY), radius: radius)
            p.addLine(to: .init(x: r.maxX, y: r.minY + ear))
            p.addQuadCurve(to: .init(x: r.maxX + ear, y: r.minY), control: .init(x: r.maxX, y: r.minY))
        }
    }
}

/// Dark glass that grows out of the black housing, with a low aurora in the colour of the news.
struct Glass: View {
    let shape: Housing, light: Light, housing: CGFloat

    var body: some View {
        let aurora = light.aurora
        ZStack {
            Color.clear.glassEffect(.regular.tint(hex(0x070a14, 0.62)), in: shape)
            shape.fill(hex(0x070a14, 0.6)) // keeps the text readable over a white window
            MeshGradient(width: 4, height: 3, points: [
                .init(0, 0), .init(0.33, 0), .init(0.66, 0), .init(1, 0),
                .init(0, 0.62), .init(0.30, 0.44), .init(0.70, 0.70), .init(1, 0.50),
                .init(0, 1), .init(0.36, 1), .init(0.68, 1), .init(1, 1),
            ], colors: Array(repeating: .clear, count: 4) + zip(aurora.veil, [0.35, 0.55, 0.35, 0.45]).map { $0.opacity($1) } + aurora.foot.map { $0.opacity(0.72) })
                .frame(height: 74).opacity(0.62).frame(maxHeight: .infinity, alignment: .bottom)
            LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: 0.34), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
                .frame(height: housing / 0.34).frame(maxHeight: .infinity, alignment: .top).padding(.horizontal, -10)
            shape.stroke(LinearGradient(colors: [.white.opacity(0.42), .white.opacity(0.16), .white.opacity(0.34)], startPoint: .leading, endPoint: .trailing), lineWidth: 1.6) // half is clipped
                .mask(LinearGradient(stops: [.init(color: .clear, location: 0.25), .init(color: .black, location: 1)], startPoint: .top, endPoint: .bottom))
        }
    }
}

/// The state as a small drawn sign.
struct Sign: View {
    let light: Light, size: CGFloat

    var body: some View {
        ZStack {
            switch light {
            case .idle: Circle().strokeBorder(bone.opacity(0.3), lineWidth: 1.4)
            case .working:
                let still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
                Circle().strokeBorder(bone.opacity(0.16), lineWidth: 1.8)
                Circle().inset(by: 0.9).trim(from: 0, to: 0.3).stroke(light.color, style: .init(lineWidth: 1.8, lineCap: .round))
                    .phaseAnimator(still ? [0] : [0.0, 360]) { $0.rotationEffect(.degrees($1)) } animation: { $0 == 0 ? nil : .linear(duration: 1.6) }
            default:
                Circle().fill(light.color.opacity(0.16))
                Circle().strokeBorder(light.color.opacity(0.75), lineWidth: max(1, size / 18))
                Image(systemName: light.symbol).font(.system(size: size * 0.42, weight: .bold)).foregroundStyle(light.color)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true) // the word stands next to it
    }
}

struct IslandView: View {
    @ObservedObject var island: Island

    var body: some View {
        let mode = island.mode, size = island.size(mode), grown = mode == .drop || mode == .list
        let shape = Housing(ear: grown ? 10 : 0, radius: grown ? 26 : 10)
        ZStack(alignment: .top) {
            if grown {
                Glass(shape: shape, light: (mode == .drop ? island.said : island.news).first?.light ?? .done, housing: island.notch.height)
            } else {
                shape.fill(.black).opacity(island.asleep ? 0.02 : 1)
            }
            Group {
                switch mode {
                case .quiet: EmptyView()
                case .rest: rest
                case .drop: drop
                case .list: list
                }
            }
            .transition(.opacity.combined(with: .scale(scale: 0.95, anchor: .top)))
        }
        .frame(width: size.width, height: size.height)
        .clipShape(shape)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .foregroundStyle(bone)
        .environment(\.colorScheme, .dark)
    }

    private var rest: some View {
        let light = island.news.first?.light ?? .idle
        return HStack {
            Sign(light: light, size: 15)
            Spacer()
            Text("\(island.news.count)").font(.system(size: 12, weight: .semibold)).monospacedDigit()
        }
        .padding(.horizontal, 10)
        .frame(width: island.size(.rest).width, height: island.notch.height)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(island.news.count) new, the first: \(light.word)")
    }

    private var drop: some View {
        HStack(spacing: 13) {
            Sign(light: island.said.first?.light ?? .done, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(island.said.first?.title ?? "").font(.system(size: 15, weight: .semibold))
                Text(island.sentence).font(.system(size: 12.5)).opacity(0.78)
            }
            .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20)
        .padding(.top, island.notch.height + 11)
        .frame(width: island.size(.drop).width)
        .accessibilityElement(children: .combine)
    }

    private var list: some View {
        VStack(spacing: 0) {
            ForEach(Array(island.listed.enumerated()), id: \.offset) { index, item in
                let new = item.light.rawValue >= Light.done.rawValue
                HStack(spacing: 12) {
                    Sign(light: item.light, size: 17)
                    Text(item.title).font(.system(size: 13.5, weight: new ? .semibold : .regular)).opacity(new ? 1 : 0.86)
                    Spacer(minLength: 0)
                    Text(item.light.word).font(.system(size: 12)).foregroundStyle(new ? item.light.color : bone.opacity(0.62)).fixedSize()
                }
                .lineLimit(1)
                .frame(height: Island.row)
                .overlay(alignment: .top) {
                    if index > 0 { Rectangle().fill(.white.opacity(0.1)).frame(height: 0.5).padding(.leading, 29) }
                }
                .background { // only a chat that can be opened answers the pointer
                    if island.hovered == index { RoundedRectangle(cornerRadius: 9).fill(.white.opacity(0.09)).padding(.horizontal, -8).padding(.vertical, 2) }
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(item.pid == nil ? [] : .isButton)
                .accessibilityAction { island.open(item) }
            }
            if island.items.count > Island.rows { note("\(island.items.count - Island.rows) more in the Command Center") }
            if island.items.isEmpty { note("No open chats") }
        }
        .padding(.horizontal, 20)
        .padding(.top, island.notch.height + Island.top)
        .frame(width: island.size(.list).width)
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.system(size: 12)).opacity(0.62).frame(height: Island.row)
    }
}

// ---------- the window ----------

/// Watches the pointer over the island only, and takes its clicks: SwiftUI's own hover and taps are
/// not dependable in a window that is never the active one.
final class PointerView: NSView {
    var area = CGRect.zero { didSet { updateTrackingAreas() } }
    var moved: () -> Void = {}
    let island: Island
    private var pressed: Item?
    init(island: Island) { self.island = island; super.init(frame: .zero) }
    required init?(coder: NSCoder) { nil }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: area, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways], owner: self))
    }
    private func row(_ event: NSEvent) -> Int? {
        let point = convert(event.locationInWindow, from: nil)
        return area.contains(point) ? island.row(at: bounds.maxY - point.y) : nil
    }
    private func hover(_ index: Int?) { if island.hovered != index { island.hovered = index } }
    override func mouseEntered(with event: NSEvent) { moved() }
    override func mouseMoved(with event: NSEvent) { hover(row(event)) }
    override func mouseExited(with event: NSEvent) { hover(nil); moved() }
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { pressed = row(event).map { island.listed[$0] } }
    override func mouseUp(with event: NSEvent) { // the list may have changed under the pressed button
        if let item = row(event).map({ island.listed[$0] }), let pressed, item.id == pressed.id, item.pid == pressed.pid { island.open(item) }
        pressed = nil
    }
}

final class NotchWindow: NSPanel {
    let island: Island, housing: CGRect
    private let pointer: PointerView
    private var fit: DispatchWorkItem?, room = CGSize.zero // what the window has space for now

    init(housing: CGRect) {
        self.housing = housing
        island = Island(notch: housing.size)
        pointer = PointerView(island: island)
        super.init(contentRect: housing, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        level = .statusBar + 1 // just above the menu bar and the invisible window macOS 27.2 puts over it
        collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        let host = NSHostingView(rootView: IslandView(island: island))
        host.sizingOptions = []
        host.safeAreaRegions = [] // the notch is a safe area, and this is drawn in it
        host.autoresizingMask = [.width, .height]
        pointer.addSubview(host)
        contentView = pointer
        host.frame = pointer.bounds
        resize(to: island.size(.quiet))
        track()
        orderFrontRegardless()
    }
    override func constrainFrameRect(_ frame: NSRect, to screen: NSScreen?) -> NSRect { frame }

    /// The island on screen, a little past the top edge so that a pointer pushed against it counts.
    var body: CGRect {
        let size = island.mode == .quiet ? housing.size : island.size(island.mode)
        return CGRect(x: housing.midX - size.width / 2, y: housing.maxY - size.height, width: size.width, height: size.height + 2)
    }

    /// Room for the ears and for the spring to overshoot.
    private func resize(to size: CGSize) {
        room = size
        let grown = size.height > housing.height
        let frame = CGRect(x: housing.midX - size.width / 2, y: housing.maxY - size.height, width: size.width, height: size.height)
        setFrame(CGRect(x: frame.minX - (grown ? 20 : 0), y: frame.minY - (grown ? 12 : 0),
                        width: frame.width + (grown ? 40 : 0), height: frame.height + (grown ? 12 : 0)), display: true)
    }

    private func track() { pointer.area = pointer.convert(convertFromScreen(body), from: nil) }

    func change(to mode: Mode, _ update: () -> Void = {}) {
        let still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        island.asleep = false
        withAnimation(still ? nil : .spring(response: 0.42, dampingFraction: mode == .drop || mode == .list ? 0.76 : 1)) {
            update()
            island.mode = mode
            island.hovered = nil
        }
        let new = island.size(mode)
        fit?.cancel()
        resize(to: CGSize(width: max(room.width, new.width), height: max(room.height, new.height)))
        track()
        if mode == .list { pointer.moved() } // a shorter list can slip away from under the pointer, which sends no event
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            resize(to: new)
            island.asleep = mode == .quiet
            track()
        }
        fit = work
        DispatchQueue.main.asyncAfter(deadline: .now() + (still ? 0 : 0.7), execute: work)
    }

    func onPointer(_ action: @escaping () -> Void) { pointer.moved = action }
}

/// The camera housing in screen coordinates, or nil on a screen without one.
func housing(_ screen: NSScreen) -> CGRect? {
    guard screen.safeAreaInsets.top > 0, let left = screen.auxiliaryTopLeftArea, let right = screen.auxiliaryTopRightArea else { return nil }
    return CGRect(x: left.maxX, y: screen.frame.maxY - screen.safeAreaInsets.top,
                  width: right.minX - left.maxX, height: screen.safeAreaInsets.top)
}

// ---------- opening a chat ----------

/// Brings the Terminal tab a process runs in to the front; Terminal alone if that fails. Blocks: not for the main thread.
func openTab(of pid: String) {
    func run(_ tool: String, _ arguments: [String]) -> (status: Int32, output: String) {
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        process.standardOutput = pipe
        process.standardError = pipe
        do { try process.run() } catch { return (-1, "") }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
    }
    // An old number may belong to another program by now.
    let owner = run("/bin/ps", ["-o", "tty=,comm=", "-p", pid]).output.split(separator: " ", maxSplits: 1).map(String.init)
    var answer = owner.count == 2 && owner[1].hasSuffix("claude") ? owner[0] : "not a Claude chat"
    let script = """
        on run argv
            tell application "Terminal"
                repeat with w in windows
                    try -- Terminal also lists windows that have no tabs
                        repeat with t in tabs of w
                            if tty of t is item 1 of argv then
                                if miniaturized of w then set miniaturized of w to false
                                set selected of t to true
                                set frontmost of w to true
                                activate
                                return "found"
                            end if
                        end repeat
                    end try
                end repeat
            end tell
        end run
        """
    if answer.hasPrefix("ttys") {
        answer = run("/usr/bin/osascript", ["-e", script, "/dev/" + answer]).output
        if answer == "found" { return }
    }
    NSLog("no Terminal tab for process %@: %@", pid, answer) // log show --predicate 'process == "notch"'
    _ = run("/usr/bin/open", ["-a", "Terminal"])
}

// ---------- running ----------

final class App: NSObject, NSApplicationDelegate {
    var watch = Watch(), window: NotchWindow?, polling = false, reachable = false
    var dwell: DispatchWorkItem?, shrink: DispatchWorkItem?
    var missed: [Item] = [] // tasks that were finished while the list was open, and what is below its last row
    let session: URLSession = {
        let settings = URLSessionConfiguration.ephemeral
        settings.timeoutIntervalForRequest = 2
        settings.timeoutIntervalForResource = 5 // the whole reply
        settings.connectionProxyDictionary = [:]
        return URLSession(configuration: settings)
    }()
    let state = URL(string: ProcessInfo.processInfo.environment["TOPTEPE_STATE_URL"]
        ?? "http://127.0.0.1:\(ProcessInfo.processInfo.environment["CC_PORT"] ?? "8765")/api/state") ?? URL(string: "http://127.0.0.1:8765/api/state")!

    func applicationDidFinishLaunching(_: Notification) {
        rebuild()
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { _ in self.rebuild() }
        if let fixed {
            window?.change(to: fixed) {
                window?.island.items = samples
                window?.island.news = samples.filter { $0.light.rawValue >= Light.done.rawValue }
                window?.island.said = [samples[0]]
            }
            return
        }
        let timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in self.poll() }
        timer.tolerance = 1
        poll()
    }

    func rebuild() {
        window?.close()
        window = NSScreen.screens.lazy.compactMap(housing).first.map(NotchWindow.init)
        guard fixed == nil else { return }
        window?.onPointer { [weak self] in self?.pointerMoved() }
        window?.island.open = { [weak self] item in
            guard let self, let pid = item.pid else { return }
            close()
            DispatchQueue.global(qos: .userInitiated).async { openTab(of: pid) }
        }
        settle()
    }

    func poll() {
        guard !polling else { return } // an older answer must not arrive after a newer one
        polling = true
        session.dataTask(with: state) { data, _, _ in
            let board = data.flatMap { try? JSONDecoder().decode(Board.self, from: $0) }
            DispatchQueue.main.async {
                self.polling = false
                let back = !self.reachable && board != nil
                self.reachable = board != nil
                let listed = self.window?.island.mode == .list, reading = listed && self.window!.body.contains(NSEvent.mouseLocation)
                if listed, !reading { self.dwell?.cancel(); self.look() } // closing: what comes in now has not been looked at
                var news = board.map { self.watch.read($0) } ?? []
                if reading {
                    let items = self.watch.items.prefix(Island.rows)
                    self.missed += news.filter { new in !items.contains { $0.id == new.id } }
                } else {
                    news += self.missed
                    self.missed = []
                }
                if !news.isEmpty, !reading { self.say(news) } else if listed, !reading { self.settle() } else { self.refresh() }
                if back { self.pointerMoved() } // it may have been waiting on the notch
            }
        }.resume()
    }

    /// Grows for six seconds.
    func say(_ news: [Item]) {
        guard let window else { return }
        window.change(to: .drop) { fill(window.island); window.island.said = news }
        NSAccessibility.post(element: NSApp!, notification: .announcementRequested,
                             userInfo: [.announcement: "\(news[0].title). \(window.island.sentence)", .priority: NSAccessibilityPriorityLevel.medium.rawValue])
        shrink?.cancel()
        let work = DispatchWorkItem { if self.window?.island.mode == .drop { self.settle() } }
        shrink = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 6, execute: work)
    }

    /// New data for whatever is on screen.
    func refresh() {
        guard let island = window?.island else { return }
        guard reachable else { settle(); return } // closes an open list too, without counting it as a look
        if watch.items == island.items, island.mode != .quiet || watch.news.isEmpty { return } // quiet with news: the server was away
        switch island.mode {
        case .list: window?.change(to: .list) { fill(island) }
        case .drop: fill(island)
        case .rest, .quiet: settle()
        }
    }

    /// The small form: a dot and a count, or nothing.
    func settle() {
        guard let window else { return }
        let news = reachable ? watch.news : []
        if news.isEmpty, window.island.mode == .quiet { fill(window.island); return }
        // An emptied island keeps its last dot while it closes.
        window.change(to: news.isEmpty ? .quiet : .rest) { if !news.isEmpty { fill(window.island) } }
    }

    private func look() { watch.look(at: window?.island.listed ?? []) }

    /// Closes the list after a look at it.
    private func close() {
        dwell?.cancel()
        look()
        if missed.isEmpty { settle(); return }
        say(missed)
        missed = []
    }

    private func fill(_ island: Island) {
        island.items = reachable ? watch.items : []
        island.news = reachable ? watch.news : []
    }

    /// Opens the list when the pointer rests on the notch, closes it when it has left.
    func pointerMoved() {
        dwell?.cancel()
        let work = DispatchWorkItem { [self] in
            guard let window else { return }
            let inside = window.body.contains(NSEvent.mouseLocation), open = window.island.mode == .list
            if inside, !open, reachable {
                window.change(to: .list) { fill(window.island) }
            } else if !inside, open {
                close()
            }
        }
        dwell = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }
}

func selfCheck() {
    var watch = Watch()
    func expect(_ rest: [Light], _ said: [Light], _ why: String, tasks: [(String, String, String?)] = [], chats: [(String, String, String?)] = [], error: [String: String]? = nil) {
        let news = watch.read(Board(tasks: tasks.map { Task(id: $0.0, title: nil, status: $0.1, reviewer: $0.2) },
                                    sessions: chats.map { Session(name: $0.0, kind: "interactive", status: $0.1, started: $0.0, finished: $0.2, pid: "1\($0.0)") }, owner: nil, error: error))
        precondition(watch.news.map(\.light) == rest && news.map(\.light) == said, "\(why): \(watch.news) \(news)")
    }
    expect([], [], "old failures are seen", tasks: [("T1", "failed", nil), ("T2", "running", nil)])
    expect([], [.done], "a finished task is said", tasks: [("T1", "failed", nil), ("T2", "done", nil)])
    expect([], [], "an unreadable board changes nothing", error: ["tasks": "ValueError"])
    expect([], [], "only once", tasks: [("T1", "failed", nil), ("T2", "done", nil)])
    expect([], [], "another reviewer is not Owner", tasks: [("T3", "review", "codex")])
    expect([.needs], [.needs], "his review, though the status is the same", tasks: [("T3", "review", "owner")])
    expect([.needs], [], "said once, waits on", tasks: [("T3", "review", "owner")])
    expect([.failed], [.failed], "escalated is news", tasks: [("T3", "escalated", nil)])
    expect([.failed], [], "red stays", tasks: [("T3", "escalated", nil)])
    watch.look(at: [])
    precondition(watch.news.map(\.light) == [.failed], "not shown, not seen")
    watch.look(at: watch.items)
    precondition(watch.news.map(\.light) == [.needs], "seen, still waiting")
    expect([.needs], [], "and stays seen", tasks: [("T3", "escalated", nil)])
    expect([.failed], [.failed], "then it fails", tasks: [("T3", "failed", nil)])
    expect([], [], "and is retried", tasks: [("T3", "running", nil)])
    let island = Island(notch: CGSize(width: 185, height: 32))
    island.items = [Item(id: "T1", title: "", light: .needs), Item(id: "1", title: "", light: .idle, pid: "7")]
    precondition(island.row(at: 90) == nil, "nothing to click while the list is closed")
    island.mode = .list
    precondition([41, 60, 81, 83, 121, 123].map { island.row(at: $0) } == [nil, nil, nil, 1, 1, nil], "only the chat's row")
    watch = Watch()
    expect([], [], "finished before the start is no news", chats: [("1", "idle", "9:00"), ("2", "busy", nil)])
    precondition(watch.items.map(\.light) == [.working, .idle] && watch.items.map(\.pid) == ["12", "11"], "working before idle")
    expect([.done], [.done], "one finished", chats: [("1", "idle", "9:00"), ("2", "idle", "9:05")])
    expect([.done], [], "said once, stays", chats: [("1", "idle", "9:00"), ("2", "idle", "9:05")])
    expect([], [], "the next prompt takes it away", chats: [("1", "idle", "9:00"), ("2", "busy", nil)])
    expect([.needs, .done], [.needs, .done], "the urgent one first", tasks: [("T4", "proposed", nil)], chats: [("2", "idle", "9:07")])
    watch.look(at: watch.items.prefix(1))
    precondition(watch.items.map(\.light) == [.needs, .done], "a chat below the last row is not seen")
    watch.look(at: watch.items)
    precondition(watch.items.map(\.light) == [.needs, .idle], "seen")
    expect([], [], "and stays seen", chats: [("2", "idle", "9:07")])
    expect([], [], "it is gone for one poll")
    expect([], [], "and comes back as old news", chats: [("2", "idle", "9:07")])
    expect([], [], "chats could not be read", chats: [("2", "idle", "9:07")], error: ["sessions": "TimeoutExpired"])
    precondition(watch.items.map(\.pid) == [nil], "an old pid is not opened")
    print("ok")
}

var samples = [Item(id: "1", title: "Landing page copy", light: .done), Item(id: "2", title: "Fix the login test", light: .working),
               Item(id: "3", title: "Weekly report", light: .working), Item(id: "4", title: "Reading notes", light: .idle)]
let usage = "usage: notch [--show quiet|rest|drop|list [done|needs|failed] | --open <pid> | --self-check]\n"
let arguments = Array(CommandLine.arguments.dropFirst())
var fixed: Mode?
switch (arguments.count, arguments.first) {
case (0, _): break
case (1, "--self-check"): selfCheck(); exit(0)
case (2, "--open"): openTab(of: arguments[1]); exit(0)
case (2...3, "--show"):
    fixed = Mode(rawValue: arguments[1])
    let light = arguments.count == 2 ? .done : ["done": Light.done, "needs": .needs, "failed": .failed][arguments[2]]
    guard fixed != nil, let light else { fallthrough }
    samples[0] = Item(id: "1", title: samples[0].title, light: light)
default: fputs(usage, stderr); exit(2)
}
let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
