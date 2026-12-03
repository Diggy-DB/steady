"""Weekly goals that repeat ("Gym 3 times a week, an hour each") and "Plan my week".

The goals are saved once (weekly_goals, in Settings). "Plan my week" then plans the week in code, with the same tools
the chat uses but without the model: each goal through plan_sessions (which counts what's already booked, so pressing
it twice adds nothing), and each task due this week that says how long it takes ("About 3 hours of work") through
plan_work, unless that task already has blocks this week. Everything comes back as suggestions to accept.

From Sunday 6 PM on, "this week" is the coming week.
"""

from datetime import datetime, time, timedelta

from ai.planning import key_words, plan_sessions, plan_work, task_hours, user_timezone
from ai.schedule import ToolContext, ToolError, format_day

PLAN_NEXT_WEEK_FROM = time(18, 0)  # on Sunday evening, "plan my week" means the coming week


def week_to_plan(now: datetime) -> datetime:
    """The Monday (midnight, local) of the week to plan."""
    day = now.date()
    if day.weekday() == 6 and now.time() >= PLAN_NEXT_WEEK_FROM:
        day += timedelta(days=1)
    monday = day - timedelta(days=day.weekday())
    return datetime.combine(monday, time.min, tzinfo=now.tzinfo)


def has_blocks(ctx: ToolContext, task: dict, start: datetime, end: datetime) -> bool:
    """Whether the week already has events or pending suggestions for this task ('Work on CSE 232 project')."""
    words = key_words(task["name"])
    named = [e["name"] for e in ctx.store.events(ctx.user_id, start, end)]
    named += [s["proposed_change"]["name"] for s in ctx.store.suggestions(ctx.user_id, status="PENDING")
              if s["type"] == "CREATE_EVENT"]
    return any(len(words & key_words(n)) >= 2 and (words <= key_words(n) or key_words(n) <= words) for n in named)


def plan_week(ctx: ToolContext) -> dict:
    tz = user_timezone(ctx)
    now = ctx.now.astimezone(tz)
    monday = week_to_plan(now)
    sunday = (monday + timedelta(days=6)).date()
    goals, work = [], []
    for goal in ctx.store.weekly_goals(ctx.user_id):
        try:
            result = plan_sessions(ctx, goal["activity"], goal["times"], goal["minutes"], goal.get("days") or "any",
                                   week_of=monday.date().isoformat())
            goals.append({"goal": goal["activity"], "suggested": result["suggested"], "note": result["note"]})
        except ToolError as error:
            goals.append({"goal": goal["activity"], "suggested": [], "note": str(error)})
    first_day = max(now.date(), monday.date())
    for task in ctx.store.tasks(ctx.user_id, first_day, sunday):
        hours = task_hours(task)
        if task["status"] == "COMPLETED" or hours is None or has_blocks(ctx, task, monday, monday + timedelta(days=7)):
            continue
        try:
            result = plan_work(ctx, task["name"], hours, f"{task['due']} 23:59")
            work.append({"task": task["name"], "suggested": result["suggested"], "note": result["note"]})
        except ToolError as error:
            work.append({"task": task["name"], "suggested": [], "note": str(error)})
    made = sum(len(g["suggested"]) for g in goals) + sum(len(w["suggested"]) for w in work)
    week = f"{format_day(monday)} – {format_day(monday + timedelta(days=6))}"
    if made:
        summary = f"Suggested {made} block(s) for {week}. Review them in Suggestions: nothing changes until you accept."
    elif goals or work:
        summary = f"{week} is already planned: your goals are met and your work has time set aside."
    else:
        summary = "Add weekly goals in Settings, or tasks that say how long they take, and I'll plan them."
    return {"week": week, "goals": goals, "work": work, "suggested": made, "summary": summary}
