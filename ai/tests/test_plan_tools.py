"""Tests for the planning tools that do the counting and arithmetic for the model (Nov 18): plan_sessions (weekly
goals), plan_work (hours before a deadline) and the totals in find_free_slots. The fixture week is Alex's: Monday
Oct 5 2026, 6:30 PM in Detroit; a study session tonight 7-9 PM, gym Tuesday 6-7 PM."""

import json
import runpy
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from ai.agent import run_tool
from ai.planning import activity_words, find_free_slots, plan_sessions, plan_work, propose_new_event
from ai.schedule import FixtureStore, ToolContext, ToolError

DETROIT = ZoneInfo("America/Detroit")
NOW = datetime(2026, 10, 5, 18, 30, tzinfo=DETROIT)


def context(asked: str | None = None) -> ToolContext:
    return ToolContext(FixtureStore(), "user-1", NOW, asked=asked)


def spans(ctx: ToolContext) -> list[tuple[datetime, datetime, str]]:
    return sorted((datetime.fromisoformat(s["proposed_change"]["start"]), datetime.fromisoformat(s["proposed_change"]["end"]),
                   s["proposed_change"]["name"]) for s in ctx.store.suggestions("user-1", "PENDING"))


def events(ctx: ToolContext) -> list[tuple[datetime, datetime]]:
    return [(datetime.fromisoformat(e["start"]), datetime.fromisoformat(e["end"]))
            for e in ctx.store.events("user-1", NOW, NOW + timedelta(days=14))]


# ---- find_free_slots: totals ----

def test_free_slots_add_up_each_day_and_in_all():
    result = find_free_slots(context(), "2026-10-05", "2026-10-06", 30)
    assert all("free_total" in day for day in result["days"])
    assert result["days"][0]["free_total"] == "1 h 30 min"  # tonight: 6:30-7 and 9-10 PM
    assert result["total_free"].endswith(("h", "min"))


# ---- plan_sessions: weekly goals ----

def test_words_for_the_same_activity_match():
    assert activity_words("Work out") == activity_words("Gym") == activity_words("Workout session")
    assert activity_words("Morning run") & activity_words("Jogging") & activity_words("Run")
    assert not activity_words("Gym") & activity_words("Guitar practice")


def test_a_goal_counts_what_is_booked_and_adds_only_the_rest():
    ctx = context()
    result = plan_sessions(ctx, "Gym", 3, 60)
    made = spans(ctx)
    assert len(made) == 2 and result["already_planned"][0].startswith("Gym (Tuesday")
    assert len({s.date() for s, _, _ in made}) == 2  # different days
    assert all(s.date().isoformat() != "2026-10-06" for s, _, _ in made)  # Tuesday already has one
    assert all(s >= NOW + timedelta(minutes=30) and e - s == timedelta(minutes=60) for s, e, _ in made)
    assert all(e <= datetime(2026, 10, 12, tzinfo=DETROIT) for _, e, _ in made)  # this week
    assert "1 already planned" in result["note"]


def test_new_sessions_use_the_time_the_user_already_goes_when_free():
    ctx = context()
    plan_sessions(ctx, "Workout", 3, 60)
    assert any(s.hour == 18 for s, _, _ in spans(ctx))  # Tuesday's gym is at 6 PM


def test_a_met_goal_suggests_nothing():
    ctx = context()
    result = plan_sessions(ctx, "work out", 1, 60)
    assert result["suggested"] == [] and spans(ctx) == [] and "already set" in result["note"]


def test_asking_twice_does_not_double_up():
    ctx = context()
    plan_sessions(ctx, "Gym", 3, 60)
    again = plan_sessions(ctx, "Gym", 3, 60)
    assert again["suggested"] == [] and len(spans(ctx)) == 2


def test_in_addition_adds_that_many_new_ones():
    ctx = context()
    plan_sessions(ctx, "Gym", 2, 60, in_addition=True)
    assert len(spans(ctx)) == 2


def test_weekdays_only_and_never_a_day_that_is_over():
    ctx = context()
    plan_sessions(ctx, "Study", 5, 60, days="weekdays")
    days = [s for s, _, _ in spans(ctx)]
    assert days and all(d.weekday() < 5 and d >= NOW for d in days)


def test_sessions_never_overlap_the_calendar():
    ctx = context()
    plan_sessions(ctx, "Yoga", 5, 90)
    for s, e, _ in spans(ctx):
        assert not any(s < b_end and b_start < e for b_start, b_end in events(ctx))


@pytest.mark.parametrize("args,message", [
    ({"name": "", "times": 2, "minutes": 60}, "activity"),
    ({"name": "Gym", "times": 0, "minutes": 60}, "times"),
    ({"name": "Gym", "times": 2, "minutes": 600}, "minutes"),
    ({"name": "Gym", "times": 2, "minutes": 60, "days": "mondays"}, "days"),
    ({"name": "Gym", "times": 2, "minutes": 60, "week_of": "2026-09-28"}, "over"),
])
def test_plan_sessions_refuses_bad_requests(args, message):
    with pytest.raises(ToolError, match=message):
        plan_sessions(context(), **args)


# ---- plan_work: hours before a deadline ----

def test_work_that_fits_is_split_into_blocks_before_the_deadline():
    ctx = context()
    result = plan_work(ctx, "MTH 133 problem set", 5, "2026-10-08 23:59")
    made = spans(ctx)
    assert result["fits"] is True and result["planned"] == "5 h"
    assert sum((e - s for s, e, _ in made), timedelta()) == timedelta(hours=5)
    assert all(e - s <= timedelta(hours=2) for s, e, _ in made)
    assert all(e <= datetime(2026, 10, 8, 23, 59, tzinfo=DETROIT) for _, e, _ in made)
    assert len({s.date() for s, _, _ in made}) >= 2  # spread over days
    for s, e, _ in made:
        assert not any(s < b_end and b_start < e for b_start, b_end in events(ctx))


def test_too_much_work_says_so_and_uses_all_the_free_time():
    ctx = context()
    result = plan_work(ctx, "Essay", 10, "2026-10-05 23:59")
    assert result["fits"] is False and "Not enough time" in result["note"] and "plainly" in result["note"]
    assert result["planned"] == "1 h"  # 9-10 PM; 6:30-7 is too close to now
    assert all(e <= datetime(2026, 10, 5, 22, 0, tzinfo=DETROIT) for _, e, _ in spans(ctx))


def test_due_tonight_may_use_the_late_evening_when_the_user_says_so():
    ctx = context(asked="I have a 3-hour assignment due tonight.")
    result = plan_work(ctx, "Assignment", 3, "2026-10-05 23:59")
    [(start, end, _)] = spans(ctx)
    assert (start.hour, end.hour) == (21, 23) and result["fits"] is False  # 9 PM to 11:45 PM: as much as there is


@pytest.mark.parametrize("asked,today_only", [
    ("I need about 7 hours today for my essay. Can you fit it all in?", True),
    ("Can I get 7 hours of work on my essay done tonight?", True),
    ("I need 7 hours for my essay, due Thursday. Can I start today?", False),  # names Thursday too
    ("I need 7 hours today and tomorrow for my essay.", False),
    ("Plan 7 hours for my essay this week, starting today.", False),
    ("I need 7 hours for my essay.", False),  # no day named: plan up to the deadline
])
def test_work_asked_for_today_is_planned_today_only(asked, today_only):
    """Dec 7: asked for 11 hours "today" on a task due Friday, the 4B let plan_work fill Wednesday to Friday and said
    "all 11 hours can fit today across multiple days"."""
    ctx = context(asked=asked)
    result = plan_work(ctx, "Essay", 7, "2026-10-08 23:59")
    if today_only:
        assert result["fits"] is False and result["planned"] == "1 h"  # 9-10 PM is all of tonight
        assert all(s.date() == NOW.date() for s, _, _ in spans(ctx))
        assert "end of today (the user asked about today; it's due Thursday" in result["note"]
    else:
        assert result["fits"] is True and len({s.date() for s, _, _ in spans(ctx)}) >= 2


def test_no_free_time_at_all_is_said_plainly():
    ctx = context()
    result = plan_work(ctx, "Quiz prep", 1, "2026-10-05 19:15")
    assert result["fits"] is False and result["suggested"] == [] and "no free time" in result["note"]


@pytest.mark.parametrize("args,message", [
    ({"name": "X", "hours": 2, "due": "2026-10-05 12:00"}, "already passed"),
    ({"name": "X", "hours": 2, "due": "2026-11-30 12:00"}, "days ahead"),
    ({"name": "X", "hours": "lots", "due": "2026-10-07 12:00"}, "number"),
    ({"name": "X", "hours": 0, "due": "2026-10-07 12:00"}, "0.25"),
    ({"name": " ", "hours": 2, "due": "2026-10-07 12:00"}, "empty"),
])
def test_plan_work_refuses_bad_requests(args, message):
    with pytest.raises(ToolError, match=message):
        plan_work(context(), **args)


def test_hours_may_come_as_text():
    assert plan_work(context(), "Reading", "1.5", "2026-10-07 23:59")["planned"] == "1 h 30 min"


def test_the_model_reaches_both_tools_through_run_tool():
    ctx = context()
    result = json.loads(run_tool(ctx, "plan_sessions", json.dumps({"name": "Gym", "times": 3, "minutes": 60})))
    assert len(result["suggested"]) == 2
    assert run_tool(ctx, "plan_work", json.dumps({"name": "X", "hours": 1})) == (
        "Error: 'X' isn't a task on the user's list, so give due")


# ---- The weak eval categories are solvable with these tools ----

def test_every_tight_goal_and_plan_case_passes_when_the_tools_are_used_as_meant(capsys):
    script = runpy.run_path(str(__import__("pathlib").Path(__file__).parent.parent / "scripts" / "check_plan_tools.py"))
    assert script["main"]() == 0, capsys.readouterr().out


# ---- No hand-made doubles of what a planning tool handled (Dec 3: "gym 3 times" became 4 suggestions) ----

def test_after_plan_sessions_the_same_activity_by_hand_is_refused():
    ctx = context()
    plan_sessions(ctx, "Gym", 3, 60)
    with pytest.raises(ToolError, match="already created"):
        propose_new_event(ctx, "Gym", "2026-10-09 17:00", "2026-10-09 18:00", "x")
    with pytest.raises(ToolError, match="already created"):
        propose_new_event(ctx, "Workout", "2026-10-10 17:00", "2026-10-10 18:00", "x")  # same activity, other word
    assert len(spans(ctx)) == 2
    propose_new_event(ctx, "Coffee with Sam", "2026-10-09 17:00", "2026-10-09 18:00", "x")  # something else is fine


def test_a_met_goal_also_refuses_extra_sessions():
    ctx = context()
    plan_sessions(ctx, "Gym", 1, 60)
    with pytest.raises(ToolError, match="nothing more was needed"):
        propose_new_event(ctx, "Gym", "2026-10-09 17:00", "2026-10-09 18:00", "x")


def test_after_plan_work_the_same_work_by_hand_is_refused_but_other_work_is_not():
    ctx = context()
    plan_work(ctx, "CSE 232 project", 2, "2026-10-09 23:59")
    with pytest.raises(ToolError, match="plan_work already created"):
        propose_new_event(ctx, "Work on CSE 232 project", "2026-10-09 09:00", "2026-10-09 10:00", "x")
    propose_new_event(ctx, "Study", "2026-10-09 09:00", "2026-10-09 10:00", "x")  # one shared word isn't the same work
    plan_work(ctx, "MTH 133 problem set", 1, "2026-10-09 23:59")  # another piece of work still works


def test_a_new_answer_starts_fresh():
    ctx = context()
    plan_sessions(ctx, "Gym", 3, 60)
    later = ToolContext(ctx.store, "user-1", NOW)  # the next chat message builds a new context
    propose_new_event(later, "Gym", "2026-10-09 17:00", "2026-10-09 18:00", "x")  # the user asked again: allowed


# ---- plan_work reads a task's hours and due date (Dec 3: "0 minutes of new 'fi 311' events" in plans) ----

def test_a_task_name_is_enough():
    ctx = context()
    result = plan_work(ctx, "my MTH problem set")
    made = spans(ctx)
    assert result["planned"] == "3 h" and sum((e - s for s, e, _ in made), timedelta()) == timedelta(hours=3)
    assert all(e <= datetime(2026, 10, 8, 23, 59, tzinfo=DETROIT) for _, e, _ in made)  # due Thursday
    assert {name for _, _, name in made} == {"MTH 133 problem set"}  # the task's full name


def test_given_hours_and_due_win_over_the_task():
    ctx = context()
    assert plan_work(ctx, "CSE 232 project", hours=1, due="2026-10-07 12:00")["planned"] == "1 h"


def test_work_that_isnt_a_task_needs_hours_and_due():
    with pytest.raises(ToolError, match="isn't a task on the user's list, so give hours and due"):
        plan_work(context(), "Pack for the trip")
    with pytest.raises(ToolError, match="give due"):
        plan_work(context(), "Pack for the trip", hours=1)


def test_a_task_without_hours_asks_for_them():
    ctx = context()
    ctx.store.data["tasks"].append({"task_id": "t9", "user_id": "user-1", "name": "Read chapter 5", "description": "",
                                    "due": "2026-10-08", "status": "NOT_STARTED", "changeable": True})
    with pytest.raises(ToolError, match="doesn't say how long"):
        plan_work(ctx, "Read chapter 5")


def test_a_finished_task_is_not_planned():
    with pytest.raises(ToolError, match="isn't a task"):
        plan_work(context(), "Buy groceries")  # done already


# ---- The user's own words decide (Dec 3, from a laptop run of the goal and plan cases) ----

def test_in_addition_needs_the_user_to_ask_for_more():
    ctx = context(asked="I want to go to the gym 3 times this week, an hour each.")
    plan_sessions(ctx, "Gym", 3, 60, in_addition=True)  # the 4B's misreading: a goal, not "3 more"
    assert len(spans(ctx)) == 2
    ctx = context(asked="Add two more gym sessions this week.")
    plan_sessions(ctx, "Gym", 2, 60, in_addition=True)
    assert len(spans(ctx)) == 2  # 2 new on top of Tuesday's


def test_the_count_the_user_said_wins():
    ctx = context(asked="I want to do yoga once this week, an hour.")
    plan_sessions(ctx, "Yoga", 5, 60, days="weekdays")  # read "once" as every weekday
    assert len(spans(ctx)) == 1


def test_new_sessions_are_named_like_the_calendar():
    ctx = context(asked="I want to work out 3 times this week.")
    plan_sessions(ctx, "Work out", 3, 60)
    assert {name for _, _, name in spans(ctx)} == {"Gym"}


def test_loose_dates_with_a_time_are_read():
    ctx = context()
    assert plan_work(ctx, "MTH 133 problem set", hours=1, due="Wednesday, October 7 23:59")["fits"] is True
    with pytest.raises(ToolError, match="must look like"):
        plan_work(ctx, "CSE 232 project", hours=1, due="Friday")


def test_unplanned_parts_of_a_request_are_found():
    from ai.planning import unplanned_parts

    question = "Plan my week: finish my MTH problem set and my CSE project, and go to the gym 3 times."
    ctx = context(asked=question)
    assert unplanned_parts(ctx, question) == []  # nothing planned yet: not a planning answer (yet)
    plan_work(ctx, "MTH 133 problem set")
    missing = unplanned_parts(ctx, question)
    assert len(missing) == 2 and "CSE 232 project" in missing[0] and "plan_sessions" in missing[1]
    plan_work(ctx, "CSE 232 project")
    plan_sessions(ctx, "Gym", 3, 60)
    assert unplanned_parts(ctx, question) == []


def test_the_agent_reminds_once_about_a_forgotten_part(tmp_path):
    from ai.agent import run_agent
    from test_agent import FakeClient, reply

    question = "Plan my week: finish my MTH problem set and my CSE project."
    client = FakeClient([reply(tool_calls=[("plan_work", {"name": "MTH 133 problem set"})]), reply("Done: MTH planned."),
                         reply(tool_calls=[("plan_work", {"name": "CSE 232 project"})]), reply("Both planned.")])
    result = run_agent(client, "fake", context(), question, verbose=False, log_path=tmp_path / "log.jsonl")
    assert result["answer"] == "Both planned." and result["nudged"] is True
    assert "CSE 232 project" in client.requests[2]["messages"][-1]["content"]


# ---- Moves land on the day the user named (Dec 3: 10 of 54 conflict runs picked next week's day) ----

def eval_context(week: str, now: str, asked: str) -> ToolContext:
    from ai.eval_suite import WEEKS

    store = FixtureStore(data=WEEKS[week])
    tz = ZoneInfo(store.user("user-1")["timezone"])
    return ToolContext(store, "user-1", datetime.fromisoformat(now).replace(tzinfo=tz), asked=asked)


def test_tomorrow_means_tomorrow_and_the_clash_is_reported():
    from ai.planning import propose_move_event

    ctx = eval_context("priya", "2026-12-07 09:00", "Move Sunday's family call to tomorrow at 8 PM.")
    with pytest.raises(ToolError, match=r"\(2026-12-14\) isn't a day the user named \(tomorrow = Tuesday, December 8 = 2026-12-08,"):
        propose_move_event(ctx, "p14", "2026-12-14 20:00", reason="x")  # the 4B's pick: next Monday
    with pytest.raises(ToolError, match="overlaps .*tell them it clashes"):
        propose_move_event(ctx, "p14", "2026-12-08 20:00", reason="x")  # the real tomorrow: the CSE final
    propose_move_event(ctx, "p14", "2026-12-09 20:00", reason="x")  # after the clash, another day is fine


def test_a_weekday_means_the_coming_one_unless_the_user_says_next():
    from ai.planning import propose_move_event

    ctx = eval_context("maya", "2026-10-12 07:45", "Move Friday's study session to Tuesday at 3 PM.")
    with pytest.raises(ToolError, match="Tuesday = Tuesday, October 13"):
        propose_move_event(ctx, "m19", "2026-10-20 15:00", reason="x")
    later = eval_context("maya", "2026-10-12 07:45", "Move Friday's study session to next Tuesday at 3 PM.")
    propose_move_event(later, "m19", "2026-10-20 15:00", reason="x")


def test_the_freed_time_is_spelled_out_only_when_the_user_wants_to_use_it():
    from ai.planning import propose_move_event

    plain = propose_move_event(context(asked="Move my study session to Wednesday at 8 PM."), "e2", "2026-10-07 20:00",
                               reason="x")["summary"]
    reuse = propose_move_event(context(asked="Move tonight's study session to Wednesday at 8 PM and use its time for "
                                             "my MTH problem set."), "e2", "2026-10-07 20:00", reason="x")["summary"]
    assert "start '2026-10-05 19:00'" not in plain and "start '2026-10-05 19:00' and end '2026-10-05 21:00'" in reuse


# ---- Depends (Dec 7 local run): the right week, and the freed time used without asking first ----

def test_a_lookup_that_misses_the_days_the_user_named_says_so():
    from ai.planning import get_schedule_for_model

    asked = "Move my gym on Tuesday to Thursday at 8 PM."  # Monday Oct 5: Tuesday = Oct 6, Thursday = Oct 8
    wrong_week = get_schedule_for_model(context(asked=asked), "2026-10-12", "2026-10-15")
    assert wrong_week["days_not_looked_up"].startswith(
        "The user named Tuesday = Tuesday, October 6 = 2026-10-06, Thursday = Thursday, October 8 = 2026-10-08")
    half = get_schedule_for_model(context(asked=asked), "2026-10-06", "2026-10-06")
    assert "Thursday = Thursday, October 8 = 2026-10-08" in half["days_not_looked_up"] and "Tuesday" not in half["days_not_looked_up"]
    assert "days_not_looked_up" not in get_schedule_for_model(context(asked=asked), "2026-10-06", "2026-10-08")
    assert "days_not_looked_up" not in get_schedule_for_model(context(asked="Move my gym to next Tuesday."), "2026-10-12", "2026-10-15")
    assert "days_not_looked_up" not in get_schedule_for_model(context(), "2026-10-12", "2026-10-15")  # no question
    # today's weekday may mean today or a week from today: either counts as looked up
    assert "days_not_looked_up" not in get_schedule_for_model(context(asked="Anything on Monday?"), "2026-10-12", "2026-10-12")


def test_a_move_meant_to_free_time_for_work_needs_that_work_planned_too():
    from ai.planning import propose_move_event, unplanned_parts

    question = "Move my gym on Tuesday to Thursday at 8 PM, and use the time it frees up for my MTH problem set."
    ctx = context(asked=question)
    assert unplanned_parts(ctx, question) == []  # nothing made yet: no reminder
    propose_move_event(ctx, "e4", "2026-10-08 20:00", reason="x")
    [missing] = unplanned_parts(ctx, question)
    assert missing.startswith("what the user wants in the time moving Gym frees, Tuesday, October 6, 6:00 PM – 7:00 PM")
    assert "start '2026-10-06 18:00' and end '2026-10-06 19:00'" in missing and "don't ask first" in missing
    propose_new_event(ctx, "MTH problem set", "2026-10-07 18:00", "2026-10-07 19:00", "Elsewhere.")
    assert len(unplanned_parts(ctx, question)) == 1  # planned, but not in the freed time (Dec 8)
    propose_new_event(ctx, "MTH problem set part 2", "2026-10-06 18:00", "2026-10-06 19:00", "Freed by the move.")
    assert unplanned_parts(ctx, question) == []
    plain = context(asked="Move my gym on Tuesday to Thursday at 8 PM.")
    propose_move_event(plain, "e4", "2026-10-08 20:00", reason="x")
    assert unplanned_parts(plain, "Move my gym on Tuesday to Thursday at 8 PM.") == []


def test_use_a_named_day_counts_as_using_the_freed_time():
    from ai.planning import FREED_WORDS

    assert FREED_WORDS.search("Move Tuesday's study session to Thursday evening and use Tuesday evening for my PHY lab")
    assert FREED_WORDS.search("Move it to Friday and use tonight for my essay.")
    assert not FREED_WORDS.search("Move Tuesday's study session to Thursday evening.")


def test_an_end_on_the_next_day_is_explained_not_called_late_at_night():
    """Dec 8: start '2026-10-03 15:00', end '2026-10-04 09:00' was refused as "3:00 PM – 9:00 AM is very late at
    night", and the 4B sent it again and again."""
    ctx = context()
    with pytest.raises(ToolError, match=r"the end \(2026-10-07 16:00\) is on a later day than the start "
                                        r"\(2026-10-06 15:00\), so this would last 25 h.*Did you mean end '2026-10-06 16:00'"):
        propose_new_event(ctx, "Essay", "2026-10-06 15:00", "2026-10-07 16:00", "x")
    with pytest.raises(ToolError, match="on a later day") as error:
        propose_new_event(ctx, "Essay", "2026-10-06 15:00", "2026-10-07 09:00", "x")
    assert "Did you mean" not in str(error.value)  # 9 AM on the same day is before the start: no guess
    with pytest.raises(ToolError, match=r"Tuesday, October 6, 11:30 PM – Wednesday, October 7, 12:30 AM is very late"):
        propose_new_event(ctx, "Essay", "2026-10-06 23:30", "2026-10-07 00:30", "x")  # short and late: the old message


def test_a_range_names_the_end_day_only_when_it_differs():
    from ai.planning import describe_range

    day = datetime(2026, 10, 6, 22, 0, tzinfo=DETROIT)
    assert describe_range(day, day + timedelta(hours=1)) == "Tuesday, October 6, 10:00 PM – 11:00 PM"
    assert describe_range(day, day + timedelta(hours=2)) == "Tuesday, October 6, 10:00 PM – 12:00 AM"  # midnight
    assert describe_range(day, day + timedelta(hours=9)) == "Tuesday, October 6, 10:00 PM – Wednesday, October 7, 7:00 AM"
