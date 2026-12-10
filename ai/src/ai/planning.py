"""Planning tools: find free time, and propose changes that the user must accept.

The model never changes the calendar. The propose_* tools only store a PENDING
suggestion, and only after the same checks the backend will repeat when the
user taps Accept: the event exists and belongs to the user, it may be changed,
the new time isn't already over, and it doesn't overlap anything.

Suggestions can build on each other: if a pending suggestion moves an event,
its old time counts as free, and anything proposed in that time records the
move in `depends_on` (it only works if the user accepts the move too).
"""

import re
from datetime import date, datetime, time, timedelta

from dateutil import parser as date_parser
from zoneinfo import ZoneInfo

from ai.recurrence import last_day, occurrences
from ai.schedule import (  # noqa: F401 (DAY_START is also read from here by other modules)
    DAY_END, DAY_START, MAX_DAYS, ToolContext, ToolError, duration_text, format_day, format_time, get_schedule,
    overlaps, parse_day, real_length, shown_name, too_many_days,
)

SLOT_STEP = 15  # minutes: free time starts on a quarter hour


def user_timezone(ctx: ToolContext) -> ZoneInfo:
    return ZoneInfo(ctx.store.user(ctx.user_id)["timezone"])


def parse_local(value: str, name: str, tz: ZoneInfo, now: datetime | None = None) -> datetime:
    """Read "YYYY-MM-DD HH:MM" as a time in the user's time zone. With `now`, also looser forms that include a time,
    like "Friday, March 12 23:59" or "2026-10-13 8:00" (the 4B wrote both; each cost a round), in now's year."""
    try:
        moment = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        moment = loose_time(value, now)
        if moment is None:
            raise ToolError(f"{name} must look like 2026-10-07 14:30, not {value!r}") from None
    return moment.replace(tzinfo=tz) if moment.tzinfo is None else moment.astimezone(tz)


def loose_time(value, now: datetime | None) -> datetime | None:
    if now is None or not isinstance(value, str) or not re.search(r"\d:\d\d", value):
        return None
    try:
        return date_parser.parse(value, default=datetime(now.year, now.month, now.day))
    except (ValueError, OverflowError):
        return None


def describe_range(start: datetime, end: datetime) -> str:
    if end.date() != start.date() and not (end.date() == start.date() + timedelta(days=1) and end.time() == time.min):
        return f"{format_day(start)}, {format_time(start)} – {format_day(end)}, {format_time(end)}"
    return f"{format_day(start)}, {format_time(start)} – {format_time(end)}"


def round_up(moment: datetime) -> datetime:
    """The next quarter hour at or after `moment` (6:30 stays 6:30, 6:37 becomes 6:45)."""
    if moment.second or moment.microsecond:
        moment = moment.replace(second=0, microsecond=0) + timedelta(minutes=1)
    return moment + timedelta(minutes=-moment.minute % SLOT_STEP)


def pending_moves(ctx: ToolContext) -> dict[str, str]:
    """Event id -> id of the pending suggestion that moves it."""
    return {
        s["target_id"]: s["suggestion_id"]
        for s in ctx.store.suggestions(ctx.user_id, status="PENDING")
        if s["type"] == "MOVE_EVENT"
    }


def pending_deletes(ctx: ToolContext) -> dict[tuple[str, str], str]:
    """(what, id) -> id of the pending suggestion that deletes it, e.g. ("event", "e2") -> "s3"."""
    return {
        (s["proposed_change"]["what"], s["proposed_change"]["id"]): s["suggestion_id"]
        for s in ctx.store.suggestions(ctx.user_id, status="PENDING")
        if s["type"] in DELETE_TYPES.values()
    }


def busy(
    ctx: ToolContext,
    start: datetime,
    end: datetime,
    ignore_event_id: str | None = None,
    ignore_suggestion_id: str | None = None,
) -> list[tuple]:
    """Everything taking up time between start and end, as (start, end, label), earliest first.

    Pending suggestions count as busy, so proposals in one plan can't overlap each other.
    An event with a pending move is counted at its new time, not its old one.
    """
    tz = user_timezone(ctx)
    moving = pending_moves(ctx)
    taken = []
    for e in ctx.store.events(ctx.user_id, start, end):
        if e["event_id"] != ignore_event_id and e["event_id"] not in moving:
            e_start = datetime.fromisoformat(e["start"]).astimezone(tz)
            e_end = datetime.fromisoformat(e["end"]).astimezone(tz)
            taken.append((e_start, e_end, e["name"]))
    for s in ctx.store.suggestions(ctx.user_id, status="PENDING"):
        # Only new and moved events take time (tasks, deletes and journal notes don't). An event with a
        # pending delete still counts as busy until the user accepts the delete.
        if s["suggestion_id"] == ignore_suggestion_id or s["type"] not in ("CREATE_EVENT", "MOVE_EVENT"):
            continue
        for o in occurrences(s["proposed_change"], start, end, tz):  # a weekly class, each week
            o_start = datetime.fromisoformat(o["start"]).astimezone(tz)
            o_end = datetime.fromisoformat(o["end"]).astimezone(tz)
            taken.append((o_start, o_end, f"your pending suggestion {s['suggestion_id']}"))
    return sorted(taken)


def freed_by(ctx: ToolContext, start: datetime, end: datetime) -> list[str]:
    """Ids of pending moves whose event's OLD time overlaps [start, end): the new proposal depends on them."""
    moving = pending_moves(ctx)
    return [
        moving[e["event_id"]]
        for e in ctx.store.events(ctx.user_id, start, end)
        if e["event_id"] in moving
    ]


def check_time(
    ctx: ToolContext,
    start: datetime,
    end: datetime,
    ignore_event_id: str | None = None,
    ignore_suggestion_id: str | None = None,
) -> list[str]:
    """Raise ToolError unless [start, end) is free and in the future. Returns the suggestions it depends on.

    The same check must run again when the user accepts, because the calendar may have changed since.
    """
    if end <= start:
        raise ToolError("the end time must be after the start time")
    now = ctx.now.astimezone(start.tzinfo)
    if start < now:
        raise ToolError(f"{describe_range(start, end)} has already started; it is now {format_time(now)} on {format_day(now)}")
    clashes = [
        f"{name} ({describe_range(s, e)})"
        for s, e, name in busy(ctx, start, end, ignore_event_id, ignore_suggestion_id)
    ]
    if clashes:
        raise ToolError(f"{describe_range(start, end)} overlaps " + "; ".join(clashes) + ". Use find_free_slots to pick a free time.")
    return freed_by(ctx, start, end)


FIND_FREE_SLOTS_TOOL = {
    "type": "function",
    "function": {
        "name": "find_free_slots",
        "description": (
            "Find free blocks of at least `minutes` between two dates (inclusive), 8 AM to 10 PM, never in the past. "
            "Returns free times per day as 'HH:MM-HH:MM' (24-hour) with each day's total, and the total free time. "
            "To propose, combine the date and a time, e.g. start '2026-10-07 12:00'."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "start_date": {"type": "string", "description": "First day, YYYY-MM-DD"},
                "end_date": {"type": "string", "description": "Last day, YYYY-MM-DD"},
                "minutes": {"type": "integer", "description": "Shortest useful block, in minutes"},
            },
            "required": ["start_date", "end_date", "minutes"],
        },
    },
}


def free_gaps(ctx: ToolContext, day: date, need: timedelta, until: time = DAY_END) -> list[tuple[datetime, datetime]]:
    """Free (start, end) gaps of at least `need` on one day, between DAY_START and `until` (DAY_END), not in the past."""
    tz = user_timezone(ctx)
    window_start = max(datetime.combine(day, DAY_START, tzinfo=tz), round_up(ctx.now.astimezone(tz)))
    window_end = datetime.combine(day, until, tzinfo=tz)
    if window_start >= window_end:
        return []
    # Walk through the busy times in order; every gap between them is free.
    cursor = window_start
    gaps = []
    for b_start, b_end, _ in busy(ctx, window_start, window_end):
        gaps.append((cursor, b_start))
        cursor = max(cursor, b_end)
    gaps.append((cursor, window_end))
    return [(start, end) for start, end in gaps if end - start >= need]


def find_free_slots(ctx: ToolContext, start_date: str, end_date: str, minutes: int) -> dict:
    first_day = parse_day(start_date, "start_date")
    last_day = parse_day(end_date, "end_date")
    if last_day < first_day:
        raise ToolError("end_date is before start_date")
    if (last_day - first_day).days >= MAX_DAYS:
        raise ToolError(too_many_days(first_day))
    if not isinstance(minutes, int) or not 15 <= minutes <= 12 * 60:
        raise ToolError("minutes must be a whole number from 15 to 720")

    days = []
    total = timedelta()
    day = first_day
    while day <= last_day:
        gaps = free_gaps(ctx, day, timedelta(minutes=minutes))
        if gaps:  # days with no free time are left out, to keep the result short
            free = sum((e - s for s, e in gaps), timedelta())
            total += free
            days.append({"date": day.isoformat(), "day": format_day(day), "free": [f"{s:%H:%M}-{e:%H:%M}" for s, e in gaps],
                         "free_total": duration_text(free)})
        day += timedelta(days=1)
    now = ctx.now.astimezone(user_timezone(ctx))
    result = {"now": f"{now:%Y-%m-%d %H:%M}", "minutes": minutes, "days": days, "total_free": duration_text(total)}
    if first_day <= now.date() <= last_day and not free_gaps(ctx, now.date(), timedelta(minutes=15)):
        day_end = datetime.combine(now.date(), DAY_END, tzinfo=now.tzinfo)
        if day_end - now < timedelta(minutes=30):
            # At 11 PM "tonight" has no free time left; the 4B answered "yes, you can still go swimming tonight".
            result["note"] = (f"It's {format_time(now)}: too late for anything more today (Steady plans "
                              f"{format_time(datetime.combine(now.date(), DAY_START))} to {format_time(day_end)}). If "
                              "the user asked about today or tonight, tell them it's too late today and offer tomorrow.")
        else:
            result["note"] = f"Today is fully booked until {format_time(day_end)}: no free time left today."
    return result


# Words that say nothing about what an event is ("Work on ...", "... session").
GENERIC_WORDS = {"a", "an", "and", "block", "event", "for", "my", "of", "on", "session", "sessions", "the", "time", "to", "work"}


def key_words(name: str) -> set[str]:
    words = {w.strip(".,:;!?()").lower() for w in name.split()}
    return {w for w in words if w and w not in GENERIC_WORDS}


def similar_this_week(ctx: ToolContext, name: str, start: datetime) -> list[str]:
    """Events (not over yet) and pending suggestions in the same Monday-Sunday week with a similar name.

    Small models forget to count what's already planned ("gym 3 times" when one gym session
    exists), so the propose tool tells them right when it matters.
    """
    words = key_words(name)
    if not words:
        return []
    tz = start.tzinfo
    monday = datetime.combine((start - timedelta(days=start.weekday())).date(), time.min, tzinfo=tz)
    week_end = monday + timedelta(days=7)
    found = [
        f"{e['name']} ({describe_range(datetime.fromisoformat(e['start']).astimezone(tz), datetime.fromisoformat(e['end']).astimezone(tz))})"
        for e in ctx.store.events(ctx.user_id, monday, week_end)
        if key_words(e["name"]) & words and datetime.fromisoformat(e["end"]) > ctx.now
    ]
    for s in ctx.store.suggestions(ctx.user_id, status="PENDING"):
        change = s["proposed_change"]
        if s["type"] != "CREATE_EVENT":
            continue
        s_start = datetime.fromisoformat(change["start"]).astimezone(tz)
        if monday <= s_start < week_end and key_words(change["name"]) & words:
            s_end = datetime.fromisoformat(change["end"]).astimezone(tz)
            found.append(f"your pending suggestion {s['suggestion_id']}: {change['name']} ({describe_range(s_start, s_end)})")
    return found


EARLIEST, LATEST = time(7, 0), time(23, 0)  # suggested times stay inside these unless the user asks otherwise
CLOCK_TIME = re.compile(r"\b(\d{1,2})(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)|\b(\d{1,2}):\d{2}\b|\bmidnight\b", re.IGNORECASE)
# Late is fine when the user asks for it, or when a deadline tonight needs it ("absolutely needed").
LATE_WORDS = re.compile(r"\b(?:late at night|late night|all[- ]nighter|overnight|early morning|before sunrise|"
                        r"due tonight|due at midnight|due by midnight|tonight at midnight)\b", re.IGNORECASE)
# "I don't prefer studying after 11pm", "not past 10", "avoid late nights": a time they DON'T want.
NOT_WANTED = re.compile(r"\b(?:don'?t|do not|not|never|avoid|rather not|prefer not|no)\b[^.!?]{0,40}"
                        r"\b(?:after|past|later than|late|before|earlier than|early)\b", re.IGNORECASE)


def asked_for_odd_hours(text: str) -> bool:
    """True if the user asked for a time before 7 AM or from 11 PM on ("at 11:30 pm", "6am", "midnight", "late
    at night"), and didn't say they don't want one ("I don't prefer studying after 11pm")."""
    if NOT_WANTED.search(text):
        return False
    if LATE_WORDS.search(text):
        return True
    for match in CLOCK_TIME.finditer(text):
        if match.group(0).lower() == "midnight":
            return True
        hour = int(match.group(1) or match.group(3))
        if match.group(2):  # 12-hour: "11 pm" -> 23
            hour = hour % 12 + (12 if match.group(2).lower().startswith("p") else 0)
        if hour < EARLIEST.hour or hour >= LATEST.hour:
            return True
    return False


def check_hours(ctx: ToolContext, start: datetime, end: datetime) -> None:
    """Refuse very late or very early times the user didn't ask for. The 4B suggested 11 PM-midnight study
    sessions every night for someone who "works best at night"."""
    if start.time() >= EARLIEST and (end.date() == start.date() and end.time() <= LATEST):
        return
    if ctx.asked is not None and asked_for_odd_hours(ctx.asked):
        return
    if end.date() > start.date() and end - start > timedelta(hours=8):
        # Dec 8: the 4B wrote start "2026-10-03 15:00", end "2026-10-04 09:00" for a one-hour block, was told
        # "3:00 PM – 9:00 AM is very late at night", and sent it again until it ran out of rounds (3 of 5 failures).
        same_day = datetime.combine(start.date(), end.time(), tzinfo=start.tzinfo)
        hint = f" Did you mean end '{same_day:%Y-%m-%d %H:%M}'?" if same_day > start else ""
        raise ToolError(f"the end ({end:%Y-%m-%d %H:%M}) is on a later day than the start ({start:%Y-%m-%d %H:%M}), "
                        f"so this would last {duration_text(end - start)}. An event ends on the day it starts.{hint}")
    raise ToolError(f"{describe_range(start, end)} is very late at night or very early. Suggest times between "
                    "7 AM and 11 PM (find_free_slots lists them) unless the user asks for a late or early time")


def dependency_note(depends_on: list[str]) -> str:
    if not depends_on:
        return ""
    return f" It only works if the user also accepts {', '.join(depends_on)}, which frees this time."


PROPOSE_NEW_EVENT_TOOL = {
    "type": "function",
    "function": {
        "name": "propose_new_event",
        "description": (
            "Suggest adding an event to the user's calendar, such as a block of time to work on a task. "
            "Nothing changes until the user accepts. Fails if the time is already over or overlaps something."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Event name, e.g. 'Work on MTH 133 problem set'"},
                "start": {"type": "string", "description": "YYYY-MM-DD HH:MM (24-hour, user's time zone)"},
                "end": {"type": "string", "description": "YYYY-MM-DD HH:MM (24-hour, user's time zone)"},
                "reason": {"type": "string", "description": "One short sentence shown to the user"},
            },
            "required": ["name", "start", "end", "reason"],
        },
    },
}


def already_planned(ctx: ToolContext, name: str) -> tuple[str, list[str]] | None:
    """(tool, suggestion ids) if plan_sessions or plan_work already handled `name` in this answer."""
    for words, tool, ids in ctx.planned:
        if tool == "plan_sessions" and activity_words(name) & words:
            return tool, ids
        mine = key_words(name)  # "Work on CSE 331 review" -> {"cse", "331", "review"}
        if tool == "plan_work" and mine and (mine == words or (len(mine & words) >= 2 and (mine <= words or words <= mine))):
            return tool, ids
    return None


def propose_new_event(ctx: ToolContext, name: str, start: str, end: str, reason: str) -> dict:
    if not isinstance(name, str) or not name.strip():
        raise ToolError("name can't be empty")
    handled = already_planned(ctx, name)
    if handled:
        tool, ids = handled
        made = f"already created {', '.join(ids)}" if ids else "found nothing more was needed"
        raise ToolError(f"{tool} {made} for '{name.strip()}' in this answer, and the user sees those as cards. Don't "
                        "propose more of it: tell the user what was suggested")
    tz = user_timezone(ctx)
    start_at = parse_local(start, "start", tz, ctx.now)
    end_at = parse_local(end, "end", tz, ctx.now)
    check_hours(ctx, start_at, end_at)
    depends_on = checked_for_model(ctx, start_at, end_at)
    similar = similar_this_week(ctx, name, start_at)  # before adding, so it doesn't list itself

    suggestion = ctx.store.add_suggestion(
        ctx.user_id,
        {
            "type": "CREATE_EVENT",
            "target_id": None,
            "description": reason,
            "proposed_change": {"name": name.strip(), "start": start_at.isoformat(), "end": end_at.isoformat()},
            "depends_on": depends_on,
            "created_at": ctx.now.isoformat(),
            "expires_at": start_at.isoformat(),  # once it would have started, it's no use
        },
    )
    return {
        "suggestion_id": suggestion["suggestion_id"],
        "status": "PENDING",
        "summary": f"Suggested new event '{name.strip()}' on {describe_range(start_at, end_at)}. "
        "Nothing changes until the user accepts it." + dependency_note(depends_on) + similar_note(similar),
    }


def similar_note(similar: list[str]) -> str:
    if not similar:
        return ""
    return (
        " Already planned this week with a similar name: " + "; ".join(similar)
        + ". Count these toward the user's goal before suggesting more."
    )



# ---- Planning several blocks at once (Nov 18). The 4B lost count on weekly goals ("gym 3 times" when one is
# booked), put work after its deadline, and didn't say when hours don't fit: 57% of its eval failures. These two
# tools do the counting and the arithmetic in code; the model only reads the request into arguments.

LEAD = timedelta(minutes=30)  # a planned block starts at least this long from now
MAX_BLOCK = timedelta(hours=2)
MIN_BLOCK = timedelta(minutes=30)
BREAK = timedelta(minutes=15)  # between two blocks planned in the same free time
MAX_SESSION_MINUTES = 240

# Words for the same activity, so "work out twice" counts the Gym sessions already booked.
SAME_ACTIVITY = (
    {"gym", "workout", "workouts", "exercise", "exercising", "lift", "lifting", "weights", "fitness", "training"},
    {"run", "runs", "running", "jog", "jogs", "jogging"},
    {"swim", "swims", "swimming"},
    {"study", "studying", "studies"},
    {"yoga"},
    {"walk", "walks", "walking"},
    {"bike", "biking", "cycling", "cycle"},
    {"read", "reading"},
    {"meditate", "meditation", "meditating"},
)
NOT_ACTIVITY = GENERIC_WORDS | {"practice", "with", "at", "in", "from", "this", "week", "weekly", "goal", "hour", "hours",
                                "minutes", "min", "go", "going", "do", "doing", "some", "more", "new", "extra"}
DAY_SETS = {"any": range(7), "weekdays": range(5), "weekend": (5, 6)}
# "add two gym sessions", "two more", "another one": only then are sessions on top of what's booked. The 4B set
# in_addition for "coffee with friends 3 times this week" (a goal), and suggested 3 instead of 2.
ADD_WORDS = re.compile(r"\b(?:add|adding|more|another|extra|additional|on top)\b", re.IGNORECASE)
NUMBER_WORDS = {"once": 1, "twice": 2, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7}
COUNT_WORDS = re.compile(r"\b(\d+|one|two|three|four|five|six|seven)\s+(?:more\s+)?times?\b|\b(once|twice)\b|"
                         r"\bevery\s+(?:single\s+)?(weekday|day)\b", re.IGNORECASE)


def counts_asked(text: str) -> list[tuple[int, str]]:
    """The session counts in the user's words, as (times, days): "3 times" -> (3, "any"), "every weekday" -> (5,
    "weekdays")."""
    found = []
    for m in COUNT_WORDS.finditer(text or ""):
        if m.group(3):
            found.append((5, "weekdays") if m.group(3).lower() == "weekday" else (7, "any"))
        else:
            word = (m.group(1) or m.group(2)).lower()
            found.append((int(word) if word.isdigit() else NUMBER_WORDS[word], "any"))
    return found
# A weekly goal, an amount of hours, a deadline or a whole plan: the requests plan_sessions and plan_work are for.
PLAN_WORDS = re.compile(
    r"\b(?:once|twice)\b|\b(?:\d+|one|two|three|four|five|six|seven)\s+(?:more\s+)?times?\b|\bevery\s+(?:single\s+)?"
    r"(?:day|weekday|morning|evening|night)\b|\bweekdays\b|\bgoal\b|\bsessions\b|\b\d+(?:\.\d+)?\s*-?\s*(?:hours?|hrs?)\b|"
    r"\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[- ]hours?\b|\bdue\b|\bdeadline\b|"
    r"\bfinals?\b|\bexams?\b|\bprepare\b|\bplan\b|\bschedule\b|\bfinish\b|\bbefore (?:my|the|it|they|i)\b",
    re.IGNORECASE)


def activity_words(name: str) -> set[str]:
    """What an activity is about, with words for the same thing made equal: 'Work out' and 'Gym' -> {'gym'}."""
    words = {w.strip(".,:;!?()'\"").lower() for w in name.lower().replace("work out", "workout").split()}
    found = set()
    for word in words - NOT_ACTIVITY:
        group = next((g for g in SAME_ACTIVITY if word in g), None)
        found.add(min(group) if group else word)
    found.discard("")
    return found


def sessions_this_week(ctx: ToolContext, words: set[str], week_start: datetime, week_end: datetime) -> list[tuple]:
    """Events this week (including ones already over: Monday's run counts) and pending new-event suggestions about
    the same activity, as (start, description, name, is_event), earliest first."""
    tz = week_start.tzinfo
    found = []
    for e in ctx.store.events(ctx.user_id, week_start, week_end):
        if activity_words(e["name"]) & words:
            start, end = (datetime.fromisoformat(e[k]).astimezone(tz) for k in ("start", "end"))
            found.append((start, f"{e['name']} ({describe_range(start, end)}{', done' if end <= ctx.now else ''})",
                          e["name"], True))
    for sug in ctx.store.suggestions(ctx.user_id, status="PENDING"):
        change = sug["proposed_change"]
        if sug["type"] == "CREATE_EVENT" and activity_words(change["name"]) & words:
            start, end = (datetime.fromisoformat(change[k]).astimezone(tz) for k in ("start", "end"))
            if week_start <= start < week_end:
                found.append((start, f"your pending suggestion {sug['suggestion_id']}: {change['name']} "
                                     f"({describe_range(start, end)})", change["name"], False))
    return sorted(found)


def nice_start(start: datetime, end: datetime, length: timedelta) -> datetime | None:
    """The start of a block of `length` in [start, end): on the hour or half hour if that still fits."""
    start = round_up(start)
    half = start + timedelta(minutes=-start.minute % 30)
    if half + length <= end:
        return half
    return start if start + length <= end else None


def first_slot(ctx: ToolContext, day: date, length: timedelta, prefer: time | None = None) -> datetime | None:
    """A good start on `day` for a block of `length`, at least LEAD from now: at `prefer` (the time the user already
    does this) if that's free, else the earliest."""
    earliest = ctx.now + LEAD
    gaps = free_gaps(ctx, day, length)
    if prefer is not None:
        wanted = datetime.combine(day, prefer, tzinfo=user_timezone(ctx))
        if wanted >= earliest and any(s <= wanted and wanted + length <= e for s, e in gaps):
            return wanted
    for gap_start, gap_end in gaps:
        start = nice_start(max(gap_start, earliest.astimezone(gap_start.tzinfo)), gap_end, length)
        if start:
            return start
    return None


def spread_out(candidates: list[date], how_many: int, taken: set[date]) -> list[date]:
    """Pick days far from each other and from days that already have a session (Tue taken: Thu and Sun, not Wed)."""
    chosen: list[date] = []
    left = sorted(candidates)
    while left and len(chosen) < how_many:
        anchors = taken | set(chosen)
        best = max(left, key=lambda d: (min((abs((d - a).days) for a in anchors), default=99), -d.toordinal()))
        chosen.append(best)
        left.remove(best)
    return sorted(chosen)


PLAN_SESSIONS_TOOL = {
    "type": "function",
    "function": {
        "name": "plan_sessions",
        "description": (
            "For a weekly goal like 'gym 3 times this week' or 'study an hour every weekday': counts the sessions "
            "already on the calendar this week (also ones already done) and suggests only the missing ones, each on "
            "a different free day that doesn't have one yet: it CREATES those suggestions itself (don't also call "
            "propose_new_event for them). Says if the goal is already met. Use it instead of counting and proposing "
            "sessions yourself."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "The activity, e.g. 'Gym', 'Run', 'Study'"},
                "times": {"type": "integer", "description": "How many sessions the user wants this week in all"},
                "minutes": {"type": "integer", "description": "Length of each session in minutes (60 if not said)"},
                "days": {"type": "string", "enum": ["any", "weekdays", "weekend"],
                         "description": "'weekdays' for 'every weekday' (times 5), 'weekend' for weekend only, else 'any'"},
                "in_addition": {"type": "boolean",
                                "description": "true only if the user wants that many NEW ones on top of what's booked "
                                               "('add two more gym sessions'); false for a goal ('3 times this week')"},
                "week_of": {"type": "string", "description": "Any day of the week to plan, YYYY-MM-DD (default: this week)"},
            },
            "required": ["name", "times", "minutes"],
        },
    },
}


def plan_sessions(ctx: ToolContext, name: str, times: int, minutes: int, days: str = "any", in_addition: bool = False,
                  week_of: str = "") -> dict:
    if not isinstance(name, str) or not activity_words(name):
        raise ToolError("name must say what the activity is, e.g. 'Gym'")
    if not isinstance(times, int) or not 1 <= times <= 14:
        raise ToolError("times must be a whole number from 1 to 14")
    if not isinstance(minutes, int) or not 15 <= minutes <= MAX_SESSION_MINUTES:
        raise ToolError(f"minutes must be a whole number from 15 to {MAX_SESSION_MINUTES}")
    if days not in DAY_SETS:
        raise ToolError("days must be 'any', 'weekdays' or 'weekend'")
    tz = user_timezone(ctx)
    now = ctx.now.astimezone(tz)
    anchor = parse_day(week_of, "week_of") if week_of else now.date()
    monday = anchor - timedelta(days=anchor.weekday())
    week_start = datetime.combine(monday, time.min, tzinfo=tz)
    week_end = week_start + timedelta(days=7)
    if week_end <= now:
        raise ToolError("that week is already over")

    words = activity_words(name)
    have = sessions_this_week(ctx, words, week_start, week_end)
    planned = [x[1] for x in have]
    asked = ctx.asked or ""
    if in_addition and ctx.asked is not None and not ADD_WORDS.search(asked):
        in_addition = False  # a goal for the week: count what's booked
    counts = counts_asked(asked)
    if ctx.asked is not None and len(counts) == 1 and counts[0][0] != times and counts[0][0] <= 14:
        times, days = counts[0][0], counts[0][1] if counts[0][1] != "any" else days  # "study once" read as 5
    # New sessions get the calendar's name for the activity ("Gym", not "Work out"), so the week reads the same.
    name = next((x[2] for x in have if x[3]), name.strip())
    need = times if in_addition else times - len(have)
    result = {"week": f"{format_day(monday)} – {format_day(monday + timedelta(days=6))}", "already_planned": planned}
    if need <= 0:
        ctx.planned.append((words, "plan_sessions", []))
        return {**result, "suggested": [],
                "note": f"{len(have)} already planned this week and the goal is {times}, so nothing new is needed. "
                        "Tell the user they're already set, and when those sessions are."}

    length = timedelta(minutes=minutes)
    taken = {x[0].date() for x in have}
    habit = have[0][0].time() if have and EARLIEST <= have[0][0].time() <= LATEST else None  # their usual time
    starts = {}
    for offset in range(7):
        day = monday + timedelta(days=offset)
        if day >= now.date() and day.weekday() in DAY_SETS[days] and day not in taken:
            start = first_slot(ctx, day, length, habit)
            if start:
                starts[day] = start
    suggested = []
    for day in spread_out(list(starts), need, taken):
        start = starts[day]
        made = propose_new_event(ctx, name.strip(), f"{start:%Y-%m-%d %H:%M}", f"{start + length:%Y-%m-%d %H:%M}",
                                 f"Toward your goal of {times} this week.")
        suggested.append({"suggestion_id": made["suggestion_id"], "when": describe_range(start, start + length)})
    ctx.planned.append((words, "plan_sessions", [x["suggestion_id"] for x in suggested]))
    counted = "" if in_addition else f"{len(have)} already planned this week, so {need} more for a goal of {times}. "
    note = (f"{counted}Created {len(suggested)} suggestion(s), each on a different day: the user sees them as cards to "
            "accept, so don't propose these sessions again; tell the user when they are.")
    if len(suggested) < need:
        note += (f" Only {len(suggested)} of the {need} fit: the other days are over, already have one, or have no free "
                 f"{duration_text(length)}. Tell the user.")
    return {**result, "suggested": suggested, "note": note}


PLAN_WORK_TOOL = {
    "type": "function",
    "function": {
        "name": "plan_work",
        "description": (
            "For work that takes a number of hours and has a deadline (an assignment, exam review, packing): "
            "suggests blocks of free time (at most 2 hours each, spread over days) that all end before the deadline, "
            "and says whether all the hours fit; it CREATES those suggestions itself (don't also call "
            "propose_new_event for them). If they don't all fit, it says how much does: tell the user plainly. "
            "Call it once per piece of work. For a task on the user's list, the name is enough: its hours and due "
            "date are read from the task."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string",
                         "description": "What the work is, e.g. 'CSE 331 final review', or a task's name from the list"},
                "hours": {"type": "number",
                          "description": "Hours of work needed in all, e.g. 3 or 1.5. Leave out for a task on the list"},
                "due": {"type": "string",
                        "description": "Deadline, YYYY-MM-DD HH:MM: when it's due ('due Friday' = Friday 23:59, "
                                       "'due tonight' = today 23:59), or when the exam or flight starts. Leave out for "
                                       "a task on the list"},
            },
            "required": ["name"],
        },
    },
}


def free_before(ctx: ToolContext, start: datetime, due: datetime) -> list[list[datetime]]:
    """Free [start, end] gaps of at least MIN_BLOCK from `start` to `due`, earliest first. Until midnight instead of
    10 PM if the user asked for late hours ("it's due tonight")."""
    until = time(23, 59) if ctx.asked is not None and asked_for_odd_hours(ctx.asked) else DAY_END
    gaps = []
    day = start.date()
    while datetime.combine(day, time.min, tzinfo=start.tzinfo) < due:
        for gap_start, gap_end in free_gaps(ctx, day, MIN_BLOCK, until):
            gap_start, gap_end = round_up(max(gap_start, start)), min(gap_end, due)
            if gap_end - gap_start >= MIN_BLOCK:
                gaps.append([gap_start, gap_end])
        day += timedelta(days=1)
    return gaps


def work_blocks(free: list[list[datetime]], wanted: timedelta, longest: timedelta, rest: timedelta) -> list[tuple[datetime, datetime]]:
    """Blocks covering `wanted` in the free gaps: one a day first, earliest days first (spread out, done early); then
    more blocks of an hour or more; then, only if it still doesn't fit, the shorter scraps. Blocks are at most
    `longest`, with `rest` between two in the same gap."""
    gaps = [list(g) for g in free]
    blocks: list[tuple[datetime, datetime]] = []
    left = wanted

    def take(gap: list[datetime]) -> None:
        nonlocal left
        length = min(left, longest, gap[1] - gap[0])
        length -= timedelta(minutes=(length.total_seconds() // 60) % SLOT_STEP)
        extra = left - length
        if timedelta() < extra < MIN_BLOCK and gap[0] + length + extra <= gap[1]:
            length += extra  # don't leave a 15-minute scrap for later
        if length < min(MIN_BLOCK, left):
            return
        blocks.append((gap[0], gap[0] + length))
        left -= length
        gap[0] = gap[0] + length + rest

    hour = timedelta(hours=1)
    for day in sorted({g[0].date() for g in gaps}):
        gap = next((g for g in gaps if g[0].date() == day and g[1] - g[0] >= min(left, hour)), None)
        if gap and left > timedelta():
            take(gap)
    for shortest in (hour, MIN_BLOCK):
        for gap in gaps:
            while left > timedelta() and gap[1] - gap[0] >= min(shortest, left):
                before = left
                take(gap)
                if left == before:
                    break
    return sorted(blocks)


HOURS_IN_TEXT = re.compile(r"(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b|(\d+)\s*(?:minutes?|mins?)\b", re.IGNORECASE)


def matching_task(ctx: ToolContext, name: str) -> dict | None:
    """The open task this work is about ('FI 311 lab writeup', 'my MTH homework' -> 'MTH 235 homework'), from today
    on. None if no task shares at least two words with the name (or all of a one-word name), or two tie."""
    today = ctx.now.astimezone(user_timezone(ctx)).date()
    words = key_words(name) - {"my", "the"}
    scored = []
    for t in ctx.store.tasks(ctx.user_id, today, today + timedelta(days=MAX_DAYS - 1)):
        if t["status"] == "COMPLETED":
            continue
        shared = words & key_words(t["name"])
        if len(shared) >= min(2, len(words)) and shared:
            scored.append((len(shared), t))
    scored.sort(key=lambda x: -x[0])
    if not scored or (len(scored) > 1 and scored[0][0] == scored[1][0]):
        return None
    return scored[0][1]


def task_hours(task: dict) -> float | None:
    """'About 3 hours of work.' -> 3.0, '90 minutes' -> 1.5."""
    m = HOURS_IN_TEXT.search(task.get("description") or "")
    if not m:
        return None
    return float(m.group(1)) if m.group(1) else int(m.group(2)) / 60


def plan_work(ctx: ToolContext, name: str, hours: float | None = None, due: str | None = None) -> dict:
    if not isinstance(name, str) or not name.strip():
        raise ToolError("name can't be empty")
    # A task on the list: its own hours and due date, so the model doesn't have to dig them out (the 4B planned
    # "0 minutes" of a task it had looked up). Given values win: the user may know better.
    if hours in (None, "") or due in (None, ""):
        task = matching_task(ctx, name)
        if task is None:
            missing = " and ".join(x for x, v in (("hours", hours), ("due", due)) if v in (None, ""))
            raise ToolError(f"'{name}' isn't a task on the user's list, so give {missing}")
        if hours in (None, ""):
            hours = task_hours(task)
            if hours is None:
                raise ToolError(f"the task '{task['name']}' doesn't say how long it takes: ask the user, then give hours")
        if due in (None, ""):
            due = f"{task['due']} 23:59"
        name = task["name"] if key_words(task["name"]) >= key_words(name) else name
    try:
        hours = float(hours)
    except (TypeError, ValueError):
        raise ToolError(f"hours must be a number like 3 or 1.5, not {hours!r}") from None
    if not 0.25 <= hours <= 40:
        raise ToolError("hours must be from 0.25 to 40")
    tz = user_timezone(ctx)
    deadline = parse_local(due, "due", tz, ctx.now)
    now = ctx.now.astimezone(tz)
    if deadline <= now:
        raise ToolError(f"the deadline {format_day(deadline)}, {format_time(deadline)} has already passed; it is now "
                        f"{format_time(now)} on {format_day(now)}")
    if deadline - now > timedelta(days=MAX_DAYS):
        raise ToolError(f"plan at most {MAX_DAYS} days ahead")
    due_later = ""
    if only_today_asked(ctx) and deadline.date() > now.date():
        # "I need 11 hours today for my FI 311 reading response": the task is due Friday, so the 4B planned
        # through Friday and answered "all 11 hours fit today across multiple days" (Dec 7 local run).
        due_later = f" (the user asked about today; it's due {format_day(deadline)})"
        deadline = datetime.combine(now.date(), time(23, 59), tzinfo=tz)

    wanted = timedelta(hours=hours)
    gaps = free_before(ctx, now + LEAD, deadline)
    blocks = work_blocks(gaps, wanted, MAX_BLOCK, BREAK)
    if sum((e - s for s, e in blocks), timedelta()) < wanted:  # short of time: no breaks, no 2-hour limit
        blocks = work_blocks(gaps, wanted, timedelta(hours=24), timedelta())
    left = wanted - sum((e - s for s, e in blocks), timedelta())

    suggested = []
    for start, end in blocks:
        made = propose_new_event(ctx, name.strip(), f"{start:%Y-%m-%d %H:%M}", f"{end:%Y-%m-%d %H:%M}",
                                 f"Before it's due {format_day(deadline)}, {format_time(deadline)}.")
        suggested.append({"suggestion_id": made["suggestion_id"], "when": describe_range(start, end)})
    ctx.planned.append((key_words(name), "plan_work", [x["suggestion_id"] for x in suggested]))
    planned = wanted - left
    when_due = "the end of today" + due_later if due_later else f"{format_day(deadline)}, {format_time(deadline)}"
    if left <= timedelta():
        note = (f"All {duration_text(wanted)} fit before {when_due}: created {len(suggested)} block(s) as suggestions "
                "the user sees as cards, so don't propose this work again; tell the user when the blocks are.")
    elif not suggested:
        note = (f"There is no free time left before {when_due} (8 AM to 10 PM), so none of the {duration_text(wanted)} "
                "fits. Tell the user plainly, and suggest moving a changeable event or asking for more time.")
    else:
        note = (f"Not enough time: only {duration_text(planned)} of the {duration_text(wanted)} fit before {when_due} "
                "(that's all the free time); created those blocks as suggestions. Tell the user plainly that it doesn't "
                "all fit, and that moving a changeable event could make more room.")
    return {"fits": left <= timedelta(), "planned": duration_text(planned), "asked": duration_text(wanted),
            "suggested": suggested, "note": note}


# ---- Did the answer plan everything the user asked for? (Dec 3: asked to plan a CHM problem set, a BIO lab report
# and an essay draft, the 4B planned the first two and answered; others dropped the "coffee twice" part.)

COURSE = re.compile(r"^([A-Z]{2,4})\s+(\d{2,3}[A-Z]?)\s+(.+)$")


def task_phrases(task: dict) -> tuple[str, str, str]:
    """(full name, name without the course number, kind): 'CHM 141 problem set' -> ('chm 141 problem set',
    'chm problem set', 'problem set'). Lowercase."""
    full = " ".join(task["name"].split()).lower()
    m = COURSE.match(" ".join(task["name"].split()))
    if not m:
        return full, full, full
    return full, f"{m.group(1)} {m.group(3)}".lower(), m.group(3).lower()


def named_tasks(ctx: ToolContext, question: str) -> list[dict]:
    """Open tasks the user named: the full name, the name without its number, or a kind no other open task has
    ("my essay draft" -> WRA 101 essay draft, but "reading response" is ambiguous with two of them)."""
    today = ctx.now.astimezone(user_timezone(ctx)).date()
    tasks = [t for t in ctx.store.tasks(ctx.user_id, today, today + timedelta(days=MAX_DAYS - 1))
             if t["status"] != "COMPLETED"]
    text = " ".join(question.lower().split())
    kinds = [task_phrases(t)[2] for t in tasks]
    named = []
    for t, kind in zip(tasks, kinds):
        full, short, _ = task_phrases(t)
        if full in text or short in text or (kind in text and kinds.count(kind) == 1):
            named.append(t)
    return named


def unplanned_parts(ctx: ToolContext, question: str) -> list[str]:
    """Parts of a planning request this answer hasn't planned: the work for time a move frees, tasks the user named,
    and sessions they want a number of times. The last two only once the answer has used a planning tool, so plain
    questions are left alone."""
    missing = freed_time_unused(ctx, question)
    if not ctx.planned:
        return missing
    made_now = [s["proposed_change"]["name"] for s in ctx.store.suggestions(ctx.user_id, status="PENDING")
                if s["type"] == "CREATE_EVENT" and s.get("created_at") == ctx.now.isoformat()]
    worked = [words for words, tool, _ in ctx.planned if tool == "plan_work"] + [key_words(n) for n in made_now]
    for task in named_tasks(ctx, question):
        mine = key_words(task["name"])
        if not any(len(mine & w) >= 2 and (mine <= w or w <= mine) for w in worked):
            missing.append(f"the {task['name']} (call plan_work with its name)")
    if counts_asked(question) and not any(tool == "plan_sessions" for _, tool, _ in ctx.planned):
        missing.append("the sessions the user wants a number of times this week (call plan_sessions)")
    return missing

def freed_time_unused(ctx: ToolContext, question: str) -> list[str]:
    """Asked to move something "and use the time it frees up for X", the 4B proposed the move and then asked
    "Would you like me to add X to that freed slot?" (Dec 7, 2 of 6 depends failures), or put X somewhere else
    ("Monday 2-5 PM" when Sunday 6:30-8 PM was freed; Dec 8, 2 of 5)."""
    if not FREED_WORDS.search(question):
        return []
    tz = user_timezone(ctx)
    made_now = [s for s in ctx.store.suggestions(ctx.user_id, status="PENDING") if s.get("created_at") == ctx.now.isoformat()]
    new = [(datetime.fromisoformat(s["proposed_change"]["start"]), datetime.fromisoformat(s["proposed_change"]["end"]))
           for s in made_now if s["type"] == "CREATE_EVENT"]
    missing = []
    for move in (s for s in made_now if s["type"] == "MOVE_EVENT"):
        event = ctx.store.event(ctx.user_id, move["target_id"])
        if event is None:
            continue
        start = datetime.fromisoformat(event["start"]).astimezone(tz)
        end = datetime.fromisoformat(event["end"]).astimezone(tz)
        if end <= ctx.now or any(overlaps(start, end, s, e) for s, e in new):
            continue
        missing.append(f"what the user wants in the time moving {event['name']} frees, {describe_range(start, end)} "
                       f"(propose_new_event with start '{start:%Y-%m-%d %H:%M}' and end '{end:%Y-%m-%d %H:%M}'; "
                       "don't ask first, the user already asked for it)")
    return missing


PROPOSE_MOVE_EVENT_TOOL = {
    "type": "function",
    "function": {
        "name": "propose_move_event",
        "description": (
            "Suggest moving one of the user's events to a new time. Nothing changes until the user accepts. "
            "Fails for fixed events (changeable: false), times already over, and overlaps. "
            "Once proposed, the event's old time counts as free for further proposals."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "event_id": {"type": "string", "description": "The event's id from get_schedule, e.g. 'e2'"},
                "new_start": {"type": "string", "description": "YYYY-MM-DD HH:MM (24-hour, user's time zone)"},
                "new_end": {"type": "string",
                            "description": "YYYY-MM-DD HH:MM. Leave it out to keep the event's length (the usual case)"},
                "reason": {"type": "string", "description": "One short sentence shown to the user"},
            },
            "required": ["event_id", "new_start", "reason"],
        },
    },
}

# The user asked for a new length or an end time ("until 9", "for 2 hours", "5-6 PM", "make it longer"). Without
# that, a move keeps the event's length: the 4B kept the old end ("swim 9:30 AM-1:30 PM" for a 90-minute swim).
LENGTH_WORDS = re.compile(
    r"\b(?:until|till|longer|shorter|extend|shorten|lengthen)\b|\bfor (?:an?|\d+(?:\.\d+)?|one|two|three|four|half)\b|"
    r"\b\d+(?:\.\d+)?\s*-?\s*(?:hours?|hrs?|minutes?|mins?)\s+long\b|\bmake it\b|"
    r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)\b",
    re.IGNORECASE)

# "use the time it frees up", "use its time", "in its place": the user wants the old time reused (depends).
FREED_WORDS = re.compile(r"\bfree[sd]?\b|\bfrees up\b|\bits (?:time|slot|place)\b|\bthat (?:time|slot)\b|\bin its place\b|"
                         r"\buse (?:the|that|its|tonight's|this)\b|"
                         # "Move Tuesday's study session to Thursday and use Tuesday evening for my PHY writeup"
                         r"\buse (?:today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b",
                         re.IGNORECASE)

CLASH_ADVICE = (" If the user asked for this time, tell them it clashes with that (name it); you may suggest another "
                "time, but say why.")


def checked_for_model(ctx: ToolContext, start: datetime, end: datetime, **ignore) -> list[str]:
    """check_time, with advice for the model on a clash. (check_time's own text is also shown to users on Accept.)
    The 4B quietly moved a study session to the next week's Tuesday when this Tuesday clashed with a lab."""
    try:
        return check_time(ctx, start, end, **ignore)
    except ToolError as error:
        if " overlaps " in str(error):
            ctx.clashed = True
            raise ToolError(str(error) + CLASH_ADVICE) from None
        raise


WEEKDAY_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
DAY_WORDS = re.compile(r"\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b",
                       re.IGNORECASE)
LATER_WEEK = re.compile(r"\bnext\b|\bfollowing\b|\bweek after\b|\bin (?:a|one|two|2) weeks?\b", re.IGNORECASE)


def days_named(ctx: ToolContext) -> dict[date, str]:
    """The days the user's words name, as dates: 'tomorrow' -> today + 1, 'Tuesday' -> the coming Tuesday (both
    today and a week from today when today is Tuesday)."""
    today = ctx.now.astimezone(user_timezone(ctx)).date()
    named: dict[date, str] = {}
    for m in DAY_WORDS.finditer(ctx.asked or ""):
        word = m.group(1).lower()
        if word in ("today", "tonight"):
            named[today] = word
        elif word == "tomorrow":
            named[today + timedelta(days=1)] = word
        else:
            ahead = (WEEKDAY_NAMES.index(word) - today.weekday()) % 7
            named[today + timedelta(days=ahead)] = word.capitalize()
            if ahead == 0:
                named[today + timedelta(days=7)] = word.capitalize()
    return named


WEEK_WORDS = re.compile(r"\b(?:week|weekend|days)\b", re.IGNORECASE)


def only_today_asked(ctx: ToolContext) -> bool:
    """The user's words say "today" or "tonight" and name no other day (a weekday, "tomorrow") or span of days."""
    if ctx.asked is None or WEEK_WORDS.search(ctx.asked):
        return False
    named = days_named(ctx)
    return bool(named) and all(word.lower() in ("today", "tonight") for word in named.values())


def get_schedule_for_model(ctx: ToolContext, start_date: str, end_date: str) -> dict:
    """get_schedule, saying which days the user named it left out. Dec 7: asked on a Thursday to move "my gym on
    Friday", the 4B looked up the next week 4 times (March 8-18, not Friday March 5), found no gym, and told the
    user it wasn't on their calendar (2 of 6 depends failures)."""
    result = get_schedule(ctx, start_date, end_date)
    if ctx.asked is None or LATER_WEEK.search(ctx.asked):
        return result
    first, last = parse_day(start_date, "start_date"), parse_day(end_date, "end_date")
    by_word: dict[str, list[date]] = {}
    for day, word in sorted(days_named(ctx).items()):
        by_word.setdefault(word, []).append(day)  # today's weekday is today or a week from today
    missed = [(word, days[0]) for word, days in by_word.items() if not any(first <= d <= last for d in days)]
    if missed:
        result["days_not_looked_up"] = (
            "The user named " + ", ".join(f"{word} = {format_day(d)} = {d.isoformat()}" for word, d in missed)
            + ", outside this range. If the request is about that day, look it up before answering.")
    return result


def check_day(ctx: ToolContext, when: datetime) -> None:
    """Refuse a day the user didn't name when they named days: asked to move a call "to tomorrow at 8 PM" on a Monday,
    the 4B picked the next Monday (free) instead of Tuesday (a final), and never mentioned the clash. 10 of 54
    conflict runs failed like that on Dec 3. After a clash the model may offer other days; "next Tuesday" is left
    alone."""
    if ctx.asked is None or ctx.clashed or LATER_WEEK.search(ctx.asked):
        return
    named = days_named(ctx)
    if not named or when.date() in named:
        return
    # With the date as the model writes it: told "Sunday = Sunday, March 7", the 4B kept writing 2027-03-08 (a
    # Monday) for 7 rounds (Dec 7 local run).
    said = ", ".join(f"{word} = {format_day(day)} = {day.isoformat()}" for day, word in sorted(named.items()))
    raise ToolError(f"{format_day(when)} ({when.date().isoformat()}) isn't a day the user named ({said}). Use the "
                    "day they meant; if it clashes with something, tell them")


def propose_move_event(ctx: ToolContext, event_id: str, new_start: str, new_end: str = "", reason: str = "") -> dict:
    event = ctx.store.event(ctx.user_id, event_id)
    if event is None:
        raise ToolError(f"there is no event with id {event_id!r}; use get_schedule to find event ids")
    if not event["changeable"]:
        raise ToolError(f"{event['name']} is fixed (changeable: false) and can't be moved")
    if event_id in pending_moves(ctx):
        raise ToolError(f"{event['name']} already has a pending move ({pending_moves(ctx)[event_id]})")
    if ("event", event_id) in pending_deletes(ctx):
        raise ToolError(f"{event['name']} already has a pending delete ({pending_deletes(ctx)[('event', event_id)]})")

    tz = user_timezone(ctx)
    old_start = datetime.fromisoformat(event["start"]).astimezone(tz)
    old_end = datetime.fromisoformat(event["end"]).astimezone(tz)
    if old_end <= ctx.now:
        raise ToolError(f"{event['name']} on {describe_range(old_start, old_end)} is already over")
    start_at = parse_local(new_start, "new_start", tz, ctx.now)
    length = real_length(old_start, old_end)
    end_at = parse_local(new_end, "new_end", tz, ctx.now) if new_end else start_at + length
    length_note = ""
    if new_end and real_length(start_at, end_at) != length and not (ctx.asked and LENGTH_WORDS.search(ctx.asked)):
        end_at = start_at + length  # the user didn't ask for a new length
        length_note = f" It keeps its length ({duration_text(length)})."
    check_hours(ctx, start_at, end_at)
    check_day(ctx, start_at)
    depends_on = checked_for_model(ctx, start_at, end_at, ignore_event_id=event_id)  # it may overlap its own old time

    suggestion = ctx.store.add_suggestion(
        ctx.user_id,
        {
            "type": "MOVE_EVENT",
            "target_id": event_id,
            "description": reason,
            "proposed_change": {"start": start_at.isoformat(), "end": end_at.isoformat()},
            "depends_on": depends_on,
            "created_at": ctx.now.isoformat(),
            "expires_at": start_at.isoformat(),
        },
    )
    return {
        "suggestion_id": suggestion["suggestion_id"],
        "status": "PENDING",
        "summary": f"Suggested moving {event['name']} from {describe_range(old_start, old_end)} "
        f"to {describe_range(start_at, end_at)}. Nothing changes until the user accepts it." + length_note
        + dependency_note(depends_on)
        + (f" Once accepted, {describe_range(old_start, old_end)} is free: to use it for something else, propose it "
           f"with start '{old_start:%Y-%m-%d %H:%M}' and end '{old_end:%Y-%m-%d %H:%M}'."
           if ctx.asked is None or FREED_WORDS.search(ctx.asked) else ""),
    }


PROPOSE_NEW_TASK_TOOL = {
    "type": "function",
    "function": {
        "name": "propose_new_task",
        "description": (
            "Suggest adding a task to the user's task list: something to get done by a day, like an assignment, "
            "reading or an errand. Use it when the user asks to add a task or a to-do. For a block of time on the "
            "calendar, use propose_new_event instead. Nothing changes until the user accepts."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "The task, e.g. 'Read 2 chapters of the novel'"},
                "due_date": {"type": "string", "description": "The day it's for, YYYY-MM-DD (today or later)"},
                "details": {"type": "string", "description": "Optional short note, e.g. 'About 1 hour'"},
            },
            "required": ["name", "due_date"],
        },
    },
}


TASK_WORDS = re.compile(r"\b(?:tasks?|to-?dos?|to do list|todo list|checklist|to my list)\b", re.IGNORECASE)


def propose_new_task(ctx: ToolContext, name: str, due_date: str, details: str = "") -> dict:
    # Asked to plan time, the 4B sometimes added a copy of a task already on the list ("Finish MTH 133 problem set")
    # instead of blocking time for it: new tasks only when the user asks for one, and never a near-copy.
    require_asked(ctx, TASK_WORDS, "add a task (to plan time for something, use propose_new_event)")
    if not isinstance(name, str) or not name.strip():
        raise ToolError("name can't be empty")
    name = name.strip()
    tz = user_timezone(ctx)
    day = parse_day(due_date, "due_date")
    today = ctx.now.astimezone(tz).date()
    if day < today:
        raise ToolError(f"{format_day(day)} is already over; a new task needs a day from today ({today.isoformat()}) on")
    for t in ctx.store.tasks(ctx.user_id, today - timedelta(days=14), today + timedelta(days=60)):
        shared = key_words(t["name"]) & key_words(name)
        if t["status"] != "COMPLETED" and len(shared) >= 2 and t["name"].lower() != name.lower():
            raise ToolError(f"there's already a task like this: '{t['name']}' (due {format_day(date.fromisoformat(t['due']))}). "
                            "To make time for it, use propose_new_event instead of adding it again")
    same = [t for t in ctx.store.tasks(ctx.user_id, day, day) if t["name"].lower() == name.lower()]
    same += [s for s in ctx.store.suggestions(ctx.user_id, status="PENDING") if s["type"] == "CREATE_TASK"
             and s["proposed_change"]["name"].lower() == name.lower() and s["proposed_change"]["due"][:10] == day.isoformat()]
    if same:
        raise ToolError(f"there's already a task '{name}' on {format_day(day)}")
    due = datetime.combine(day, time(23, 59), tzinfo=tz)
    suggestion = ctx.store.add_suggestion(ctx.user_id, {
        "type": "CREATE_TASK", "target_id": None, "description": "Add to your tasks",
        "proposed_change": {"name": name, "due": due.isoformat(), "kind": "task", "description": str(details or "").strip()[:300]},
        "depends_on": [], "created_at": ctx.now.isoformat(), "expires_at": due.isoformat(),
    })
    return {"suggestion_id": suggestion["suggestion_id"], "status": "PENDING",
            "summary": f"Suggested the task '{name}' for {format_day(day)}. Nothing changes until the user accepts it."}


DELETE_TYPES = {"event": "DELETE_EVENT", "task": "DELETE_TASK", "journal": "DELETE_JOURNAL"}

# Words that ask to delete something. A small model sometimes adds a delete nobody asked for (asked for time
# for a lab report, it also suggested deleting a problem set), so the tools check the request itself.
DELETE_WORDS = re.compile(
    r"\b(?:delet\w*|remov\w*|cancel\w*|drop\w*|get rid|rid of|off (?:my|the) (?:calendar|list|task list|schedule|tasks)|"
    r"take (?:it|that|them|this) off|clear\w*|skip\w*|not going|won'?t (?:go|make|need|be going)|don'?t need|"
    r"no longer|erase|scrap|ditch|called off)\b", re.IGNORECASE)
JOURNAL_WORDS = re.compile(r"\b(?:journal\w*|diary|note (?:down|that|in|it)|write (?:down|in|that|it)|log (?:that|it))\b",
                           re.IGNORECASE)


def require_asked(ctx: ToolContext, words: re.Pattern, what: str) -> None:
    if ctx.asked is not None and not words.search(ctx.asked):
        raise ToolError(f"the user didn't ask to {what}, so don't suggest it; do only what they asked")


def require_named(ctx: ToolContext, name: str) -> None:
    """A delete must be for something the user named. Asked to cancel a piano lesson that wasn't on the calendar,
    the 4B suggested deleting that day's study session instead."""
    if ctx.asked is not None and not key_words(name) & key_words(ctx.asked):
        raise ToolError(f"the user didn't mention '{name}'. If what they asked about isn't on the calendar, tell them; "
                        "if they meant this one some other way (by its time, say), ask them to confirm it first")

PROPOSE_DELETE_TOOL = {
    "type": "function",
    "function": {
        "name": "propose_delete",
        "description": (
            "Suggest deleting one event, task or journal entry. Use it only when the user asks to delete, "
            "remove or cancel it, or agrees to. Never delete something to make room: suggest a move instead. "
            "Nothing changes until the user accepts. Fails for fixed items (changeable: false)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "what": {"type": "string", "enum": ["event", "task", "journal"]},
                "id": {"type": "string",
                       "description": "The event's or task's id from get_schedule, e.g. 'e2'; for a journal entry, its date YYYY-MM-DD"},
                "reason": {"type": "string", "description": "One short sentence shown to the user"},
            },
            "required": ["what", "id", "reason"],
        },
    },
}


def propose_delete(ctx: ToolContext, what: str, id: str, reason: str) -> dict:  # noqa: A002 (the model's name for it)
    require_asked(ctx, DELETE_WORDS, "delete or remove anything")
    tz = user_timezone(ctx)
    if what not in DELETE_TYPES:
        raise ToolError("what must be 'event', 'task' or 'journal'")
    if (what, str(id)) in pending_deletes(ctx):
        raise ToolError(f"that {what} already has a pending delete ({pending_deletes(ctx)[(what, str(id))]})")
    if what == "event":
        event = ctx.store.event(ctx.user_id, id)
        if event is None:
            raise ToolError(f"there is no event with id {id!r}; use get_schedule to find event ids")
        if event.get("recurrence_rule"):
            raise ToolError(f"{event['name']} repeats every week; the user can delete it from their calendar themselves")
        if not event["changeable"]:
            raise ToolError(f"{event['name']} is fixed (changeable: false) and can't be deleted")
        if id in pending_moves(ctx):
            raise ToolError(f"{event['name']} has a pending move ({pending_moves(ctx)[id]}); it can't also be deleted")
        require_named(ctx, event["name"])
        start = datetime.fromisoformat(event["start"]).astimezone(tz)
        end = datetime.fromisoformat(event["end"]).astimezone(tz)
        change = {"what": "event", "id": id, "name": event["name"], "start": start.isoformat(), "end": end.isoformat()}
        described = f"{event['name']} ({describe_range(start, end)})"
    elif what == "task":
        task = ctx.store.task(ctx.user_id, id)
        if task is None:
            raise ToolError(f"there is no task with id {id!r}; use get_schedule to find task ids")
        if not task["changeable"]:
            raise ToolError(f"{task['name']} is fixed (changeable: false) and can't be deleted")
        require_named(ctx, task["name"])
        change = {"what": "task", "id": id, "name": task["name"], "due": task["due"]}
        described = f"the task {task['name']} (due {format_day(date.fromisoformat(task['due']))})"
    else:
        day = parse_day(id, "id (the journal entry's date)")
        entry = ctx.store.journal_on(ctx.user_id, day)
        if entry is None:
            raise ToolError(f"there is no journal entry on {format_day(day)}")
        change = {"what": "journal", "id": day.isoformat(), "journal_id": str(entry["journal_id"]),
                  "preview": entry["information"][:200]}
        described = f"your journal entry for {format_day(day)}"
    suggestion = ctx.store.add_suggestion(ctx.user_id, {
        "type": DELETE_TYPES[what], "target_id": None, "description": reason, "proposed_change": change,
        "depends_on": [], "created_at": ctx.now.isoformat(), "expires_at": None,
    })
    return {"suggestion_id": suggestion["suggestion_id"], "status": "PENDING",
            "summary": f"Suggested deleting {described}. Nothing changes until the user accepts it."}


GET_JOURNAL_TOOL = {
    "type": "function",
    "function": {
        "name": "get_journal",
        "description": "Read the user's journal entry for one day, to answer a question about it or before editing it.",
        "parameters": {
            "type": "object",
            "properties": {"date": {"type": "string", "description": "The day, YYYY-MM-DD"}},
            "required": ["date"],
        },
    },
}


def get_journal(ctx: ToolContext, date: str) -> dict:  # noqa: A002 ("date" is the model's word)
    day = parse_day(date, "date")
    entry = ctx.store.journal_on(ctx.user_id, day)
    if entry is None:
        return {"date": day.isoformat(), "day": format_day(day), "text": None, "note": "no journal entry that day"}
    return {"date": day.isoformat(), "day": format_day(day), "text": entry["information"]}


PROPOSE_JOURNAL_ENTRY_TOOL = {
    "type": "function",
    "function": {
        "name": "propose_journal_entry",
        "description": (
            "Suggest adding text to the user's journal for one day (added to that day's entry, or starting one), "
            "or, with replace: true, suggest an edited version of the whole entry. Use it when the user asks you "
            "to write in their journal, note how their day went, or change what they wrote. Write in the first "
            "person, as the user, using only what they told you. Nothing changes until the user accepts."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "date": {"type": "string", "description": "The day the entry is for, YYYY-MM-DD (today or earlier)"},
                "text": {"type": "string", "description": "What to add; with replace: true, the full corrected entry"},
                "replace": {"type": "boolean",
                            "description": "true to replace the whole entry (to edit or correct it; read it with "
                                           "get_journal first and keep everything the user didn't ask to change); "
                                           "false (the default) to add to it"},
            },
            "required": ["date", "text"],
        },
    },
}

OLD_JOURNAL_DAYS = 7  # a new entry further back than this is refused as a probable date mistake
MAX_JOURNAL_TEXT = 2000  # what the AI may add at once
MAX_EDITED_TEXT = 8000  # a whole edited entry


def propose_journal_entry(ctx: ToolContext, date: str, text: str, replace: bool = False) -> dict:  # noqa: A002
    require_asked(ctx, JOURNAL_WORDS, "write in their journal")
    tz = user_timezone(ctx)
    day = parse_day(date, "date")
    today = ctx.now.astimezone(tz).date()
    if day > today:
        raise ToolError(f"{format_day(day)} hasn't happened yet; a journal entry can only be for today or earlier")
    if (today - day).days > OLD_JOURNAL_DAYS and ctx.store.journal_on(ctx.user_id, day) is None:
        # Small models get dates wrong (the wrong year, "Friday" read as last Friday). An entry for a long-gone
        # day with nothing in it is almost always that mistake, so say what today and yesterday are.
        yesterday = today - timedelta(days=1)
        raise ToolError(f"{format_day(day)}, {day.year} was {(today - day).days} days ago. Today is {format_day(today)}, "
                        f"{today.year} ({today.isoformat()}); yesterday was {yesterday.isoformat()}. Use the day the "
                        "user meant; if it really is that old day, ask the user to confirm it first")
    if not isinstance(text, str) or not text.strip():
        raise ToolError("text can't be empty")
    text = text.strip()
    if len(text) > (MAX_EDITED_TEXT if replace else MAX_JOURNAL_TEXT):
        raise ToolError(f"keep it under {MAX_EDITED_TEXT if replace else MAX_JOURNAL_TEXT} characters")
    existing = ctx.store.journal_on(ctx.user_id, day)
    if replace is True:
        if existing is None:
            raise ToolError(f"there's no journal entry on {format_day(day)} to edit; to start one, leave out replace")
        if text == existing["information"].strip():
            raise ToolError("that's the same as the current entry; nothing to change")
        suggestion = ctx.store.add_suggestion(ctx.user_id, {
            "type": "EDIT_JOURNAL", "target_id": None, "description": "Edit your journal entry",
            # "old" is the entry this edit was written from: Accept refuses if the user has changed it since.
            "proposed_change": {"date": day.isoformat(), "text": text, "old": existing["information"]},
            "depends_on": [], "created_at": ctx.now.isoformat(), "expires_at": None,
        })
        return {"suggestion_id": suggestion["suggestion_id"], "status": "PENDING",
                "summary": f"Suggested an edited journal entry for {format_day(day)}; the user sees it before and "
                           "after. Nothing changes until the user accepts it."}
    # The 4B sometimes suggested the same note twice ("Missed the bus..." and "I missed the bus..."): two cards.
    words = key_words(text) - {"i", "my", "me"}
    for s in ctx.store.suggestions(ctx.user_id, status="PENDING"):
        if s["type"] == "ADD_JOURNAL" and s["proposed_change"]["date"] == day.isoformat():
            theirs = key_words(s["proposed_change"]["text"]) - {"i", "my", "me"}
            if words and len(words & theirs) >= 0.8 * len(words | theirs):
                raise ToolError(f"you already suggested this for the journal on {format_day(day)} ({s['suggestion_id']}); "
                                "it's waiting for the user, so don't suggest it again")
    suggestion = ctx.store.add_suggestion(ctx.user_id, {
        "type": "ADD_JOURNAL", "target_id": None,
        "description": "Add to your journal" if existing else "Start your journal entry",
        "proposed_change": {"date": day.isoformat(), "text": text, "adds_to_existing": existing is not None},
        "depends_on": [], "created_at": ctx.now.isoformat(), "expires_at": None,
    })
    where = "added to" if existing else "a new entry in"
    return {"suggestion_id": suggestion["suggestion_id"], "status": "PENDING",
            "summary": f"Suggested text {where} the journal for {format_day(day)}. Nothing changes until the user accepts it."}


def recheck(ctx: ToolContext, suggestion: dict) -> list[str]:
    """Problems that stop a suggestion from being applied now; an empty list means it's still valid.

    Run this right before applying a suggestion the user accepted: the calendar may have
    changed since the suggestion was made.
    """
    if suggestion["status"] != "PENDING":
        return [f"it is {suggestion['status']}, not PENDING"]
    change = suggestion["proposed_change"]
    tz = user_timezone(ctx)
    if suggestion["type"] == "ADD_JOURNAL":
        return []  # adding to a journal is always possible
    if suggestion["type"] == "EDIT_JOURNAL":
        entry = ctx.store.journal_on(ctx.user_id, date.fromisoformat(change["date"]))
        if entry is None:
            return ["that journal entry is gone"]
        if entry["information"] != change["old"]:  # never overwrite what the user wrote after the suggestion
            return ["the journal entry has changed since this edit was suggested; ask Steady again"]
        return []
    if suggestion["type"] == "DELETE_EVENT":
        event = ctx.store.event(ctx.user_id, change["id"])
        if event is None:
            return [f"{change['name']} is already gone"]
        return [] if event["changeable"] else [f"{event['name']} is now fixed (changeable: false)"]
    if suggestion["type"] == "DELETE_TASK":
        task = ctx.store.task(ctx.user_id, change["id"])
        if task is None:
            return [f"{change['name']} is already gone"]
        return [] if task["changeable"] else [f"{task['name']} is now fixed (changeable: false)"]
    if suggestion["type"] == "DELETE_JOURNAL":
        found = ctx.store.journal_on(ctx.user_id, date.fromisoformat(change["id"]))
        return [] if found else ["that journal entry is already gone"]
    if suggestion["type"] == "CREATE_TASK":
        due = datetime.fromisoformat(change["due"]).astimezone(tz)
        return [f"it was due {format_day(due)} at {format_time(due)}, which has passed"] if due < ctx.now else []
    if change.get("recurrence_rule"):  # a weekly class: fine while the semester lasts
        last = last_day(change["recurrence_rule"])
        return [f"the class ended on {format_day(datetime.combine(last, time.min, tzinfo=tz))}"] \
            if last and last < ctx.now.astimezone(tz).date() else []
    if change.get("source") == "syllabus":  # an exam or class session: its time is set by the course, so clashes are fine
        end = datetime.fromisoformat(change["end"]).astimezone(tz)
        return [f"{change['name']} is already over"] if end < ctx.now else []
    if suggestion["type"] == "MOVE_EVENT":
        event = ctx.store.event(ctx.user_id, suggestion["target_id"])
        if event is None:
            return ["the event no longer exists"]
        if not event["changeable"]:
            return [f"{event['name']} is now fixed (changeable: false)"]
    start = datetime.fromisoformat(change["start"]).astimezone(tz)
    end = datetime.fromisoformat(change["end"]).astimezone(tz)
    try:
        check_time(ctx, start, end, suggestion["target_id"], suggestion["suggestion_id"])
    except ToolError as error:
        return [str(error)]
    return []
