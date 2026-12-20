import Foundation

// Two-way sync between Steady's to-do list and a list in Apple Reminders, as plain data: given both lists and what
// they agreed on at the last sync, what to change on each side. Each linked pair remembers its last agreed name, day
// and tick, so a change is the side that differs from it (if both sides changed the same thing, the newer edit wins).

/// A task in Steady's to-do list (the parts that sync).
public struct SteadyTask: Equatable, Sendable {
    public var id: Int64
    public var name: String
    public var date: String  // the day it's due, yyyy-MM-dd
    public var status: String  // NOT_STARTED, IN_PROGRESS or COMPLETED
    public var updatedAt: Date?
    public var done: Bool { status == "COMPLETED" }

    public init(id: Int64, name: String, date: String, status: String, updatedAt: Date? = nil) {
        self.id = id
        self.name = name
        self.date = date
        self.status = status
        self.updatedAt = updatedAt
    }
}

/// A reminder in the synced list.
public struct Reminder: Equatable, Sendable {
    public var id: String
    public var title: String
    public var date: String?  // its due day, if it has one
    public var done: Bool
    public var modifiedAt: Date?
    public var time: String?  // "HH:mm", if it's due at a time

    public init(id: String, title: String, date: String?, done: Bool, modifiedAt: Date? = nil, time: String? = nil) {
        self.id = id
        self.title = title
        self.date = date
        self.done = done
        self.modifiedAt = modifiedAt
        self.time = time
    }
}

/// What both sides agree on for one item.
public struct Fields: Codable, Equatable, Sendable {
    public var name: String
    public var date: String
    public var done: Bool

    public init(name: String, date: String, done: Bool) {
        self.name = name
        self.date = date
        self.done = done
    }
}

/// A task and its reminder, with what they agreed on at the last sync.
public struct Link: Codable, Equatable, Sendable {
    public var taskId: Int64
    public var reminderId: String
    public var last: Fields

    public init(taskId: Int64, reminderId: String, last: Fields) {
        self.taskId = taskId
        self.reminderId = reminderId
        self.last = last
    }
}

/// Kept between syncs (in a file on the Mac).
public struct SyncState: Codable, Equatable, Sendable {
    public var listId: String?
    public var links: [Link]
    public var eventLinks: [EventLink]
    public var dismissed: [String]
    public var lastSync: Date?

    public init(listId: String? = nil, links: [Link] = [], eventLinks: [EventLink] = [], dismissed: [String] = [],
                lastSync: Date? = nil) {
        self.listId = listId
        self.links = links
        self.eventLinks = eventLinks
        self.dismissed = dismissed
        self.lastSync = lastSync
    }

    // A file from before events were synced has no eventLinks or dismissed: still read it (its task links matter).
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        listId = try values.decodeIfPresent(String.self, forKey: .listId)
        links = try values.decodeIfPresent([Link].self, forKey: .links) ?? []
        eventLinks = try values.decodeIfPresent([EventLink].self, forKey: .eventLinks) ?? []
        dismissed = try values.decodeIfPresent([String].self, forKey: .dismissed) ?? []
        lastSync = try values.decodeIfPresent(Date.self, forKey: .lastSync)
    }
}

public struct TaskChange: Equatable, Sendable {
    public var taskId: Int64
    public var name: String?
    public var date: String?
    public var status: String?
    public var isEmpty: Bool { name == nil && date == nil && status == nil }

    public init(taskId: Int64, name: String? = nil, date: String? = nil, status: String? = nil) {
        self.taskId = taskId
        self.name = name
        self.date = date
        self.status = status
    }
}

public struct ReminderChange: Equatable, Sendable {
    public var reminderId: String
    public var title: String?
    public var date: String?
    public var done: Bool?
    public var time: String?  // "HH:mm" (an event's start time)
    public var isEmpty: Bool { title == nil && date == nil && done == nil && time == nil }

    public init(reminderId: String, title: String? = nil, date: String? = nil, done: Bool? = nil, time: String? = nil) {
        self.reminderId = reminderId
        self.title = title
        self.date = date
        self.done = done
        self.time = time
    }
}

public struct NewReminder: Equatable, Sendable {
    public var taskId: Int64
    public var fields: Fields
}

public struct NewTask: Equatable, Sendable {
    public var reminderId: String
    public var fields: Fields
}

public struct Plan: Equatable, Sendable {
    /// The links after this sync, for pairs that exist on both sides (new pairs are added once they're made).
    public var links: [Link] = []
    public var taskChanges: [TaskChange] = []
    public var reminderChanges: [ReminderChange] = []
    public var newReminders: [NewReminder] = []
    public var newTasks: [NewTask] = []
    public var deleteTasks: [Int64] = []
    public var deleteReminders: [String] = []
    public var warnings: [String] = []

    public var isEmpty: Bool {
        taskChanges.isEmpty && reminderChanges.isEmpty && newReminders.isEmpty && newTasks.isEmpty
            && deleteTasks.isEmpty && deleteReminders.isEmpty
    }
}

public enum Planner {
    /// Done tasks from this many days back get a reminder (older done ones stay in Steady only); tasks that aren't
    /// done get one however old they are.
    public static let pastDays = 7

    /// - listIsNew: the Reminders list isn't the one the links were made in (it was deleted, or replaced): its old
    ///   reminders are gone, but that's no reason to delete the tasks.
    public static func plan(tasks: [SteadyTask], reminders: [Reminder], state: SyncState, today: String,
                            listIsNew: Bool = false) -> Plan {
        var plan = Plan()
        let windowStart = addDays(today, -pastDays)
        var taskById: [Int64: SteadyTask] = [:]
        for task in tasks { taskById[task.id] = task }
        var reminderById: [String: Reminder] = [:]
        for reminder in reminders { reminderById[reminder.id] = reminder }

        var usedTasks = Set<Int64>(), usedReminders = Set<String>()
        var reminderGone: [SteadyTask] = []  // linked tasks whose reminder was deleted
        var taskGone: [(Link, Reminder)] = []  // linked reminders whose task was deleted
        for link in state.links {
            let task = taskById[link.taskId], reminder = reminderById[link.reminderId]
            if let task { usedTasks.insert(task.id) }
            if let reminder { usedReminders.insert(reminder.id) }
            switch (task, reminder) {
            case let (task?, reminder?): plan.links.append(merge(link.last, task, reminder, into: &plan))
            case let (task?, nil): reminderGone.append(task)
            case let (nil, reminder?): taskGone.append((link, reminder))
            case (nil, nil): break
            }
        }

        // Deleting on one side deletes on the other, but never many at once: that's a lost list or a sign-in
        // problem, not something the user did one by one.
        let limit = max(5, state.links.count / 2)
        var needReminder: [SteadyTask] = []
        if listIsNew || reminderGone.count > limit {
            if !listIsNew && !reminderGone.isEmpty {
                plan.warnings.append("\(reminderGone.count) reminders disappeared at once, so their tasks were kept "
                                     + "and put back in Reminders")
            }
            needReminder = reminderGone
        } else {
            plan.deleteTasks = reminderGone.map(\.id)
        }
        if taskGone.count > limit {
            plan.warnings.append("\(taskGone.count) tasks disappeared from Steady at once, so their reminders were "
                                 + "left alone")
            plan.links += taskGone.map(\.0)
        } else {
            plan.deleteReminders = taskGone.map(\.1.id)
        }

        // Items on one side only: pair them with the same name and day on the other side, or add them there.
        needReminder += tasks.filter { !usedTasks.contains($0.id) && (!$0.done || $0.date >= windowStart) }
        var byKey: [String: [SteadyTask]] = [:]
        for task in needReminder { byKey[key(task.name, task.date), default: []].append(task) }
        var paired = Set<Int64>()
        for reminder in reminders where !usedReminders.contains(reminder.id) {
            let title = reminder.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let day = reminder.date ?? today
            if title.isEmpty || (reminder.done && day < windowStart) { continue }
            let k = key(title, day)
            if var same = byKey[k], !same.isEmpty {
                let task = same.removeFirst()
                byKey[k] = same
                paired.insert(task.id)
                // Ticked on either side counts as ticked.
                let last = Fields(name: task.name, date: task.date, done: task.done && reminder.done)
                plan.links.append(merge(last, task, reminder, into: &plan))
            } else {
                plan.newTasks.append(NewTask(reminderId: reminder.id,
                                             fields: Fields(name: title, date: day, done: reminder.done)))
            }
        }
        for task in needReminder where !paired.contains(task.id) {
            plan.newReminders.append(NewReminder(taskId: task.id, fields: fields(task)))
        }
        return plan
    }

    /// One linked pair: each of name, day and tick comes from the side that changed it since the last sync.
    static func merge(_ last: Fields, _ task: SteadyTask, _ reminder: Reminder, into plan: inout Plan) -> Link {
        // Both sides changed the same thing differently: the newer edit wins (Steady, if it's unclear).
        let steadyNewer = (task.updatedAt ?? .distantFuture) >= (reminder.modifiedAt ?? .distantPast)
        func pick<T: Equatable>(_ steady: T, _ reminders: T, _ last: T) -> T {
            if steady != last && reminders != last && steady != reminders { return steadyNewer ? steady : reminders }
            return steady != last ? steady : reminders
        }
        let title = reminder.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = pick(task.name, title.isEmpty ? last.name : title, last.name)  // a task always has a name
        let date = pick(task.date, reminder.date ?? last.date, last.date)  // a reminder may have no day: no change
        let done = pick(task.done, reminder.done, last.done)

        var taskChange = TaskChange(taskId: task.id)
        if task.name != name { taskChange.name = name }
        if task.date != date { taskChange.date = date }
        if task.done != done { taskChange.status = done ? "COMPLETED" : "NOT_STARTED" }  // IN_PROGRESS stays if not ticked
        if !taskChange.isEmpty { plan.taskChanges.append(taskChange) }

        var reminderChange = ReminderChange(reminderId: reminder.id)
        if reminder.title != name { reminderChange.title = name }
        if (reminder.date ?? last.date) != date { reminderChange.date = date }
        if reminder.done != done { reminderChange.done = done }
        if !reminderChange.isEmpty { plan.reminderChanges.append(reminderChange) }

        return Link(taskId: task.id, reminderId: reminder.id, last: Fields(name: name, date: date, done: done))
    }

    public static func fields(_ task: SteadyTask) -> Fields {
        Fields(name: task.name, date: task.date, done: task.done)
    }

    static func key(_ name: String, _ date: String) -> String {
        name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() + "|" + date
    }

    private static let dayFormat: DateFormatter = {
        let format = DateFormatter()
        format.calendar = Calendar(identifier: .gregorian)
        format.timeZone = TimeZone(identifier: "UTC")
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd"
        return format
    }()

    public static func addDays(_ day: String, _ days: Int) -> String {
        guard let date = dayFormat.date(from: day) else { return day }
        return dayFormat.string(from: date.addingTimeInterval(Double(days) * 86_400))
    }

    /// Today on this Mac, yyyy-MM-dd.
    public static func today(_ now: Date = Date()) -> String {
        let parts = Calendar.current.dateComponents([.year, .month, .day], from: now)
        return String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!)
    }
}
