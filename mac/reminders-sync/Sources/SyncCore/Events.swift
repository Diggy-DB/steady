import Foundation

// Today's calendar events in the Reminders list, the way the to-do list shows them: each event that happens today,
// at its start time. Ticking one on either side ticks it on the other (Steady keeps the tick in event_checks, per
// event and day). Events are changed in Steady only: a reminder follows its event's name and time. Tomorrow,
// today's leave Reminders (their ticks stay in Steady); deleting one in Reminders hides it for the day, and never
// deletes the event.

/// A row of calendar_events.
public struct SteadyEvent: Equatable, Sendable {
    public var id: Int64
    public var name: String
    public var startDate: String
    public var startTime: String  // "HH:mm:ss"
    public var endDate: String
    public var endTime: String
    public var rule: String?

    public init(id: Int64, name: String, startDate: String, startTime: String, endDate: String, endTime: String,
                rule: String? = nil) {
        self.id = id
        self.name = name
        self.startDate = startDate
        self.startTime = startTime
        self.endDate = endDate
        self.endTime = endTime
        self.rule = rule
    }
}

/// An event on one day.
public struct Occurrence: Equatable, Sendable {
    public var eventId: Int64
    public var date: String
    public var name: String
    public var time: String?  // "HH:mm" if it starts that day
    public var done: Bool

    public init(eventId: Int64, date: String, name: String, time: String?, done: Bool) {
        self.eventId = eventId
        self.date = date
        self.name = name
        self.time = time
        self.done = done
    }
}

public struct EventLink: Codable, Equatable, Sendable {
    public var eventId: Int64
    public var date: String
    public var reminderId: String
    public var lastDone: Bool

    public init(eventId: Int64, date: String, reminderId: String, lastDone: Bool) {
        self.eventId = eventId
        self.date = date
        self.reminderId = reminderId
        self.lastDone = lastDone
    }
}

public struct EventCheck: Equatable, Sendable {
    public var eventId: Int64
    public var date: String
    public var done: Bool

    public init(eventId: Int64, date: String, done: Bool) {
        self.eventId = eventId
        self.date = date
        self.done = done
    }
}

public struct EventPlan: Equatable, Sendable {
    public var links: [EventLink] = []
    /// Reminders that belong to events, so the task sync leaves them alone.
    public var claimed: Set<String> = []
    public var reminderChanges: [ReminderChange] = []
    public var newReminders: [Occurrence] = []
    public var deleteReminders: [String] = []
    public var checks: [EventCheck] = []
    /// "eventId|day" of events deleted in Reminders today: not put back until tomorrow.
    public var dismissed: [String] = []

    public var isEmpty: Bool {
        reminderChanges.isEmpty && newReminders.isEmpty && deleteReminders.isEmpty && checks.isEmpty
    }
}

/// The repeat rules (calendar_events.recurrence_rule), read like the website reads them (Front-end/src/lib/recurrence.js):
/// FREQ=DAILY|WEEKLY, INTERVAL, BYDAY, UNTIL (a last day), COUNT, X-SKIP (days left out).
public enum Recurrence {
    static let weekdays = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]

    /// Days since 1970-01-01, from "yyyy-MM-dd" (or "yyyyMMdd").
    public static func dayNumber(_ text: String) -> Int? {
        let digits = text.filter(\.isNumber)
        guard digits.count >= 8, let year = Int(digits.prefix(4)), let month = Int(digits.dropFirst(4).prefix(2)),
              let day = Int(digits.dropFirst(6).prefix(2)), (1...12).contains(month), (1...31).contains(day) else { return nil }
        // Days from civil (Howard Hinnant's algorithm).
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400
        let yearOfEra = y - era * 400
        let dayOfYear = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
        let dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear
        return era * 146_097 + dayOfEra - 719_468
    }

    /// 0 = Sunday, like JavaScript's getDay().
    static func weekday(_ dayNumber: Int) -> Int { ((dayNumber % 7) + 11) % 7 }

    public static func happens(first: String, rule: String, on day: String) -> Bool {
        guard let start = dayNumber(first), let target = dayNumber(day), target >= start else { return false }
        var parts: [String: String] = [:]
        for part in rule.replacingOccurrences(of: "RRULE:", with: "").split(separator: ";") {
            let pair = part.split(separator: "=", maxSplits: 1).map(String.init)
            if pair.count == 2 { parts[pair[0]] = pair[1] }
        }
        guard let freq = parts["FREQ"], freq == "DAILY" || freq == "WEEKLY" else { return target == start }
        let interval = max(1, Int(parts["INTERVAL"] ?? "1") ?? 1)
        var days = (parts["BYDAY"] ?? "").split(separator: ",").compactMap { weekdays.firstIndex(of: String($0.suffix(2))) }
        if days.isEmpty { days = [weekday(start)] }
        if let until = parts["UNTIL"].flatMap(dayNumber), target > until { return false }
        let skip = Set((parts["X-SKIP"] ?? "").split(separator: ",").compactMap { dayNumber(String($0)) })
        let weekStart = start - (weekday(start) + 6) % 7  // weeks count from Monday
        func hit(_ d: Int) -> Bool {
            freq == "DAILY" ? (d - start) % interval == 0 : days.contains(weekday(d)) && ((d - weekStart) / 7) % interval == 0
        }
        guard hit(target), !skip.contains(target) else { return false }
        if let count = parts["COUNT"].flatMap({ Int($0) }) {  // a skipped day still counts, as on the website
            return (start..<target).filter(hit).count < count
        }
        return true
    }

    /// The day's events, as the day's to-do list shows them: repeating ones that happen that day, one-off ones that
    /// start that day or are still going on (a trip over several days), earliest first.
    public static func occurrences(_ events: [SteadyEvent], checked: Set<Int64>, on day: String) -> [Occurrence] {
        events.compactMap { event -> Occurrence? in
            let time = String(event.startTime.prefix(5))
            if let rule = event.rule, !rule.isEmpty {
                guard happens(first: event.startDate, rule: rule, on: day) else { return nil }
                return Occurrence(eventId: event.id, date: day, name: event.name, time: time, done: checked.contains(event.id))
            }
            if event.startDate == day {
                return Occurrence(eventId: event.id, date: day, name: event.name, time: time, done: checked.contains(event.id))
            }
            let endsAtMidnight = event.endDate == day && event.endTime.hasPrefix("00:00")
            if event.startDate < day && event.endDate >= day && !endsAtMidnight {
                return Occurrence(eventId: event.id, date: day, name: event.name, time: nil, done: checked.contains(event.id))
            }
            return nil
        }
        .sorted { ($0.time ?? "00:00", $0.name) < ($1.time ?? "00:00", $1.name) }
    }
}

public enum EventPlanner {
    /// - taskReminders: reminders linked to tasks (never taken for an event).
    public static func plan(occurrences: [Occurrence], reminders: [Reminder], links: [EventLink], dismissed: [String],
                            taskReminders: Set<String>, today: String) -> EventPlan {
        var plan = EventPlan()
        var byKey: [String: Occurrence] = [:]
        for occurrence in occurrences { byKey[key(occurrence.eventId, occurrence.date)] = occurrence }
        var reminderById: [String: Reminder] = [:]
        for reminder in reminders { reminderById[reminder.id] = reminder }
        var shown = Set<String>()
        var hidden = Set(dismissed.filter { $0.hasSuffix("|\(today)") })  // yesterday's are forgotten

        for link in links {
            let reminder = reminderById[link.reminderId]
            if let reminder { plan.claimed.insert(reminder.id) }
            let k = key(link.eventId, link.date)
            guard link.date == today, let occurrence = byKey[k] else {  // another day's, or not on today any more
                if let reminder { plan.deleteReminders.append(reminder.id) }
                continue
            }
            guard let reminder else {  // deleted in Reminders: hidden for the rest of the day
                hidden.insert(k)
                continue
            }
            shown.insert(k)
            plan.links.append(merge(link.lastDone, occurrence, reminder, into: &plan))
        }

        // A reminder with the name of one of today's events is that event's (made by hand, or the saved links were lost).
        var free: [String: [Reminder]] = [:]
        for reminder in reminders where !plan.claimed.contains(reminder.id) && !taskReminders.contains(reminder.id)
            && (reminder.date ?? today) == today {
            free[normalized(reminder.title), default: []].append(reminder)
        }
        for occurrence in occurrences {
            let k = key(occurrence.eventId, occurrence.date)
            if shown.contains(k) || hidden.contains(k) { continue }
            if var same = free[normalized(occurrence.name)], !same.isEmpty {
                let reminder = same.removeFirst()
                free[normalized(occurrence.name)] = same
                plan.claimed.insert(reminder.id)
                plan.links.append(merge(occurrence.done && reminder.done, occurrence, reminder, into: &plan))
            } else {
                plan.newReminders.append(occurrence)
            }
        }
        plan.dismissed = hidden.sorted()
        return plan
    }

    static func merge(_ lastDone: Bool, _ occurrence: Occurrence, _ reminder: Reminder, into plan: inout EventPlan) -> EventLink {
        let done = occurrence.done != lastDone ? occurrence.done : reminder.done  // ticked in Steady first, else Reminders
        if occurrence.done != done { plan.checks.append(EventCheck(eventId: occurrence.eventId, date: occurrence.date, done: done)) }
        var change = ReminderChange(reminderId: reminder.id)
        if reminder.done != done { change.done = done }
        if reminder.title != occurrence.name { change.title = occurrence.name }
        if reminder.date != occurrence.date { change.date = occurrence.date }
        if let time = occurrence.time, reminder.time != time { change.time = time }
        if !change.isEmpty { plan.reminderChanges.append(change) }
        return EventLink(eventId: occurrence.eventId, date: occurrence.date, reminderId: reminder.id, lastDone: done)
    }

    public static func key(_ eventId: Int64, _ date: String) -> String { "\(eventId)|\(date)" }

    static func normalized(_ name: String) -> String { name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
}
