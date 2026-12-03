"""Tests for weekly goals and "Plan my week" (ai/src/ai/weekly.py), on Alex's fixture week: Monday Oct 5 2026, 6:30 PM
in Detroit; gym Tuesday 6-7 PM; tasks MTH 133 problem set (3 h, due Thursday) and CSE 232 project (3 h, due Friday)."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

import ai.server
from ai.schedule import FixtureStore, ToolContext
from ai.weekly import plan_week, week_to_plan

DETROIT = ZoneInfo("America/Detroit")
NOW = datetime(2026, 10, 5, 18, 30, tzinfo=DETROIT)
GOALS = [{"goal_id": 1, "user_id": "user-1", "activity": "Gym", "times": 3, "minutes": 60, "days": "any", "active": True},
         {"goal_id": 2, "user_id": "user-1", "activity": "Yoga", "times": 2, "minutes": 45, "days": "any", "active": True},
         {"goal_id": 3, "user_id": "user-1", "activity": "Swim", "times": 5, "minutes": 30, "days": "any", "active": False}]


def context(now: datetime = NOW, goals=GOALS) -> ToolContext:
    store = FixtureStore()
    store.data["weekly_goals"] = [dict(g) for g in goals]
    return ToolContext(store, "user-1", now)


def made(ctx: ToolContext) -> list[dict]:
    return [s["proposed_change"] for s in ctx.store.suggestions("user-1", "PENDING")]


def test_plan_my_week_fills_the_goals_and_the_work_due():
    ctx = context()
    result = plan_week(ctx)
    names = [c["name"] for c in made(ctx)]
    assert names.count("Gym") == 2  # 3 a week, Tuesday's counts
    assert names.count("Yoga") == 2
    assert "Swim" not in names  # a paused goal
    assert sum(1 for n in names if n == "MTH 133 problem set") >= 1 and sum(1 for n in names if n == "CSE 232 project") >= 1
    assert result["suggested"] == len(names) and "Review them in Suggestions" in result["summary"]
    for change in made(ctx):  # all inside this week, after now
        start = datetime.fromisoformat(change["start"])
        assert NOW < start < datetime(2026, 10, 12, tzinfo=DETROIT)


def test_pressing_it_again_adds_nothing():
    ctx = context()
    plan_week(ctx)
    before = len(made(ctx))
    again = plan_week(ctx)
    assert again["suggested"] == 0 and len(made(ctx)) == before and "already planned" in again["summary"]


def test_on_sunday_evening_it_plans_the_coming_week():
    sunday = datetime(2026, 10, 11, 19, 0, tzinfo=DETROIT)
    assert week_to_plan(sunday).date().isoformat() == "2026-10-12"
    assert week_to_plan(sunday - timedelta(hours=3)).date().isoformat() == "2026-10-05"  # Sunday afternoon: this week


def test_a_task_with_blocks_already_is_left_alone():
    ctx = context(goals=[])
    ctx.store.data["events"].append({"event_id": "e99", "user_id": "user-1", "name": "Work on MTH 133 problem set",
                                     "start": "2026-10-06T09:00:00-04:00", "end": "2026-10-06T12:00:00-04:00",
                                     "changeable": True})
    plan_week(ctx)
    assert "MTH 133 problem set" not in [c["name"] for c in made(ctx)]


def test_nothing_to_plan_says_how_to_start():
    ctx = context(goals=[])
    ctx.store.data["tasks"] = []
    assert "Add weekly goals in Settings" in plan_week(ctx)["summary"]


def test_the_endpoint(monkeypatch):
    monkeypatch.setattr(ai.server, "STORE", "fixture")
    store = FixtureStore()
    store.data["weekly_goals"] = [dict(g) for g in GOALS]
    monkeypatch.setattr(ai.server, "demo_store", store)
    result = TestClient(ai.server.app).post("/plan-week").json()
    assert result["suggested"] > 0 and result["week"].startswith("Monday, October 5")


def test_forget_everything_before_an_account_is_deleted(monkeypatch):
    """DELETE /memories (Settings › Delete my account): forgets only the signed-in user's memories."""
    monkeypatch.setattr(ai.server, "STORE", "fixture")

    class FakeMemory:
        def __init__(self):
            self.asked = []

        def forget_all(self, user_id):
            self.asked.append(user_id)
            return 3

    fake = FakeMemory()
    monkeypatch.setattr(ai.server, "memory", fake)
    api = TestClient(ai.server.app)
    assert api.delete("/memories", headers={"X-User-Id": "user-2"}).json() == {"forgotten": 3} and fake.asked == ["user-2"]
    monkeypatch.setattr(ai.server, "memory", None)
    assert api.delete("/memories").json() == {"forgotten": 0}  # memory off: nothing to forget
