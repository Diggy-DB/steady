// swift-tools-version:5.10
// Steady Reminders Sync: keeps a "Steady" list in Apple Reminders and the Steady to-do list the same, both ways.
// Builds with the Command Line Tools alone (no Xcode): ./install.sh
import PackageDescription

let package = Package(
    name: "SteadyRemindersSync",
    platforms: [.macOS(.v14)],
    targets: [
        // What to change on each side, worked out from the two lists and the last sync (no Reminders or network code).
        .target(name: "SyncCore"),
        // The background app: Reminders (EventKit), Steady (Supabase, signed in as the user) and the sync loop.
        .executableTarget(name: "steady-reminders-sync", dependencies: ["SyncCore"]),
        // Checks for SyncCore, as a program (the Command Line Tools have no XCTest): swift run sync-selftest
        .executableTarget(name: "sync-selftest", dependencies: ["SyncCore"]),
    ]
)
