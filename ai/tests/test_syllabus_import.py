"""Tests for src/ai/syllabus.py: the code that turns a syllabus into suggestions. A fake client plays the
model, so these test what code does with the model's (sometimes wrong) answers."""

import json
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from ai import syllabus
from ai.schedule import FixtureStore, ToolContext, ToolError
from test_agent import FakeClient, reply

FIXTURES = Path(__file__).parents[1] / "fixtures" / "syllabi"
NOW = datetime(2026, 12, 15, 10, 0, tzinfo=ZoneInfo("America/Detroit"))
TRUTH = json.loads((FIXTURES / "truth.json").read_text())
TEXT = "CSE 260 Spring 2027. Lectures Tue/Thu 12:40-2:00 PM. HW 1 (Fri 1/22) due 11:59 PM. MIDTERM 1 in class (Thu 2/18)."


def answer(**overrides) -> dict:
    data = {"course": "CSE 260: Discrete Structures", "term": "Spring 2027", "term_start": "2027-01-11",
            "term_end": "2027-04-30",
            "meetings": [{"kind": "lecture", "days": ["Tue", "Thu"], "start": "12:40 PM", "end": "2:00 PM"}],
            "no_class": [{"start": "2027-03-08", "end": "2027-03-12", "reason": "spring break"}],
            "items": [{"title": "Homework 1", "kind": "assignment", "date": "2027-01-22", "time": "11:59 PM"},
                      {"title": "Midterm Exam 1", "kind": "exam", "date": "2027-02-18", "time": "12:40 PM", "end_time": "2:00 PM"}]}
    return {**data, **overrides}


def item(checked, title) -> dict:
    return next(i for i in checked.items if title in i["title"])


def test_a_good_answer_passes_unchanged():
    checked = syllabus.check(answer(), NOW, TEXT)
    hw, exam = item(checked, "Homework 1"), item(checked, "Midterm")
    assert (hw["title"], hw["kind"], hw["start"].strftime("%Y-%m-%d %H:%M")) == ("CSE 260 Homework 1", "deadline", "2027-01-22 23:59")
    assert (exam["kind"], exam["start"].hour, exam["end"].strftime("%H:%M")) == ("event", 12, "14:00")
    assert not checked.dropped and not hw["notes"] and not exam["notes"]


def test_wrong_year_is_set_to_the_semesters():
    # the 4B read a photo's dates as 2026, so everything was "already over"
    data = answer(items=[{"title": "WebWork 1", "kind": "assignment", "date": "2026-01-19", "time": "11:59 PM"}])
    checked = syllabus.check(data, NOW, "MTH 234 Spring 2027 Schedule ... WW1 Tue 1/19")
    assert item(checked, "WebWork 1")["start"].date() == date(2027, 1, 19)
    assert any("2027" in n for n in checked.notes)


def test_without_any_year_a_past_date_moves_to_next_year():
    data = answer(term=None, term_start=None, term_end=None, course="Physics",
                  items=[{"title": "PS 1", "kind": "assignment", "date": "2026-01-20", "time": "11:30 AM"}])
    assert item(syllabus.check(data, NOW, None), "PS 1")["start"].date() == date(2027, 1, 20)


def test_eleven_fifty_nine_without_pm_becomes_pm():
    data = answer(items=[{"title": "HW 1", "kind": "assignment", "date": "2027-01-22", "time": "11:59"}])
    assert item(syllabus.check(data, NOW, TEXT), "HW 1")["start"].strftime("%H:%M") == "23:59"  # the text says PM
    assert item(syllabus.check(data, NOW, None), "HW 1")["start"].strftime("%H:%M") == "23:59"  # a photo: assumed


def test_an_exam_without_times_gets_the_class_time():
    data = answer(items=[{"title": "Midterm 1", "kind": "exam", "date": "2027-02-18", "time": None}])
    exam = item(syllabus.check(data, NOW, TEXT), "Midterm 1")
    assert (exam["start"].strftime("%H:%M"), exam["end"].strftime("%H:%M")) == ("12:40", "14:00")
    assert "class schedule" in exam["notes"][0]


def test_an_exam_with_only_a_start_gets_a_guessed_end():
    data = answer(items=[{"title": "Final Exam", "kind": "exam", "date": "2027-05-04", "time": "10:00 AM"}])
    final = item(syllabus.check(data, NOW, "Final 5/4"), "Final")
    assert final["end"].strftime("%H:%M") == "12:00" and "guessed" in final["notes"][0]


def test_twelve_hour_end_without_pm_is_fixed():
    data = answer(items=[{"title": "Final Exam", "kind": "exam", "date": "2027-05-05", "time": "12:45", "end_time": "2:45"}])
    assert item(syllabus.check(data, NOW, "5/5"), "Final")["end"].strftime("%H:%M") == "14:45"


def test_impossible_past_and_duplicate_items_are_left_out():
    data = answer(items=[{"title": "Quiz", "kind": "quiz", "date": "2027-02-29", "time": "9:00 AM"},
                         {"title": "HW 0", "kind": "assignment", "date": "2026-12-01", "time": "11:59 PM"},
                         {"title": "HW 1", "kind": "assignment", "date": "2027-01-22", "time": "11:59 PM"},
                         {"title": "HW 1", "kind": "assignment", "date": "2027-01-22", "time": "11:59 PM"}])
    checked = syllabus.check(data, NOW, "1/22")
    assert [i["title"] for i in checked.items] == ["CSE 260 HW 1"]
    assert any("isn't a real date" in d for d in checked.dropped)


def test_dates_missing_from_the_text_are_flagged_not_dropped():
    data = answer(items=[{"title": "HW 9", "kind": "assignment", "date": "2027-04-09", "time": "11:59 PM"}])
    hw = item(syllabus.check(data, NOW, TEXT), "HW 9")
    assert "please check" in hw["notes"][0]


def test_weekly_class_skips_the_break():
    checked = syllabus.check(answer(), NOW, TEXT)
    lecture = checked.meetings[0]
    assert lecture["name"] == "CSE 260 Lecture" and lecture["skip_dates"] == ["2027-03-09", "2027-03-11"]


def test_suggestions_are_created_for_items_and_classes():
    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    ids = syllabus.suggest(ctx, syllabus.check(answer(), NOW, TEXT))
    changes = [s["proposed_change"] for s in ctx.store.suggestions("user-1")]
    assert len(ids) == 3
    assert changes[2]["recurrence_rule"] == "FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20270430;X-SKIP=20270309,20270311"
    assert changes[2]["start"].startswith("2027-01-12T12:40")  # the first Tuesday


def test_a_deadline_becomes_a_task_and_an_exam_an_event():
    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    syllabus.suggest(ctx, syllabus.check(answer(), NOW, TEXT))
    hw, exam, lecture = ctx.store.suggestions("user-1")
    assert hw["type"] == "CREATE_TASK" and hw["proposed_change"]["due"].startswith("2027-01-22T23:59")
    assert "start" not in hw["proposed_change"]
    assert exam["type"] == "CREATE_EVENT" and exam["proposed_change"]["end"].startswith("2027-02-18T14:00")
    assert all(s["proposed_change"]["source"] == "syllabus" for s in (hw, exam, lecture))


def test_accepting_everything_from_a_syllabus_works_even_though_the_exam_is_during_class():
    from ai.planning import recheck

    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    syllabus.suggest(ctx, syllabus.check(answer(), NOW, TEXT))
    for s in reversed(ctx.store.suggestions("user-1")):  # the weekly class first, then the in-class exam
        assert recheck(ctx, s) == []
        ctx.store.apply(s)
        ctx.store.set_status(s["suggestion_id"], "ACCEPTED")
    task = next(t for t in ctx.store.data["tasks"] if t["name"] == "CSE 260 Homework 1")
    assert task["due"] == "2027-01-22" and task["description"].startswith("Due 11:59 PM")
    week = ctx.store.events("user-1", datetime(2027, 2, 15, tzinfo=NOW.tzinfo), datetime(2027, 2, 20, tzinfo=NOW.tzinfo))
    assert [(e["name"], e["start"][:16]) for e in week] == [
        ("CSE 260 Lecture", "2027-02-16T12:40"), ("CSE 260 Lecture", "2027-02-18T12:40"),
        ("CSE 260 Midterm Exam 1", "2027-02-18T12:40")]


def test_a_deadline_that_passed_cant_be_accepted():
    from ai.planning import recheck

    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    syllabus.suggest(ctx, syllabus.check(answer(), NOW, TEXT))
    hw = ctx.store.suggestions("user-1")[0]
    later = ToolContext(store=ctx.store, user_id="user-1", now=datetime(2027, 1, 23, 9, 0, tzinfo=NOW.tzinfo))
    assert "has passed" in recheck(later, hw)[0]


def test_digital_pdf_is_read_as_text():
    pages = syllabus.load_pages((FIXTURES / "a_cse260.pdf").read_bytes(), "a_cse260.pdf")
    assert len(pages) == 3 and syllabus.has_text(pages) and "MIDTERM 1" in pages[2].text


def test_scans_and_photos_are_read_as_images():
    scan = syllabus.load_pages((FIXTURES / "d_phy183_scan.pdf").read_bytes(), "d_phy183_scan.pdf")
    photo = syllabus.load_pages((FIXTURES / "c_mth234_photo.jpg").read_bytes(), "c_mth234_photo.jpg")
    assert not syllabus.has_text(scan) and not syllabus.has_text(photo) and photo[0].mime == "image/jpeg"


def test_import_runs_the_whole_pipeline():
    client = FakeClient([reply("Here it is:\n```json\n" + json.dumps(answer()) + "\n```")])
    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    result = syllabus.import_syllabus(ctx, syllabus.Reader(client, "fake"), (FIXTURES / "a_cse260.pdf").read_bytes(), "a.pdf")
    assert result["read_as"] == "text" and len(result["suggestion_ids"]) == 3
    assert "MIDTERM 1" in client.requests[0]["messages"][0]["content"][0]["text"]  # the text layer went to the model
    assert result["items"][1] == "CSE 260 Midterm Exam 1 (Thu Feb 18, 12:40 PM-2:00 PM)"


def test_photos_go_to_the_ocr_model_first_when_there_is_one():
    client = FakeClient([reply("MTH 234 Spring 2027 ... WW1 Tue 1/19"), reply(json.dumps(answer()))])
    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    reader = syllabus.Reader(client, "reader", ocr_model="ocr")
    result = syllabus.import_syllabus(ctx, reader, (FIXTURES / "c_mth234_photo.jpg").read_bytes(), "c.jpg")
    assert [r["model"] for r in client.requests] == ["ocr", "reader"] and result["read_as"] == "ocr"


def test_an_unreadable_answer_is_a_tool_error():
    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    with pytest.raises(ToolError, match="couldn't read"):
        syllabus.import_syllabus(ctx, syllabus.Reader(FakeClient([reply("Sorry, I can't.")]), "fake"),
                                 (FIXTURES / "c_mth234_photo.jpg").read_bytes(), "c.jpg")


def test_reader_settings_match_the_server():
    ollama = syllabus.Reader.for_server(type("C", (), {"base_url": "http://localhost:11434/v1"})(), "m")
    vllm = syllabus.Reader.for_server(type("C", (), {"base_url": "https://pod-8000.proxy.runpod.net/v1"})(), "m")
    assert ollama.extra_body["reasoning_effort"] == "none"
    assert vllm.extra_body["chat_template_kwargs"] == {"enable_thinking": False}


def test_a_quiz_without_a_time_on_a_class_day_is_held_in_class():
    data = answer(meetings=[{"kind": "recitation", "days": ["Wed"], "start": "3:00 PM", "end": "3:50 PM"}],
                  items=[{"title": "Quiz 1", "kind": "quiz", "date": "2027-02-03", "time": None},
                         {"title": "Online quiz", "kind": "quiz", "date": "2027-02-07", "time": None}])
    checked = syllabus.check(data, NOW, "Quiz 1 in recitation (Wed 2/3), online quiz 2/7")
    assert item(checked, "Quiz 1")["start"].strftime("%H:%M") == "15:00" and item(checked, "Quiz 1")["kind"] == "event"
    assert item(checked, "Online quiz")["start"].strftime("%H:%M") == "23:59"  # a Sunday: no class, so a deadline


def test_a_series_is_numbered_by_code():
    data = answer(items=[{"title": "Online quiz", "kind": "quiz", "dates": ["2027-01-17", "2027-01-24", "2027-01-31"],
                          "time": "11:59 PM"}])
    checked = syllabus.check(data, NOW, "quizzes due January 17, January 24, January 31")
    assert [(i["title"], i["start"].day) for i in checked.items] == [
        ("CSE 260 Online quiz 1", 17), ("CSE 260 Online quiz 2", 24), ("CSE 260 Online quiz 3", 31)]


def test_dates_in_the_text_that_were_not_imported_are_reported():
    text = "Spring 2027. Quizzes due January 17, January 24 and 1/31. Break March 8-12. Drop deadline Feb. 3."
    data = answer(items=[{"title": "Quiz 1", "kind": "quiz", "date": "2027-01-17", "time": "11:59 PM"}],
                  no_class=[{"start": "2027-03-08", "end": "2027-03-12"}])
    checked = syllabus.check(data, NOW, text)
    assert syllabus.not_imported(text, data, checked, NOW) == ["Sun Jan 24", "Sun Jan 31", "Wed Feb 3"]


def test_a_series_named_after_its_first_item_is_renumbered():
    raw = [{"title": "Online quiz 1", "kind": "quiz", "dates": ["2027-01-17", "2027-01-24"], "time": "11:59 PM"},
           {"title": "Final", "kind": "exam", "dates": ["2027-05-03"], "time": "7:45 AM", "end_time": "9:45 AM"}]
    assert [(i["title"], i["date"]) for i in syllabus.expand_series(raw)] == [
        ("Online quiz 1", "2027-01-17"), ("Online quiz 2", "2027-01-24"), ("Final", "2027-05-03")]


@pytest.mark.parametrize("written", ["2/18", "02/18/2027", "2027-02-18", "February 18", "Feb. 18th", "18 February",
                                     "the 18th of February", "Feb 18"])
def test_dates_are_recognized_however_they_are_written(written):
    assert syllabus.mentions_date(f"Exam on {written}.", date(2027, 2, 18))
    assert date(2027, 2, 18) in syllabus.dates_in_text(f"Exam on {written}.", (date(2027, 1, 1), date(2027, 6, 30)))


def test_a_different_date_is_not_recognized():
    assert not syllabus.mentions_date("Exam on 2/19 and February 28.", date(2027, 2, 18))


def test_a_big_sideways_phone_photo_is_turned_upright_and_shrunk():
    import io

    from PIL import Image

    photo = Image.new("RGB", (4000, 3000), "white")
    exif = photo.getexif()
    exif[274] = 6  # "rotate 90° to show": how phones save a photo taken upright
    buffer = io.BytesIO()
    photo.save(buffer, format="JPEG", exif=exif)
    [page] = syllabus.load_pages(buffer.getvalue(), "photo.jpg")
    shown = Image.open(io.BytesIO(page.image))
    assert shown.size == (1200, 1600) and page.mime == "image/jpeg"


def test_a_small_upright_photo_is_sent_as_it_is():
    data = (FIXTURES / "c_mth234_photo.jpg").read_bytes()
    assert syllabus.load_pages(data, "c_mth234_photo.jpg")[0].image == data


def test_a_long_scan_is_refused_with_advice():
    pages = [syllabus.Page(text="", image=b"x")] * (syllabus.MAX_IMAGE_PAGES + 1)
    with pytest.raises(ToolError, match="send the pages with the schedule"):
        syllabus.read(syllabus.Reader(None, "fake", None, {}), pages)


@pytest.mark.parametrize("segment,days", [
    ("Lectures Tuesday & Thursday, 12:40 - 2:00 PM", {"Tue", "Thu"}),
    ("Lectures meet Monday, Wednesday and Friday from 9:10 to 10:00 AM", {"Mon", "Wed", "Fri"}),
    ("We meet Tuesdays and Thursdays from 11:30 a.m.", {"Tue", "Thu"}),
    ("Class meets Monday through Thursday, 10:00-11:50 AM", {"Mon", "Tue", "Wed", "Thu"}),
    ("Lecture MWF 10:20-11:10 AM", {"Mon", "Wed", "Fri"}),
    ("TTh 2:40-4:00 PM", {"Tue", "Thu"}),
    ("TR 8:30", {"Tue", "Thu"}),
    ("M/W/F 9:10", {"Mon", "Wed", "Fri"}),
    ("Mon-Fri 8:00 AM", {"Mon", "Tue", "Wed", "Thu", "Fri"}),
    ("M-F 8:00 AM", {"Mon", "Tue", "Wed", "Thu", "Fri"}),
    ("Tues & Thurs 1:00 PM", {"Tue", "Thu"}),
    ("Room W101, 10:20 AM, A102 Wells Hall", set()),  # no days here, and "W" or "AM" aren't days
])
def test_days_written_in_the_syllabus(segment, days):
    assert syllabus.days_in(segment) == days


def test_meeting_days_the_model_misread_are_corrected_from_the_text():
    # The real bug: a Tue/Thu (or MWF) class read as every weekday.
    checked = syllabus.check(answer(meetings=[{"kind": "lecture", "days": ["Mon", "Tue", "Wed", "Thu", "Fri"],
                                               "start": "12:40 PM", "end": "2:00 PM"}]), NOW, TEXT)
    assert checked.meetings[0]["days"] == ["Tue", "Thu"]
    assert any("days corrected to Tue/Thu" in n for n in checked.notes)


def test_two_meetings_at_the_same_time_keep_their_own_days():
    text = "MTH 132. Lecture MWF 10:20-11:10 AM; recitation Thursday 10:20-11:10 AM. Spring 2027."
    meetings = [{"kind": "lecture", "days": ["Mon", "Tue", "Wed", "Thu", "Fri"], "start": "10:20 AM", "end": "11:10 AM"},
                {"kind": "recitation", "days": ["Mon"], "start": "10:20 AM", "end": "11:10 AM"}]
    checked = syllabus.check(answer(meetings=meetings), NOW, text)
    assert [m["days"] for m in checked.meetings] == [["Mon", "Wed", "Fri"], ["Thu"]]


def test_photos_keep_the_days_as_read():  # no text to check against
    meetings = [{"kind": "lecture", "days": ["Mon", "Wed"], "start": "12:40 PM", "end": "2:00 PM"}]
    assert syllabus.check(answer(meetings=meetings), NOW, None).meetings[0]["days"] == ["Mon", "Wed"]


def test_an_old_syllabus_adds_no_weekly_classes():
    old = answer(term="Fall 2024", term_start="2024-08-26", term_end="2024-12-13", no_class=[])
    checked = syllabus.check(old, NOW, TEXT.replace("Spring 2027", "Fall 2024"))
    assert checked.meetings == [] and any("semester ended on December 13, 2024" in d for d in checked.dropped)


def test_every_text_syllabus_gives_the_right_days():
    for name, truth in TRUTH.items():
        if not name.endswith(".pdf"):
            continue
        pages = syllabus.load_pages((FIXTURES / name).read_bytes(), name)
        if syllabus.has_text(pages):
            text = "\n\n".join(p.text for p in pages)
            for m in truth["meetings"]:
                assert syllabus.days_from_text(text, m["kind"], m["start"]) == m["days"], (name, m)


# --- A personal schedule: repeating rows, each with its own days, first date and last date (Dec 20) ---------------
# Shaped like a real upload's text layer: a long name wraps onto the next line, "(next day)" and "Every day" sit on
# their own lines, and each row ends with its first and last date. The rows are made up.
SCHEDULE_TEXT = """Study Plan: 2027-01-04 to 2027-01-31
Every day
Event Time Repeats on First date Repeat until
Morning run: easy pace, then stretch 6:30 AM – 7:00 AM Every day 2027-01-04 2027-01-31
Sleep (8 hours) 11:00 PM – 7:00 AM
(next day)
Every day 2027-01-04 2027-01-31
Weekdays
Event Time Repeats on First date Repeat until
Piano: scales 8:00 AM – 9:00 AM Mon, Tue, Wed, Thu,
Fri 2027-01-04 2027-01-29
Piano: recital pieces 8:00 AM – 9:00 AM Saturday 2027-01-09 2027-01-30
Job applications (block 1): research companies, write cover
letters
9:00 AM – 10:00 AM Mon–Sat 2027-01-04 2027-01-30
"""
EVERY_DAY = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def schedule(**overrides) -> dict:
    row = lambda title, days, start, end, first, until: {"kind": "other", "title": title, "days": days, "start": start,  # noqa: E731
                                                         "end": end, "first_date": first, "until": until}
    data = {"course": "Study Plan", "term": "Winter Break 2027", "term_start": "2027-01-04", "term_end": "2027-01-31",
            "meetings": [row("Morning run", EVERY_DAY, "6:30 AM", "7:00 AM", "2027-01-04", "2027-01-31"),
                         row("Sleep", EVERY_DAY, "11:00 PM", "7:00 AM", "2027-01-04", "2027-01-31"),
                         row("Piano scales", ["Mon", "Tue", "Wed", "Thu"], "8:00 AM", "9:00 AM", "2027-01-04", "2027-01-29"),
                         row("Piano recital pieces", ["Sat"], "8:00 AM", "9:00 AM", "2027-01-09", "2027-01-30"),
                         row("Job applications (block 1)", EVERY_DAY, "9:00 AM", "10:00 AM", "2027-01-04", "2027-01-30")],
            "no_class": [], "items": []}
    return {**data, **overrides}


def meetings_by_name(checked) -> dict:
    return {m["name"]: m for m in checked.meetings}


def test_a_schedules_rows_repeat_from_their_own_first_day_to_their_own_last():
    rows = meetings_by_name(syllabus.check(schedule(), NOW, SCHEDULE_TEXT))
    assert set(rows) == {"Morning run", "Sleep", "Piano scales", "Piano recital pieces", "Job applications (block 1)"}
    assert rows["Morning run"]["days"] == EVERY_DAY and rows["Morning run"]["routine"]
    recital = rows["Piano recital pieces"]
    assert (recital["days"], recital["first_day"], recital["last_day"]) == (["Sat"], date(2027, 1, 9), date(2027, 1, 30))


def test_a_rows_days_are_checked_against_its_own_line_in_the_text():
    checked = syllabus.check(schedule(), NOW, SCHEDULE_TEXT)
    rows = meetings_by_name(checked)
    assert rows["Job applications (block 1)"]["days"] == EVERY_DAY[:6]  # read as every day; the row says Mon–Sat
    assert rows["Piano scales"]["days"] == EVERY_DAY[:5]  # "Fri" wrapped onto the next line, and the model missed it
    assert rows["Piano recital pieces"]["days"] == ["Sat"]  # same times, but its own row
    assert rows["Sleep"]["days"] == EVERY_DAY  # "Every day" two lines below the times
    assert any("Job applications (block 1): days corrected to Mon/Tue/Wed/Thu/Fri/Sat" in n for n in checked.notes)


def test_row_days_needs_the_rows_title_and_times():
    assert syllabus.row_days(SCHEDULE_TEXT, "Morning run", "06:30", "07:00") == EVERY_DAY
    assert syllabus.row_days(SCHEDULE_TEXT, "Cooking", "06:30", "07:00") is None  # no word of the title in that row
    assert syllabus.row_days(SCHEDULE_TEXT, "Morning run", "06:30", "08:00") is None  # not these times


def test_sleep_runs_overnight_on_every_day_it_repeats():
    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    checked = syllabus.check(schedule(), NOW, SCHEDULE_TEXT)
    assert meetings_by_name(checked)["Sleep"]["overnight"]
    syllabus.suggest(ctx, checked)
    sleep = next(s for s in ctx.store.suggestions("user-1") if s["proposed_change"]["name"] == "Sleep")
    change = sleep["proposed_change"]
    assert (change["start"][:16], change["end"][:16]) == ("2027-01-04T23:00", "2027-01-05T07:00")
    assert change["recurrence_rule"] == "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;UNTIL=20270131" and change["routine"]
    ctx.store.apply(sleep)
    nights = ctx.store.events("user-1", datetime(2027, 1, 10, 12, tzinfo=NOW.tzinfo), datetime(2027, 1, 11, 12, tzinfo=NOW.tzinfo))
    assert [(e["start"][:16], e["end"][:16]) for e in nights] == [("2027-01-10T23:00", "2027-01-11T07:00")]


def test_a_schedules_names_and_items_get_no_name_in_front():
    data = schedule(items=[{"title": "Mock interview", "kind": "other", "date": "2027-01-20", "time": "3:00 PM", "end_time": "4:00 PM"}])
    checked = syllabus.check(data, NOW, SCHEDULE_TEXT)
    assert "Morning run" in meetings_by_name(checked) and checked.items[0]["title"] == "Mock interview"
    coded = syllabus.check(answer(meetings=[{"kind": "other", "title": "Study group", "days": ["Fri"], "start": "3:00 PM",
                                             "end": "4:00 PM"}]), NOW, TEXT)
    assert [m["name"] for m in coded.meetings] == ["CSE 260 Study group"]  # a course code is still added
    assert item(coded, "Homework 1")["title"] == "CSE 260 Homework 1"


def test_a_row_none_of_whose_days_fall_in_its_dates_is_left_out():
    data = schedule(meetings=[{"kind": "other", "title": "Swim", "days": ["Tue"], "start": "6:00 PM", "end": "7:00 PM",
                               "first_date": "2027-01-04", "until": "2027-01-04"}])  # a Monday
    checked = syllabus.check(data, NOW, SCHEDULE_TEXT)
    assert checked.meetings == [] and any(d.startswith("Swim: none of its days") for d in checked.dropped)


def test_a_winter_break_isnt_a_semester_and_dates_written_with_a_year_keep_it():
    # The upload titled "Winter Break Schedule: 2026-12-21 ..." was read as the semester "Winter 2026" (Jan-Feb 2026),
    # so every 2026-12-.. date was moved to 2025 and left out as already over.
    text = "Winter Break Schedule: 2026-12-21 to 2027-01-18\nGym 6:00 PM – 7:00 PM Monday 2026-12-21 2027-01-18"
    assert syllabus.semester_window({}, text) is None
    assert syllabus.semester_window({}, "CSE 101, Winter 2027 (January 11 - March 19)")[0] == date(2026, 12, 1)
    data = {"course": "Winter Break Schedule", "term": "Winter Break 2026", "term_start": "2026-12-21", "term_end": "2027-01-18",
            "meetings": [{"kind": "other", "title": "Gym", "days": ["Mon"], "start": "6:00 PM", "end": "7:00 PM",
                          "first_date": "2026-12-21", "until": "2027-01-18"}], "items": []}
    checked = syllabus.check(data, NOW, text)
    gym = checked.meetings[0]
    assert (gym["first_day"], gym["last_day"]) == (date(2026, 12, 21), date(2027, 1, 18)) and not checked.notes


@pytest.mark.parametrize("written", ["2026-12-21", "12/21/2026", "12/21/26", "December 21, 2026", "Dec. 21 2026", "21 December 2026"])
def test_dates_written_with_their_year_are_recognized(written):
    assert syllabus.written_with_year(f"Starts {written}.", date(2026, 12, 21))


def test_a_date_without_its_year_isnt_written_with_one():
    assert not syllabus.written_with_year("Starts December 21.", date(2026, 12, 21))
    assert not syllabus.written_with_year("Starts 2025-12-21.", date(2026, 12, 21))


def test_the_chat_counts_a_schedules_repeating_events():
    from ai.server import import_reply

    ctx = ToolContext(store=FixtureStore(), user_id="user-1", now=NOW)
    ids = syllabus.suggest(ctx, syllabus.check(schedule(), NOW, SCHEDULE_TEXT))
    summary = {"course": "Study Plan", "read_as": "text", "suggestion_ids": ids, "needs_check": [], "dates_not_imported": [],
               "left_out": []}
    reply = import_reply(summary, ctx.store.suggestions("user-1"))
    assert reply.startswith("I read Study Plan (from the PDF's text) and made 5 suggestions: 5 repeating events.")


# A schedule's notes tables say they aren't events; the model still read them as items and days off (Dec 20).
NOTES_TEXT = SCHEDULE_TEXT + """Piano piece for each week (not separate events)
From To Piece
2027-01-04 2027-01-10 Minuet in G
2027-01-25 2027-01-31 Play the whole recital program
Special days (notes, not separate events)
Date Note
2027-01-15 (Friday) Studio closed: practice at home. Keep sleep; everything else optional.
2027-02-01 (Monday) Classes start.
"""


def test_a_schedules_notes_tables_become_no_items_and_no_days_off():
    data = schedule(items=[{"title": "Piano piece for each week (not separate events)", "kind": "other",
                            "dates": ["2027-01-04", "2027-01-25"], "time": None, "end_time": None},
                           {"title": "Play the whole recital program", "kind": "other", "date": "2027-01-25", "time": None},
                           {"title": "Mock interview", "kind": "other", "date": "2027-01-20", "time": "3:00 PM", "end_time": "4:00 PM"}],
                    no_class=[{"start": "2027-01-15", "end": "2027-01-15", "reason": "studio closed"}])
    checked = syllabus.check(data, NOW, NOTES_TEXT)
    assert [i["title"] for i in checked.items] == ["Mock interview"]  # not in the notes: kept
    assert all(m["skip_dates"] == [] for m in checked.meetings)  # Sleep and the rest still happen on Jan 15
    assert "left out 3 entries from the schedule's notes, which aren't events" in checked.notes
    assert any(n.startswith("not a day off: studio closed") for n in checked.notes)
    missing = syllabus.not_imported(NOTES_TEXT, data, checked, NOW)
    assert not {"Mon Jan 25", "Mon Feb 1"} & set(missing)  # the notes' dates aren't offered as missed deadlines


def test_split_notes_runs_from_the_heading_to_the_next_row_with_times():
    rest, notes = syllabus.split_notes("Topics (not separate events)\nWeek 1 Arrays\nGym 6:00 PM - 7:00 PM Mon\nWeek 2")
    assert notes.splitlines() == ["Topics (not separate events)", "Week 1 Arrays"]
    assert rest.splitlines() == ["Gym 6:00 PM - 7:00 PM Mon", "Week 2"]
    assert syllabus.split_notes(TEXT)[1] == ""  # a syllabus without notes tables is untouched
