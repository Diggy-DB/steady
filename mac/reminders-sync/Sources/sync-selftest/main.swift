// Checks for the sync planner: both sides are simulated, each plan is applied the way the app applies it, and a
// second sync right after must have nothing to do. Run: swift run sync-selftest
import Foundation
import SyncCore

var failures = 0
func check(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> String = "") {
    print("\(ok ? "PASS" : "FAIL")  \(name)\(ok ? "" : "  (\(detail()))")")
    if !ok { failures += 1 }
}

let today = "2027-01-10"
let old = Date(timeIntervalSince1970: 1_000), newer = Date(timeIntervalSince1970: 2_000)

/// Both sides and the saved state, changed by applying plans like the app does.
struct World {
    var tasks: [SteadyTask]
    var reminders: [Reminder]
    var state = SyncState()
    var nextTask: Int64 = 100
    var nextReminder = 1

    mutating func sync(listIsNew: Bool = false) -> Plan {
        let plan = Planner.plan(tasks: tasks, reminders: reminders, state: state, today: today, listIsNew: listIsNew)
        var links = plan.links
        for change in plan.taskChanges {
            let i = tasks.firstIndex { $0.id == change.taskId }!
            if let name = change.name { tasks[i].name = name }
            if let date = change.date { tasks[i].date = date }
            if let status = change.status { tasks[i].status = status }
        }
        for change in plan.reminderChanges {
            let i = reminders.firstIndex { $0.id == change.reminderId }!
            if let title = change.title { reminders[i].title = title }
            if let date = change.date { reminders[i].date = date }
            if let done = change.done { reminders[i].done = done }
        }
        for new in plan.newTasks {
            nextTask += 1
            tasks.append(SteadyTask(id: nextTask, name: new.fields.name, date: new.fields.date,
                                    status: new.fields.done ? "COMPLETED" : "NOT_STARTED"))
            links.append(Link(taskId: nextTask, reminderId: new.reminderId, last: new.fields))
        }
        for new in plan.newReminders {
            nextReminder += 1
            let id = "r\(nextReminder)"
            reminders.append(Reminder(id: id, title: new.fields.name, date: new.fields.date, done: new.fields.done))
            links.append(Link(taskId: new.taskId, reminderId: id, last: new.fields))
        }
        tasks.removeAll { plan.deleteTasks.contains($0.id) }
        reminders.removeAll { plan.deleteReminders.contains($0.id) }
        state = SyncState(listId: "list", links: links)
        return plan
    }

    func task(_ name: String) -> SteadyTask? { tasks.first { $0.name == name } }
    func reminder(_ title: String) -> Reminder? { reminders.first { $0.title == title } }
    mutating func editTask(_ name: String, _ change: (inout SteadyTask) -> Void) {
        let i = tasks.firstIndex { $0.name == name }!
        change(&tasks[i])
    }
    mutating func editReminder(_ title: String, _ change: (inout Reminder) -> Void) {
        let i = reminders.firstIndex { $0.title == title }!
        change(&reminders[i])
    }
}

func settled(_ world: inout World, _ name: String) {
    let again = world.sync()
    check("\(name): a second sync has nothing to do", again.isEmpty, "\(again)")
}

// 1. First sync: this week's and later tasks get reminders, old ones don't; reminders become tasks.
do {
    var world = World(tasks: [SteadyTask(id: 1, name: "Essay draft", date: "2027-01-12", status: "NOT_STARTED"),
                              SteadyTask(id: 2, name: "Old homework", date: "2026-11-18", status: "NOT_STARTED"),
                              SteadyTask(id: 3, name: "Read ch. 4", date: "2027-01-08", status: "COMPLETED"),
                              SteadyTask(id: 4, name: "Old quiz", date: "2026-11-20", status: "COMPLETED")],
                      reminders: [Reminder(id: "a", title: "Buy printer ink", date: nil, done: false),
                                  Reminder(id: "b", title: "Call mom", date: "2027-01-11", done: true)])
    let plan = world.sync()
    check("tasks from the last 7 days on get reminders (done ones ticked), and unfinished ones however old",
          plan.newReminders.map(\.taskId) == [1, 2, 3] && world.reminder("Read ch. 4")?.done == true, "\(plan.newReminders)")
    check("a done task older than a week stays in Steady only", world.reminder("Old quiz") == nil)
    check("a reminder with no day becomes a task for today",
          world.task("Buy printer ink")?.date == today && world.task("Buy printer ink")?.status == "NOT_STARTED")
    check("a ticked reminder becomes a done task", world.task("Call mom")?.status == "COMPLETED")
    check("the reminder with no day keeps having none", world.reminder("Buy printer ink")?.date == nil)
    settled(&world, "first sync")
}

// 2. The same item on both sides already: paired, not doubled.
do {
    var world = World(tasks: [SteadyTask(id: 1, name: "Gym", date: "2027-01-10", status: "NOT_STARTED")],
                      reminders: [Reminder(id: "a", title: " gym ", date: "2027-01-10", done: true)])
    let plan = world.sync()
    check("same name and day: paired, nothing added", plan.newTasks.isEmpty && plan.newReminders.isEmpty
          && world.tasks.count == 1 && world.reminders.count == 1, "\(plan)")
    check("ticked on one side is ticked on both", world.tasks[0].status == "COMPLETED" && world.reminders[0].done)
    settled(&world, "pairing")
}

// 3. Ticks, names and days, both ways.
do {
    var world = World(tasks: [SteadyTask(id: 1, name: "Essay draft", date: "2027-01-12", status: "NOT_STARTED"),
                              SteadyTask(id: 2, name: "Lab report", date: "2027-01-13", status: "IN_PROGRESS")],
                      reminders: [])
    _ = world.sync()

    world.editReminder("Essay draft") { $0.done = true }
    var plan = world.sync()
    check("ticked in Reminders: done in Steady", world.task("Essay draft")?.status == "COMPLETED"
          && plan.taskChanges == [TaskChange(taskId: 1, status: "COMPLETED")], "\(plan.taskChanges)")
    settled(&world, "tick in Reminders")

    world.editTask("Essay draft") { $0.status = "NOT_STARTED" }
    plan = world.sync()
    check("unticked in Steady: unticked in Reminders", world.reminder("Essay draft")?.done == false
          && plan.reminderChanges == [ReminderChange(reminderId: world.reminder("Essay draft")!.id, done: false)])

    world.editTask("Lab report") { $0.status = "COMPLETED" }
    _ = world.sync()
    check("ticked in Steady: ticked in Reminders", world.reminder("Lab report")?.done == true)
    world.editReminder("Lab report") { $0.done = false }
    _ = world.sync()
    check("unticking a done task in Reminders makes it not started", world.task("Lab report")?.status == "NOT_STARTED")

    world.editTask("Lab report") { $0.status = "IN_PROGRESS" }
    plan = world.sync()
    check("in progress in Steady is still not ticked: nothing changes in Reminders", plan.isEmpty, "\(plan)")

    world.editReminder("Essay draft") { $0.title = "Essay final draft"; $0.date = "2027-01-14" }
    _ = world.sync()
    check("renamed and moved in Reminders: same in Steady", world.task("Essay final draft")?.date == "2027-01-14")
    world.editTask("Essay final draft") { $0.date = "2027-01-15" }
    _ = world.sync()
    check("moved in Steady: same in Reminders", world.reminder("Essay final draft")?.date == "2027-01-15")
    world.editReminder("Essay final draft") { $0.title = "   " }
    _ = world.sync()
    check("a reminder's name emptied: the task keeps its name, and the reminder gets it back",
          world.task("Essay final draft") != nil && world.reminder("Essay final draft") != nil)
    world.editReminder("Essay final draft") { $0.date = nil }
    plan = world.sync()
    check("a reminder's day removed: the task keeps its day", plan.taskChanges.isEmpty
          && world.task("Essay final draft")?.date == "2027-01-15", "\(plan)")
    settled(&world, "edits")
}

// 4. Both sides changed the tick: the newer edit wins.
do {
    var world = World(tasks: [SteadyTask(id: 1, name: "Quiz prep", date: "2027-01-11", status: "NOT_STARTED")], reminders: [])
    _ = world.sync()
    world.editTask("Quiz prep") { $0.status = "COMPLETED"; $0.name = "Quiz 2 prep"; $0.updatedAt = old }
    world.editReminder("Quiz prep") { $0.title = "Quiz prep (ch 3)"; $0.modifiedAt = newer }
    _ = world.sync()
    check("a different change on each side: both kept (tick from Steady)",
          world.reminder("Quiz prep (ch 3)")?.done == true && world.task("Quiz prep (ch 3)")?.status == "COMPLETED")
    check("the same thing changed on both sides: the newer edit (Reminders) wins", world.tasks[0].name == "Quiz prep (ch 3)")
    settled(&world, "conflict")
}

// 5. Deleting on one side deletes on the other, one at a time.
do {
    var world = World(tasks: (1...6).map { SteadyTask(id: Int64($0), name: "Task \($0)", date: "2027-01-11", status: "NOT_STARTED") },
                      reminders: [])
    _ = world.sync()
    world.reminders.removeAll { $0.title == "Task 1" }
    var plan = world.sync()
    check("a reminder deleted: its task is deleted", plan.deleteTasks == [1] && world.task("Task 1") == nil)
    world.tasks.removeAll { $0.name == "Task 2" }
    plan = world.sync()
    check("a task deleted: its reminder is deleted", plan.deleteReminders.count == 1 && world.reminder("Task 2") == nil)
    settled(&world, "deleting")
}

// 6. Many gone at once is a lost list or a sign-in problem: nothing is deleted.
do {
    var world = World(tasks: (1...12).map { SteadyTask(id: Int64($0), name: "Task \($0)", date: "2027-01-11", status: "NOT_STARTED") },
                      reminders: [])
    _ = world.sync()
    let reminders = world.reminders
    world.reminders = []
    var plan = world.sync()
    check("all reminders gone at once: no task deleted, they're put back", plan.deleteTasks.isEmpty
          && plan.newReminders.count == 12 && world.tasks.count == 12 && !plan.warnings.isEmpty, "\(plan.deleteTasks)")
    settled(&world, "reminders put back")

    let tasks = world.tasks
    world.tasks = []
    plan = world.sync()
    check("all tasks gone at once: no reminder deleted", plan.deleteReminders.isEmpty && world.reminders.count == 12
          && !plan.warnings.isEmpty)
    world.tasks = tasks
    plan = world.sync()
    check("and when they're back, the links still work", plan.isEmpty && world.state.links.count == 12, "\(plan)")
    _ = reminders
}

// 7. The list was deleted and made again: the tasks go back in, without doubles.
do {
    var world = World(tasks: [SteadyTask(id: 1, name: "Essay", date: "2027-01-12", status: "NOT_STARTED"),
                              SteadyTask(id: 2, name: "Lab", date: "2027-01-12", status: "NOT_STARTED")], reminders: [])
    _ = world.sync()
    world.reminders = [Reminder(id: "z", title: "Essay", date: "2027-01-12", done: false)]  // one was re-added by hand
    let plan = world.sync(listIsNew: true)
    check("a new list: nothing deleted, each task in it once", plan.deleteTasks.isEmpty && world.tasks.count == 2
          && world.reminders.count == 2 && plan.newReminders.map(\.taskId) == [2], "\(plan)")
    settled(&world, "new list")
}


// 8. Repeat rules, read like the website reads them.
do {
    let h = Recurrence.happens
    check("weekly on its days, from its first day", h("2027-01-05", "FREQ=WEEKLY;BYDAY=TU,TH", "2027-01-07")
          && !h("2027-01-05", "FREQ=WEEKLY;BYDAY=TU,TH", "2027-01-08") && !h("2027-01-05", "FREQ=WEEKLY;BYDAY=TU,TH", "2026-12-31"))
    check("through its last day (UNTIL), not after", h("2027-01-05", "FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20270114", "2027-01-14")
          && !h("2027-01-05", "FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20270114", "2027-01-19"))
    check("not on a skipped day (X-SKIP)", !h("2027-01-05", "FREQ=WEEKLY;BYDAY=TU;X-SKIP=20270112", "2027-01-12")
          && h("2027-01-05", "FREQ=WEEKLY;BYDAY=TU;X-SKIP=20270112", "2027-01-19"))
    check("every other week (INTERVAL=2)", !h("2027-01-04", "FREQ=WEEKLY;BYDAY=MO;INTERVAL=2", "2027-01-11")
          && h("2027-01-04", "FREQ=WEEKLY;BYDAY=MO;INTERVAL=2", "2027-01-18"))
    check("every 3 days (DAILY)", h("2027-01-01", "FREQ=DAILY;INTERVAL=3", "2027-01-04") && !h("2027-01-01", "FREQ=DAILY;INTERVAL=3", "2027-01-05"))
    check("a number of times (COUNT)", h("2027-01-04", "FREQ=WEEKLY;BYDAY=MO;COUNT=2", "2027-01-11")
          && !h("2027-01-04", "FREQ=WEEKLY;BYDAY=MO;COUNT=2", "2027-01-18"))
    check("weekly with no days: the first day's weekday", h("2027-01-06", "FREQ=WEEKLY", "2027-01-13") && !h("2027-01-06", "FREQ=WEEKLY", "2027-01-14"))
    check("a rule it can't follow: the first day only", h("2027-01-06", "FREQ=MONTHLY", "2027-01-06") && !h("2027-01-06", "FREQ=MONTHLY", "2027-02-06"))
}

// 9. Today's events in Reminders: added at their times, ticked both ways, following Steady, gone the next day.
struct EventWorld {
    var events: [SteadyEvent]
    var checks: Set<String> = []  // "eventId|day"
    var reminders: [Reminder] = []
    var links: [EventLink] = []
    var dismissed: [String] = []
    var today = "2027-01-10"  // a Sunday
    var next = 0

    var occurrences: [Occurrence] {
        Recurrence.occurrences(events, checked: Set(checks.filter { $0.hasSuffix("|\(today)") }
            .compactMap { Int64($0.split(separator: "|")[0]) }), on: today)
    }

    mutating func sync() -> EventPlan {
        let plan = EventPlanner.plan(occurrences: occurrences, reminders: reminders, links: links, dismissed: dismissed,
                                     taskReminders: [], today: today)
        for c in plan.checks {
            if c.done { checks.insert("\(c.eventId)|\(c.date)") } else { checks.remove("\(c.eventId)|\(c.date)") }
        }
        for change in plan.reminderChanges {
            let i = reminders.firstIndex { $0.id == change.reminderId }!
            if let title = change.title { reminders[i].title = title }
            if let date = change.date { reminders[i].date = date }
            if let time = change.time { reminders[i].time = time }
            if let done = change.done { reminders[i].done = done }
        }
        var newLinks = plan.links
        for o in plan.newReminders {
            next += 1
            reminders.append(Reminder(id: "e\(next)", title: o.name, date: o.date, done: o.done, time: o.time))
            newLinks.append(EventLink(eventId: o.eventId, date: o.date, reminderId: "e\(next)", lastDone: o.done))
        }
        reminders.removeAll { plan.deleteReminders.contains($0.id) }
        links = newLinks
        dismissed = plan.dismissed
        return plan
    }

    func reminder(_ title: String) -> Reminder? { reminders.first { $0.title == title } }
    mutating func edit(_ title: String, _ change: (inout Reminder) -> Void) { change(&reminders[reminders.firstIndex { $0.title == title }!]) }
}

do {
    let events = [
        SteadyEvent(id: 1, name: "Cook lunch", startDate: "2027-01-04", startTime: "10:30:00", endDate: "2027-01-04", endTime: "11:30:00",
                    rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU"),
        SteadyEvent(id: 2, name: "Weekly review", startDate: "2026-12-27", startTime: "19:40:00", endDate: "2026-12-27", endTime: "20:00:00",
                    rule: "FREQ=WEEKLY;BYDAY=SU"),
        SteadyEvent(id: 3, name: "Workout", startDate: "2027-01-04", startTime: "13:00:00", endDate: "2027-01-04", endTime: "15:00:00",
                    rule: "FREQ=WEEKLY;BYDAY=MO"),
        SteadyEvent(id: 4, name: "Gym", startDate: "2027-01-10", startTime: "13:00:00", endDate: "2027-01-10", endTime: "14:00:00"),
        SteadyEvent(id: 5, name: "Trip", startDate: "2027-01-09", startTime: "09:00:00", endDate: "2027-01-11", endTime: "18:00:00"),
        SteadyEvent(id: 6, name: "Old class", startDate: "2026-12-06", startTime: "09:00:00", endDate: "2026-12-06", endTime: "10:00:00",
                    rule: "FREQ=WEEKLY;BYDAY=SU;UNTIL=20270103"),
        SteadyEvent(id: 7, name: "Skipped", startDate: "2026-12-06", startTime: "09:00:00", endDate: "2026-12-06", endTime: "10:00:00",
                    rule: "FREQ=WEEKLY;BYDAY=SU;X-SKIP=20270110"),
    ]
    var world = EventWorld(events: events)
    // A reminder made by hand with an event's name is that event's, not a new task.
    world.reminders = [Reminder(id: "mine", title: "cook lunch", date: nil, done: false)]
    var plan = world.sync()
    check("today's events, earliest first (a trip going on has no time)",
          world.occurrences.map(\.name) == ["Trip", "Cook lunch", "Gym", "Weekly review"], "\(world.occurrences.map(\.name))")
    check("each gets a reminder at its time; one made by hand is taken over, not doubled",
          plan.newReminders.map(\.name) == ["Trip", "Gym", "Weekly review"] && world.reminder("Gym")?.time == "13:00"
          && world.reminder("Cook lunch")?.time == "10:30" && world.reminder("Cook lunch")?.date == "2027-01-10"
          && world.reminders.count == 4 && plan.claimed.contains("mine"), "\(world.reminders)")
    plan = world.sync()
    check("events: a second sync has nothing to do", plan.isEmpty, "\(plan)")
    let tasks = Planner.plan(tasks: [], reminders: world.reminders.filter { !plan.claimed.contains($0.id) },
                             state: SyncState(), today: world.today)
    check("an event's reminder never becomes a task", plan.claimed.count == 4 && tasks.newTasks.isEmpty, "\(plan.claimed)")

    world.edit("Gym") { $0.done = true }
    plan = world.sync()
    check("ticked in Reminders: ticked in Steady's to-do list for today", world.checks.contains("4|2027-01-10")
          && plan.checks == [EventCheck(eventId: 4, date: "2027-01-10", done: true)])
    world.checks.insert("1|2027-01-10")
    _ = world.sync()
    check("ticked in Steady: ticked in Reminders", world.reminder("cook lunch")?.done == true || world.reminder("Cook lunch")?.done == true)
    world.checks.remove("4|2027-01-10")
    _ = world.sync()
    check("unticked in Steady: unticked in Reminders", world.reminder("Gym")?.done == false)

    world.events[1].name = "Weekly review + plan"
    world.events[1].startTime = "19:30:00"
    world.edit("Trip") { $0.title = "Trip!" }
    _ = world.sync()
    check("renamed or moved in Steady: the reminder follows", world.reminder("Weekly review + plan")?.time == "19:30")
    check("renamed in Reminders: back to the event's name (events change in Steady)", world.reminder("Trip") != nil)
    plan = world.sync()
    check("events after edits: a second sync has nothing to do", plan.isEmpty, "\(plan)")

    world.reminders.removeAll { $0.title == "Gym" }
    plan = world.sync()
    check("deleted in Reminders: hidden for today, the event and its tick untouched", plan.newReminders.isEmpty
          && plan.checks.isEmpty && world.dismissed == ["4|2027-01-10"])
    plan = world.sync()
    check("and not put back later that day", plan.isEmpty && world.reminder("Gym") == nil, "\(plan)")

    world.today = "2027-01-11"
    plan = world.sync()
    check("the next day: yesterday's leave Reminders and today's come in",
          plan.deleteReminders.count == 3 && Set(world.reminders.map(\.title)) == ["Trip", "Cook lunch", "Workout"]
          && world.reminders.allSatisfy { $0.date == "2027-01-11" }, "\(world.reminders.map(\.title))")
    check("yesterday's ticks stay in Steady", world.checks.contains("1|2027-01-10") && world.dismissed.isEmpty)

    world.events[2].rule = "FREQ=WEEKLY;BYDAY=MO;X-SKIP=20270111"
    plan = world.sync()
    check("an event that's no longer on today: its reminder goes", world.reminder("Workout") == nil && plan.deleteReminders.count == 1)
    plan = world.sync()
    check("events next day: a second sync has nothing to do", plan.isEmpty, "\(plan)")
}

// 10. A state file from before events were synced still loads (its task links matter).
do {
    let old = #"{"listId": "list", "links": [{"taskId": 1, "reminderId": "r", "last": {"name": "A", "date": "2027-01-10", "done": false}}]}"#
    let state = try? JSONDecoder().decode(SyncState.self, from: Data(old.utf8))
    check("an older state file still loads", state?.links.count == 1 && state?.eventLinks == [] && state?.dismissed == [])
}

check("days are added across months and years", Planner.addDays("2027-01-03", -7) == "2026-12-27"
      && Planner.addDays("2028-02-28", 1) == "2028-02-29")

print(failures == 0 ? "All sync checks passed" : "\(failures) sync checks failed")
exit(failures == 0 ? 0 : 1)
