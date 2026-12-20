// Steady Reminders Sync: keeps the "Steady" list in Apple Reminders and the Steady to-do list the same, both ways
// (ticks, names, days, new and deleted items). It runs in the background on this Mac; iCloud carries the list to the
// iPhone and iPad, so a tick there reaches Steady too (while this Mac is awake).
//
//   connect      sign in to Steady with Google (once)
//   allow        let it use Reminders (macOS asks; run it as the app: open "Steady Reminders Sync.app" --args allow)
//   once         sync once and say what changed (--dry-run: only say what it would change; with --day 2027-01-04,
//                as if it were that day)
//   run          sync every minute, and soon after Reminders changes (what the background agent runs)
//   status       signed in? allowed? last sync?
//   disconnect   forget the Steady login
//
// For trying it out without the real to-do list: --tasks-file tasks.json --list "Steady Test" --state test-state.json
import EventKit
import Foundation

let arguments = Array(CommandLine.arguments.dropFirst())
func option(_ name: String) -> String? {
    guard let i = arguments.firstIndex(of: name), i + 1 < arguments.count else { return nil }
    return arguments[i + 1]
}

func log(_ line: String) {
    let stamp = ISO8601DateFormatter.string(from: Date(), timeZone: .current, formatOptions: [.withFullDate, .withTime, .withColonSeparatorInTime, .withSpaceBetweenDateAndTime])
    print("\(stamp)  \(line)")
    fflush(stdout)
}

func fail(_ message: String) -> Never {
    log("Error: \(message)")
    exit(1)
}

@MainActor
func makeSyncer() throws -> Syncer {
    let config = try Config.load()
    let backend: TaskBackend
    if let file = option("--tasks-file") {
        backend = FileBackend(url: URL(fileURLWithPath: file))
    } else {
        backend = try SteadyBackend(config: config)
    }
    return Syncer(backend: backend, reminders: RemindersSide(), listName: option("--list") ?? config.listName ?? "Steady",
                  statePath: option("--state").map { URL(fileURLWithPath: $0) } ?? Paths.state)
}

@MainActor
func ensureAccess(_ side: RemindersSide) async -> Bool {
    if RemindersSide.allowed { return true }
    if EKEventStore.authorizationStatus(for: .reminder) == .notDetermined {
        return (try? await side.requestAccess()) ?? false
    }
    return false
}

/// Notices changes in Reminders (on this Mac, or from the iPhone through iCloud).
final class ChangeFlag: @unchecked Sendable { var changed = false }

@MainActor
func runForever() async {
    let syncer: Syncer
    do { syncer = try makeSyncer() } catch { fail("\(error)") }
    let flag = ChangeFlag()
    NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: syncer.reminders.store, queue: .main) { _ in
        flag.changed = true
    }
    log("Started: syncing the \(syncer.listName) list in Reminders with Steady every minute, and soon after Reminders changes")
    var lastProblem: String?
    while true {
        if await ensureAccess(syncer.reminders) {
            do {
                for line in try await syncer.pass() { log(line) }
                if lastProblem != nil { log("Syncing again") }
                lastProblem = nil
            } catch {
                let problem = "\(error)"
                if problem != lastProblem { log("Problem: \(problem)") }  // once, not every minute
                lastProblem = problem
            }
        } else if lastProblem != "access" {
            log("Problem: not allowed to use Reminders. Allow it in System Settings > Privacy & Security > Reminders, "
                + "or run: open \"\(Bundle.main.bundlePath)\" --args allow")
            lastProblem = "access"
        }
        flag.changed = false
        for _ in 0..<60 {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            if flag.changed {  // wait for the rest of a burst of changes, then sync
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                break
            }
        }
    }
}

switch arguments.first ?? "help" {
case "connect":
    do {
        try await connect(config: try Config.load())
        log("Signed in to Steady")
    } catch { fail("\(error)") }

case "allow":
    let side = RemindersSide()
    if await ensureAccess(side) {
        log("Allowed to use Reminders")
    } else {
        fail("not allowed to use Reminders. Allow \"Steady Reminders Sync\" in System Settings > Privacy & Security > Reminders")
    }

case "once":
    do {
        let syncer = try makeSyncer()
        guard await ensureAccess(syncer.reminders) else { fail("not allowed to use Reminders; run allow first") }
        let dryRun = arguments.contains("--dry-run")
        let lines = try await syncer.pass(dryRun: dryRun, day: option("--day"))
        for line in lines { log(line) }
        if lines.isEmpty { log(dryRun ? "Nothing to change" : "In sync: nothing to change") }
    } catch { fail("\(error)") }

case "run":
    await runForever()

case "status":
    let session = Session.load()
    print("Steady login:  \(session == nil ? "not signed in (run connect)" : "signed in")")
    print("Reminders:     \(RemindersSide.allowed ? "allowed" : "not allowed yet (run allow)")")
    if let data = try? Data(contentsOf: option("--state").map { URL(fileURLWithPath: $0) } ?? Paths.state),
       let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        print("Synced items:  \((json["links"] as? [Any])?.count ?? 0)")
        print("Last sync:     \(json["lastSync"] as? String ?? "never")")
    } else {
        print("Last sync:     never")
    }

case "disconnect":
    try? FileManager.default.removeItem(at: Paths.session)
    log("Forgot the Steady login (the lists stay as they are)")

default:
    print("""
    Steady Reminders Sync: the Steady list in Apple Reminders and the Steady to-do list, kept the same both ways.
    Commands: connect, allow, once [--dry-run], run, status, disconnect
    """)
}
