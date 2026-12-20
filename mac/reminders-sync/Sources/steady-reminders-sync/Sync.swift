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
        let due = reminder.dueDateComponents
        let time = due?.hour.map { String(format: "%02d:%02d", $0, due?.minute ?? 0) }
        return Reminder(id: reminder.calendarItemIdentifier, title: reminder.title ?? "", date: due.flatMap(Self.day),
                        done: reminder.isCompleted, modifiedAt: reminder.lastModifiedDate, time: time)
    }

    func apply(_ change: ReminderChange, to reminder: EKReminder) throws {
        if let title = change.title { reminder.title = title }
        if let date = change.date { reminder.dueDateComponents = Self.components(date, keepingTimeOf: reminder.dueDateComponents) }
        if let time = change.time, let day = change.date ?? reminder.dueDateComponents.flatMap(Self.day) {
            reminder.dueDateComponents = Self.components(day, at: time)
        }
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

    /// An event's reminder: due at its start time, with no alert (a day's schedule would be a lot of alerts).
    func create(_ occurrence: Occurrence, in list: EKCalendar) throws -> EKReminder {
        let reminder = EKReminder(eventStore: store)
        reminder.calendar = list
        reminder.title = occurrence.name
        reminder.dueDateComponents = occurrence.time.map { Self.components(occurrence.date, at: $0) }
            ?? Self.components(occurrence.date, keepingTimeOf: nil)
        reminder.isCompleted = occurrence.done
        try store.save(reminder, commit: false)
        return reminder
    }

    func remove(_ reminder: EKReminder) throws { try store.remove(reminder, commit: false) }
    func commit() throws { try store.commit() }

    static func day(_ parts: DateComponents) -> String? {
        guard let year = parts.year, let month = parts.month, let day = parts.day else { return nil }
        return String(format: "%04d-%02d-%02d", year, month, day)
    }

    static func components(_ day: String, at time: String) -> DateComponents {
        var parts = components(day, keepingTimeOf: nil)
        let numbers = time.split(separator: ":").compactMap { Int($0) }
        parts.hour = numbers.first
        parts.minute = numbers.count > 1 ? numbers[1] : 0
        return parts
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
    /// - day: pretend it's this day (previews only: "what will tomorrow look like").
    func pass(dryRun: Bool = false, day: String? = nil) async throws -> [String] {
        var state = loadState()
        let today = dryRun ? day ?? Planner.today() : Planner.today()
        let tasks = try await backend.tasks(from: Planner.addDays(today, -Planner.pastDays),
                                            including: state.links.map(\.taskId))
        let occurrences = Recurrence.occurrences(try await backend.events(on: today),
                                                 checked: try await backend.checks(on: today), on: today)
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
        // A new list starts the day's events afresh (the old links point at reminders that are gone with the old list).
        let events = EventPlanner.plan(occurrences: occurrences, reminders: snapshots, links: isNew ? [] : state.eventLinks,
                                       dismissed: isNew ? [] : state.dismissed,
                                       taskReminders: Set(state.links.map(\.reminderId)), today: today)
        let plan = Planner.plan(tasks: tasks, reminders: snapshots.filter { !events.claimed.contains($0.id) }, state: state,
                                today: today, listIsNew: isNew)
        var eventNames: [Int64: String] = [:]
        for occurrence in occurrences { eventNames[occurrence.eventId] = occurrence.name }

        var taskNames: [Int64: String] = [:]
        for task in tasks { taskNames[task.id] = task.name }
        var reminderNames: [String: String] = [:]
        for reminder in snapshots { reminderNames[reminder.id] = reminder.title }
        var lines = plan.warnings.map { "Careful: \($0)" }
        if dryRun { return lines + describe(plan, taskNames, reminderNames) + describe(events, eventNames, reminderNames) }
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
        var eventLinks = events.links
        var eventRetry = Set<String>()  // events whose tick didn't reach Steady: their links go back, to try again
        for check in events.checks {
            do {
                try await backend.setCheck(check)
                lines.append("Steady: today's “\(eventNames[check.eventId] ?? "?")” \(check.done ? "ticked off" : "unticked")")
            } catch {
                eventRetry.insert(EventPlanner.key(check.eventId, check.date))
                lines.append("Couldn't tick “\(eventNames[check.eventId] ?? "?")” in Steady: \(error)")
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
            var createdEvents: [(Occurrence, EKReminder)] = []
            for change in events.reminderChanges {
                if let item = byId[change.reminderId] { try reminders.apply(change, to: item) }
            }
            for occurrence in events.newReminders {
                createdEvents.append((occurrence, try reminders.create(occurrence, in: list)))
            }
            for id in events.deleteReminders {
                if let item = byId[id] { try reminders.remove(item) }
            }
            try reminders.commit()
            for (taskId, item, fields) in created {
                links.append(Link(taskId: taskId, reminderId: item.calendarItemIdentifier, last: fields))
            }
            for (occurrence, item) in createdEvents {
                eventLinks.append(EventLink(eventId: occurrence.eventId, date: occurrence.date,
                                            reminderId: item.calendarItemIdentifier, lastDone: occurrence.done))
            }
            for change in events.reminderChanges {
                let name = reminderNames[change.reminderId] ?? "?"
                lines.append("Reminders: " + (change.done.map { "today's “\(name)” \($0 ? "ticked off" : "unticked")" }
                                              ?? "today's “\(name)” follows its event in Steady"))
            }
            if let first = events.newReminders.first {
                let count = events.newReminders.count
                lines.append("Reminders: added " + (count == 1 ? "today's event “\(first.name)”" : "today's \(count) events"))
            }
            if !events.deleteReminders.isEmpty {
                lines.append("Reminders: took off \(events.deleteReminders.count) event\(events.deleteReminders.count == 1 ? "" : "s") "
                             + "that aren't today's (their ticks stay in Steady)")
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
            eventRetry.formUnion(events.reminderChanges.compactMap { change in
                eventLinks.first { $0.reminderId == change.reminderId }.map { EventPlanner.key($0.eventId, $0.date) }
            })
            keep += oldLinks.filter { plan.deleteReminders.contains($0.reminderId) }
            if !(plan.reminderChanges.isEmpty && plan.newReminders.isEmpty && plan.deleteReminders.isEmpty && events.isEmpty) {
                lines.append("Couldn't save in Reminders: \(error)")
            }
        }

        // A link whose change didn't go through goes back to what it was (a new pair is simply made again).
        links = links.compactMap { link in
            guard retry.contains(link.taskId) else { return link }
            return oldLinks.first { $0.taskId == link.taskId && $0.reminderId == link.reminderId }
        }
        let oldEventLinks = isNew ? [] : state.eventLinks
        eventLinks = eventLinks.compactMap { link in
            guard eventRetry.contains(EventPlanner.key(link.eventId, link.date)) else { return link }
            return oldEventLinks.first { $0.eventId == link.eventId && $0.date == link.date && $0.reminderId == link.reminderId }
        }
        state.listId = list.calendarIdentifier
        state.links = links + keep
        state.eventLinks = eventLinks
        state.dismissed = events.dismissed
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

    private func describe(_ plan: EventPlan, _ eventNames: [Int64: String], _ reminderNames: [String: String]) -> [String] {
        plan.checks.map { "would \($0.done ? "tick" : "untick") in Steady: today's “\(eventNames[$0.eventId] ?? "?")”" }
            + plan.reminderChanges.map { "would change in Reminders: today's “\(reminderNames[$0.reminderId] ?? "?")”" }
            + plan.newReminders.map { "would add to Reminders: today's “\($0.name)” (\($0.time ?? "all day"))\($0.done ? ", done" : "")" }
            + plan.deleteReminders.map { "would take off Reminders: “\(reminderNames[$0] ?? "?")” (not today's)" }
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
