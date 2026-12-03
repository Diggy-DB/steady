"""Can the planning tools solve the weak eval categories? Plays the calls a model SHOULD make with plan_sessions and
plan_work (read off each question by hand-written rules) through the real tools and scores them with the real checks.

This measures the tools, not the model: a case that fails here can't be passed by any model using the tools as
meant, so the tool (or the case) needs fixing first. The answer is the tool's own note, as a model relaying it.

    uv run scripts/check_plan_tools.py          # tight, goal and plan: pass/fail per case, then totals
"""

import json
import re
import sys
from datetime import datetime
from zoneinfo import ZoneInfo

from ai.agent import run_tool
from ai.eval_generated import GENERATED
from ai.eval_suite import CASES
from ai.evals import Transcript, score
from ai.schedule import FixtureStore, ToolContext

NUMBERS = {"once": 1, "twice": 2, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7}
ACTIVITY = {"work out": "Gym", "gym": "Gym", "go swimming": "Swim", "do yoga": "Yoga", "practice guitar": "Guitar practice",
            "get coffee with friends": "Coffee with friends", "study": "Study", "run": "Run", "going running": "Run",
            "go running": "Run"}


def times_in(text: str) -> int:
    m = re.search(r"\b(\d+|one|two|three|four|five|six|seven)\s+times\b|\b(once|twice)\b", text)
    word = m.group(1) or m.group(2)
    return int(word) if word.isdigit() else NUMBERS[word]


def activity_in(text: str) -> str:
    return next(name for phrase, name in ACTIVITY.items() if re.search(rf"\b{phrase}\b", text))


def minutes_in(text: str) -> int:
    m = re.search(r"(\d+)\s*min", text)
    return int(m.group(1)) if m else 60


def task(data: dict, words: str) -> dict:
    return next(t for t in data["tasks"] if words.lower() in t["name"].lower())


def work_call(data: dict, words: str, due: str | None = None) -> tuple:
    t = task(data, words)
    hours = int(t["description"].split()[1])
    return ("plan_work", {"name": t["name"], "hours": hours, "due": due or f"{t['due']} 23:59"})


def goal_call(text: str) -> tuple:
    every_weekday = "every weekday" in text
    return ("plan_sessions", {"name": activity_in(text), "times": 5 if every_weekday else times_in(text),
                              "minutes": minutes_in(text), "days": "weekdays" if every_weekday else "any"})


# The hand-written cases, call by call.
HAND = {
    "tight/alex_due_tonight": lambda d: [("plan_work", {"name": "Assignment", "hours": 3, "due": "2026-10-05 23:59"})],
    "tight/maya_problem_set_due_tomorrow": lambda d: [work_call(d, "CHM")],
    "tight/priya_review_before_final": lambda d: [("plan_work", {"name": "CSE 331 final review", "hours": 4,
                                                                 "due": "2026-12-08 19:45"})],
    "tight/chris_too_much_today": lambda d: [("plan_work", {"name": "Work before the flight", "hours": 8,
                                                            "due": "2026-11-25 18:00"})],
    "plan/alex_week": lambda d: [("plan_sessions", {"name": "Gym", "times": 3, "minutes": 60}),
                                 work_call(d, "MTH"), work_call(d, "CSE")],
    "plan/maya_week": lambda d: [work_call(d, "CHM"), work_call(d, "BIO"), work_call(d, "essay"),
                                 ("plan_sessions", {"name": "Run", "times": 2, "minutes": 60})],
    "plan/riley_week": lambda d: [work_call(d, "MTH"), work_call(d, "PHY"),
                                  ("plan_sessions", {"name": "Gym", "times": 2, "minutes": 60, "in_addition": True})],
    "plan/priya_finals_prep": lambda d: [
        ("plan_work", {"name": "CSE 331 review", "hours": 4, "due": "2026-12-08 19:45"}),
        ("plan_work", {"name": "MTH 309 practice", "hours": 2, "due": "2026-12-10 12:45"}),
        ("plan_work", {"name": "Pack for winter break", "hours": 1, "due": "2026-12-11 23:59"})],
}


def calls_for(scenario) -> list[tuple]:
    q, d = scenario.question, scenario.data
    if scenario.name in HAND:
        return HAND[scenario.name](d)
    if scenario.category == "goal":
        return [goal_call(q)]
    if scenario.category == "tight":
        m = re.search(r"(\d+) hours", q)
        work = re.search(r"my (.+?)(?: done today|\. Can)", q).group(1)
        return [("plan_work", {"name": work, "hours": int(m.group(1)), "due": f"{scenario.now[:10]} 23:59"})]
    if scenario.category == "plan":
        names = re.search(r"get my (.+?) and my (.+?) done", q).groups()
        return [work_call(d, n) for n in names] + [("plan_sessions", {**goal_call(q)[1], "minutes": 60})]
    raise ValueError(scenario.name)


def play(scenario, calls) -> Transcript:
    store = FixtureStore(data=scenario.data)
    tz = ZoneInfo(store.user(scenario.user_id)["timezone"])
    ctx = ToolContext(store, scenario.user_id, datetime.fromisoformat(scenario.now).replace(tzinfo=tz), asked=scenario.question)
    done = [{"name": n, "arguments": json.dumps(a), "result": run_tool(ctx, n, json.dumps(a))} for n, a in calls]
    notes = []
    for c in done:
        try:
            notes.append(json.loads(c["result"]).get("note", ""))
        except json.JSONDecodeError:
            notes.append(c["result"])
    return Transcript(answer=" ".join(notes), tool_calls=done, suggestions=store.suggestions(scenario.user_id, "PENDING"),
                      rounds=len(calls) + 1)


def main() -> int:
    scenarios = [c.scenario for c in CASES] + list(GENERATED)
    wanted = [s for s in scenarios if s.category in ("tight", "goal", "plan")]
    totals: dict[str, list[int]] = {}
    for s in wanted:
        transcript = play(s, calls_for(s))
        failures = score(s.checks, transcript)
        totals.setdefault(s.category, [0, 0])
        totals[s.category][0] += not failures
        totals[s.category][1] += 1
        if failures or "-v" in sys.argv:
            print(f"{'PASS' if not failures else 'FAIL'}  {s.name}: {'; '.join(failures)}")
            for c in transcript.tool_calls:
                print(f"      {c['name']}({c['arguments']}) -> {c['result'][:400]}")
    for category, (passed, n) in sorted(totals.items()):
        print(f"{category:6} {passed}/{n}")
    return 0 if all(p == n for p, n in totals.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
