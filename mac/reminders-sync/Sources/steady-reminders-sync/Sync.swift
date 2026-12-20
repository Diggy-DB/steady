import EventKit
import Foundation
import SyncCore

// The Reminders side (EventKit; iCloud carries the list to the iPhone and iPad) and one sync pass.

@MainActor
final class RemindersSide {
    let store = EKEventStore()

    static var allowed: Bool { EKEventStore.authorizationStatus(for: .reminder) == .fullAccess }

    func requestAccess() async throws -> Bool { try await store.requestFullAccessToReminders() }

    /// The synced list: the one the links were made in, else one with this name, else a new one in iCloud.
    /// isNew: it isn't the list the links were made in.
    func list(named title: String, id: String?, create: Bool) throws -> (list: EKCalendar?, isNew: Bool) {
        let lists = store.calendars(for: .reminder)
        if let id, let list = lists.first(where: { $0.calendarIdentifier == id }) { return (list, false) }
        if let list = lists.first(where: { $0.title == title }) { return (list, id != nil) }
        guard create else { return (nil, id != nil) }
        let list = EKCalendar(for: .reminder, eventStore: store)
        list.title = title
        guard let source = store.defaultCalendarForNewReminders()?.source
                ?? store.sources.first(where: { $0.sourceType == .local }) else {
            throw SyncError("no account in Reminders to make the \(title) list in")
        }
        list.source = source
        try store.saveCalendar(list, commit: true)
        return (list, id != nil)
    }

    /// Every reminder in the list, done or not; nil if Reminders didn't answer (never taken as "the list is empty").
    func fetch(in list: EKCalendar) async -> [EKReminder]? {
        let predicate = store.predicateForReminders(in: [list])
        return await withCheckedContinuation { done in
            store.fetchReminders(matching: predicate) { reminders in done.resume(returning: reminders) }
        }
    }

    func snapshot(_ reminder: EKReminder) -> Reminder {
        Reminder(id: reminder.calendarItemIdentifier, title: reminder.title ?? "",
                 date: reminder.dueDateComponents.flatMap(Self.day), done: reminder.isCompleted,
                 modifiedAt: reminder.lastModifiedDate)
    }

    func apply(_ change: ReminderChange, to reminder: EKReminder) throws {
        if let title = change.title { reminder.title = title }
        if let date = change.date { reminder.dueDateComponents = Self.components(date, keepingTimeOf: reminder.dueDateComponents) }
        if let done = change.done { reminder.isCompleted = done }
        try store.save(reminder, commit: false)
    }

    func create(_ fields: Fields, in list: EKCalendar) throws -> EKReminder {
        let reminder = EKReminder(eventStore: store)
        reminder.calendar = list
        reminder.title = fields.name
        reminder.dueDateComponents = Self.components(fields.date, keepingTimeOf: nil)
        reminder.isCompleted = fields.done
        try store.save(reminder, commit: false)
        return reminder
    }

    func remove(_ reminder: EKReminder) throws { try store.remove(reminder, commit: false) }
    func commit() throws { try store.commit() }

    static func day(_ parts: DateComponents) -> String? {
        guard let year = parts.year, let month = parts.month, let day = parts.day else { return nil }
        return String(format: "%04d-%02d-%02d", year, month, day)
    }

    /// A due day (all day), or the same time on the new day if the reminder had a time.
    static func components(_ day: String, keepingTimeOf old: DateComponents?) -> DateComponents {
        let numbers = day.split(separator: "-").compactMap { Int($0) }
        var parts = DateComponents()
        parts.calendar = Calendar(identifier: .gregorian)
        parts.year = numbers[0]
        parts.month = numbers[1]
        parts.day = numbers[2]
        if let hour = old?.hour {
            parts.hour = hour
            parts.minute = old?.minute
            parts.timeZone = old?.timeZone
        }
        return parts
    }
}

@MainActor
final class Syncer {
    let backend: TaskBackend
    let reminders: RemindersSide
    let listName: String
    let statePath: URL

    init(backend: TaskBackend, reminders: RemindersSide, listName: String, statePath: URL) {
        self.backend = backend
        self.reminders = reminders
        self.listName = listName
        self.statePath = statePath
    }

    func loadState() -> SyncState {
        guard let data = try? Data(contentsOf: statePath) else { return SyncState() }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode(SyncState.self, from: data)) ?? SyncState()
    }

    func saveState(_ state: SyncState) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try Paths.write(try encoder.encode(state), to: statePath)
    }

    /// One sync. Returns lines saying what changed (empty if nothing did). With dryRun, only says what it would do.
    func pass(dryRun: Bool = false) async throws -> [String] {
        var state = loadState()
        let today = Planner.today()
        let tasks = try await backend.tasks(from: Planner.addDays(today, -Planner.pastDays),
                                            including: state.links.map(\.taskId))
        reminders.store.reset()  // see changes made on the iPhone or in the Reminders app since the last sync
        let (found, isNew) = try reminders.list(named: listName, id: state.listId, create: !dryRun)
        var items: [EKReminder] = []
        if let found {
            guard let fetched = await reminders.fetch(in: found) else {
                throw SyncError("Reminders didn't answer; trying again later")
            }
            items = fetched
        }
        var byId: [String: EKReminder] = [:]
        for item in items { byId[item.calendarItemIdentifier] = item }
        let snapshots = items.map(reminders.snapshot)
        let plan = Planner.plan(tasks: tasks, reminders: snapshots, state: state, today: today, listIsNew: isNew)

        var taskNames: [Int64: String] = [:]
        for task in tasks { taskNames[task.id] = task.name }
        var reminderNames: [String: String] = [:]
        for reminder in snapshots { reminderNames[reminder.id] = reminder.title }
        var lines = plan.warnings.map { "Careful: \($0)" }
        if dryRun { return lines + describe(plan, taskNames, reminderNames) }
        guard let list = found else { throw SyncError("no \(listName) list") }

        // Steady first: each change on its own, so one that fails is tried again next time.
        let oldLinks = state.links
        var links = plan.links
        var retry = Set<Int64>()  // tasks whose links go back to what they were, so the change is redone next time
        for change in plan.taskChanges {
            do {
                try await backend.update(change)
                lines.append("Steady: " + describe(change, name: taskNames[change.taskId] ?? "?"))
            } catch {
                retry.insert(change.taskId)
                lines.append("Couldn't change “\(taskNames[change.taskId] ?? "?")” in Steady: \(error)")
            }
        }
        for new in plan.newTasks {
            do {
                let id = try await backend.create(new.fields)
                links.append(Link(taskId: id, reminderId: new.reminderId, last: new.fields))
                lines.append("Steady: added “\(new.fields.name)” (\(new.fields.date))\(new.fields.done ? ", done" : "")")
            } catch {
                lines.append("Couldn't add “\(new.fields.name)” to Steady: \(error)")
            }
        }
        var keep: [Link] = []  // deletions that failed keep their links, to be tried again
        for id in plan.deleteTasks {
            do {
                try await backend.delete(id)
                lines.append("Steady: deleted “\(taskNames[id] ?? "?")” (deleted in Reminders)")
            } catch {
                keep += oldLinks.filter { $0.taskId == id }
                lines.append("Couldn't delete “\(taskNames[id] ?? "?")” in Steady: \(error)")
            }
        }

        // Then Reminders, saved all at once.
        do {
            var created: [(Int64, EKReminder, Fields)] = []
            for change in plan.reminderChanges {
                if let item = byId[change.reminderId] { try reminders.apply(change, to: item) }
            }
            for new in plan.newReminders {
                created.append((new.taskId, try reminders.create(new.fields, in: list), new.fields))
            }
            for id in plan.deleteReminders {
                if let item = byId[id] { try reminders.remove(item) }
            }
            try reminders.commit()
            for (taskId, item, fields) in created {
                links.append(Link(taskId: taskId, reminderId: item.calendarItemIdentifier, last: fields))
            }
            for change in plan.reminderChanges {
                lines.append("Reminders: " + describe(change, name: reminderNames[change.reminderId] ?? "?"))
            }
            for new in plan.newReminders {
                lines.append("Reminders: added “\(new.fields.name)” (\(new.fields.date))\(new.fields.done ? ", done" : "")")
            }
            for id in plan.deleteReminders {
                lines.append("Reminders: deleted “\(reminderNames[id] ?? "?")” (deleted in Steady)")
            }
        } catch {
            reminders.store.reset()
            retry.formUnion(plan.reminderChanges.compactMap { change in links.first { $0.reminderId == change.reminderId }?.taskId })
            keep += oldLinks.filter { plan.deleteReminders.contains($0.reminderId) }
            if !(plan.reminderChanges.isEmpty && plan.newReminders.isEmpty && plan.deleteReminders.isEmpty) {
                lines.append("Couldn't save in Reminders: \(error)")
            }
        }

        // A link whose change didn't go through goes back to what it was (a new pair is simply made again).
        links = links.compactMap { link in
            guard retry.contains(link.taskId) else { return link }
            return oldLinks.first { $0.taskId == link.taskId && $0.reminderId == link.reminderId }
        }
        state.listId = list.calendarIdentifier
        state.links = links + keep
        state.lastSync = Date()
        try saveState(state)
        return lines
    }

    private func describe(_ plan: Plan, _ taskNames: [Int64: String], _ reminderNames: [String: String]) -> [String] {
        plan.taskChanges.map { "would change in Steady: " + describe($0, name: taskNames[$0.taskId] ?? "?") }
            + plan.newTasks.map { "would add to Steady: “\($0.fields.name)” (\($0.fields.date))\($0.fields.done ? ", done" : "")" }
            + plan.deleteTasks.map { "would delete in Steady: “\(taskNames[$0] ?? "?")”" }
            + plan.reminderChanges.map { "would change in Reminders: " + describe($0, name: reminderNames[$0.reminderId] ?? "?") }
            + plan.newReminders.map { "would add to Reminders: “\($0.fields.name)” (\($0.fields.date))\($0.fields.done ? ", done" : "")" }
            + plan.deleteReminders.map { "would delete in Reminders: “\(reminderNames[$0] ?? "?")”" }
    }

    private func describe(_ change: TaskChange, name: String) -> String {
        var parts: [String] = []
        if let status = change.status { parts.append(status == "COMPLETED" ? "ticked off" : "unticked") }
        if let new = change.name { parts.append("renamed to “\(new)”") }
        if let date = change.date { parts.append("moved to \(date)") }
        return "“\(name)” " + parts.joined(separator: ", ")
    }

    private func describe(_ change: ReminderChange, name: String) -> String {
        var parts: [String] = []
        if let done = change.done { parts.append(done ? "ticked off" : "unticked") }
        if let new = change.title { parts.append("renamed to “\(new)”") }
        if let date = change.date { parts.append("moved to \(date)") }
        return "“\(name)” " + parts.joined(separator: ", ")
    }
}
