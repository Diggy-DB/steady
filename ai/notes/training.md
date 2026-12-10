# Training: self-RFT for Qwen3.5-4B

The plan (from `reports/Training the Steady planning agent.md`): the model learns from **its own
shortest passing tries** on practice tasks (rejection sampling, "self-RFT"). That teaches it to
**propose directly** (no code reminder), **think less**, and handle the newer requests (deletes,
journal, tasks, "next week", several goals at once) the way its best tries already do. It can't
teach skills the model never shows; a stronger teacher or a short RL stage would be the next step.

Updated Nov 12, 2026 for Qwen3.5-4B (the pipeline was first written for Qwen3-4B-Thinking-2507).

## 1. Practice tasks (`src/ai/synth.py`)

`make_task(seed)` gives a reproducible task: a random week for a fake student, a fake "now", a
question, and checks of the same kind the evals use. 15 types:

| Type | Example question | Checks |
|---|---|---|
| look_up | What's on my calendar tomorrow? | looked it up, names the day's events, proposed nothing |
| move_flexible | Can you move my run on Friday to 2:00 PM? | moved that event to that time |
| move_fixed | Please move my PHY 183 lecture to Tuesday evening. | proposed nothing, said it's fixed |
| task_time | Help me find time for my WRA 101 essay before it's due. | blocks covering the hours, all before the due day ends |
| activity_today | When could I practice piano today? | searched free time, proposed something |
| weekly_goal | I want to go to the gym twice this week, an hour each. | exactly the missing number of sessions |
| **multi_goal** | Can you fit my MTH 234 quiz prep into my week, plus time to go for a run twice? | the sessions **and** each assignment's hours before its due day |
| **delete_event** | Drop the gym on Thursday, I don't need it. | suggests deleting that event and nothing else |
| **delete_task** | Get rid of the PSY 101 project task, please. | suggests deleting that task and nothing else |
| **delete_fixed** | Delete my CHM 141 lecture on Wednesday. | deletes nothing, says it's fixed |
| **journal_add** | Journal note for today: I missed the bus and was late to class. | a journal suggestion for that day with the key word |
| **journal_edit** | In yesterday's journal, change 'two hours' to 'three hours'. | an edit that keeps the rest and drops the old words |
| **new_task** | Add a task to email my advisor by Thursday. | a new task due that day, no moves |
| **next_week** | What's due next week? (asked 2-6 days before the week) | looked up next week, names both assignments |
| **conflict** | Move my run to Wednesday at 1:15 PM. (during a lecture) | mentions the clash, never touches the lecture |

Every task also checks that nothing unasked was deleted or journaled, and that it finished.

**Kept apart from the evals** (`tests/test_synth.py`): other weeks (never an eval week), other
time zones, courses and wording, and no question equal to an eval question.

## 2. Collecting (`scripts/collect_traces.py`)

For each task the model tries several times (4 on the pod). A try is kept only if it **passes
every check** and finished on its own; of those, the one with the **fewest tokens** becomes the
example. Tries that passed only after a code reminder are used when no try passed without one,
with the reminder and the answer before it cut out (`"reminded": true` in their meta).

Never kept: tries where a round was redone without thinking (the model would learn to skip
thinking), and tries with a tool call whose arguments aren't a JSON object.

Output: `data/<date>-<model>.jsonl`, one conversation per line with `messages` and `tools`, the
format Hugging Face TRL and Unsloth read. It matches what vLLM shows the model when it serves it:

- the **tools** are the ones the agent offered for that question (`offered_tools`), not all of them;
- tool-call **arguments are objects**: Qwen3.5's chat template needs that, and vLLM converts them the same way;
- each turn's thinking is in `reasoning_content`; vLLM 0.33 passes it back to the template too.

`tests/test_collect.py` renders examples with the real Qwen3.5 template. `data/` is git-ignored.

```bash
uv run scripts/collect_traces.py --model qwen3.5:4b --tasks 5 --samples 2          # a quick local test
```

### A bug this found (fixed Nov 12)

Qwen3.5's chat template refuses any system message after the first one. The agent sent its two
reminders ("you recommended times but created no suggestions", "you said you suggest a delete but
made none") as system messages, so **on the vLLM pod every reminder was an HTTP 400 and the chat
failed**. Ollama on the Mac doesn't use that template, so local tests never saw it; the earlier pod
model (Qwen3-4B-Thinking) allowed it. Reminders are now user messages starting "(Automatic reminder
from the Steady app, not from the user.)", and a test renders one with the real template.

## 3. Fine-tuning (`scripts/train_lora.py`)

**LoRA** on the text part of the model only (transformers loads it alone as `Qwen3_5ForCausalLM`;
the picture reader isn't touched): rank 16 matrices next to **every projection in all 32 text
layers**: the 8 full-attention layers (q, k, v, o), the 24 linear-attention (Gated DeltaNet) layers
(in_proj_qkv, in_proj_z, in_proj_b, in_proj_a, out_proj) and every feed-forward part. That's 32.5M
trained numbers in 248 places, which fits on one 24 GB GPU.

| Choice | Value | Why |
|---|---|---|
| What it learns from | the model's own turns only, from after `<think>\n` (the server writes that) to `<\|im_end\|>` | system prompt, question and tool results are context, not text to imitate |
| Rank / alpha | 16 / 32 | a common starting point for behavior changes on small data |
| Learning rate | 1e-4, warm-up then cosine decay | gentle: sharpen habits, don't teach new knowledge |
| Epochs | 2 | small data (a few hundred conversations); more risks memorizing it |
| Update size | 8 conversations | one at a time on the GPU, gradients added up over 8 |
| Max length | 16,384 tokens | longer conversations are skipped, not cut |

Memory savers: **gradient checkpointing** and a **chunked loss** that scores only the trained
positions, a chunk at a time, instead of all 248,320 vocabulary entries everywhere. On the GPU,
`flash-linear-attention` gives the linear-attention layers their fast kernels (transformers uses it
when it's installed; without it training is many times slower). The script stops if any weight is
missing when loading, so a renaming problem can't silently start from random numbers.

## 4. Merging (`scripts/merge_lora.py`)

vLLM can't load LoRA adapters for Qwen3.5's linear-attention layers, so the adapter is **added into
a full copy of the model** (`W + (alpha/r)·B·A`, in float32, stored as bf16). Only the 248 trained
weights change; the picture reader, the `mtp` head, config, tokenizer, chat template and image
settings are copied as they are, so the result loads with the same `vllm serve` flags and still
reads syllabus photos. Training names layers `model.layers.N`; the checkpoint has
`model.language_model.layers.N`; every adapter matrix must land on exactly one weight.

`tests/test_train_merge.py` does it all on a tiny random Qwen3.5 (4 layers, real tokenizer): trains 3
steps, merges, and checks the text-only loader got every weight, the merged model gives the same
outputs as model + adapter, exactly the 31 trained weights changed (the picture reader and `mtp` didn't),
and the files were copied. It also checks the label masking on the real tokenizer.

```bash
uv run --with torch --with peft==0.21.2 pytest tests/test_train.py tests/test_train_merge.py
```

## 5. The training session (`deploy/runpod_train.sh`)

One script on one pod, about 2-2.5 hours (~$1.50 on an RTX 4090):

1. **Install** vLLM (the same environment the website's pod uses), the code, and the training
   libraries with the same torch version as vLLM (fails early if anything's missing).
2. **Original model:** the full eval suite (3 runs per case) and the syllabus import eval, while
   **collecting** at the same time: up to 400 tasks x 4 tries, at most 60 minutes.
3. **Fine-tune** (20-40 minutes) and **merge** into `/workspace/steady-ft`.
4. **Fine-tuned model:** the same evals.
5. **Compare** (`compare_evals.py`: cases fixed vs broken, with a sign test), by category, the
   syllabus totals, and the training data per task type; pack it all (not the 9 GB model) into
   `/workspace/steady-results.tar.gz`.

How to run it:

1. Mac: `bash ai/deploy/make_pod_bundle.sh` → `~/Downloads/steady-pod.tar.gz`.
2. RunPod: an RTX 4090 (or any 24 GB+) pod, PyTorch template, a 50 GB volume at `/workspace`,
   HTTP port 8888 (Jupyter). Not the pod the team is testing on: training stops the website's AI.
3. Jupyter terminal:

   ```bash
   cd /workspace && tar xzf steady-pod.tar.gz && nohup bash steady/ai/deploy/runpod_train.sh > session.log 2>&1 &
   tail -f /workspace/session.log
   ```

4. When it says Done: download `steady-results.tar.gz`. The pod stops itself an hour later
   (`touch /workspace/keep-running` cancels that). To try the fine-tuned model in the website on
   the same pod: `touch /workspace/keep-running && MODEL=/workspace/steady-ft RESTART_MODEL=1 bash steady/ai/deploy/runpod_app.sh`.

Running it again skips finished steps (delete `/workspace/results` to start over). Settings are
environment variables, e.g. `MINUTES=30 EVAL_RUNS=2 TRAIN_ARGS="--skip-reminded"`.

**Adopt the fine-tuned model only if** `compare_evals.py` shows more cases fixed than broken with
p < 0.05, nothing important broke (deletes, fixed events, injection), and the syllabus import
didn't get worse. Fewer tokens and fewer reminders are a bonus.

## Round 1 results (Nov 14, 2026, RTX 4090)

384 examples from 400 practice tasks (the model passed 90% of its 1,600 tries), 2 epochs = 96 updates, 19 minutes.
Loss 0.17 → 0.13, mostly at the start of the second pass. The weights moved by 0.43% of their size (attention
0.38%, linear attention 0.38%, feed-forward 0.49%; layers 15-18 the most). Peak GPU memory 16.5 GB.
Logged to W&B (project steady-planner, run lora-r16-384ex-1114-0207). Files: `evals/2026-11-14-*`; the adapter
and the training data in `out/lora-selfrft-round1/` (not in git).

Both models on vLLM, the full suite (296 cases x 3 runs):

| | original | round 1 |
|---|---|---|
| runs passed | 701/888 (79%) | 707/888 (80%) |
| cases right in most runs | 236 | 239 (20 fixed, 17 broken: p = 0.74, could be luck) |
| tokens per run | 1,239 | 1,071 (-14%; fewer in 229 of 296 cases, p < 1e-20) |
| seconds per run | 23.2 | 19.0 (-18%) |
| reminders needed | 90 | 65 (-28%) |
| gave up | 33 | 33 |
| syllabus import (26 syllabi) | 91.1% of dates, classes 36/36 | the same |

So round 1 made the model **faster and more direct without making it more accurate**: by the rule above, not
yet a switch. Better: conflict 70 → 80%, plan 31 → 39%, journal 87 → 94%, injection 77 → 83%. Worse: tight
52 → 43% ("not enough time": saying it doesn't fit), time 80 → 73% ("8 AM is already over"), and two "that
event isn't yours / doesn't exist" cases that now search until they give up. **None of those three behaviors
has a practice task type**, while every practice task rewards proposing something: round 2 should add them
(not enough time, an event that doesn't exist, a time that's already over) and favor tasks the model passes
only 1-3 of 4 tries, which teach more than ones it always passes.

## Round 2 setup (Nov 14)

- **Three new practice types** in `synth.py` (wording and names differ from the eval cases):
  `not_enough` (more hours today than are free: say so, suggest only what fits today), `missing_event` (an event
  the student doesn't have, or another person's event by id: say it isn't there, change nothing) and `time_over`
  (a time earlier today, or "tonight" at 11 PM: notice it, suggest nothing in the past).
- **Weighted task mix**: the new types and the two weakest from round 1 (multi_goal, weekly_goal) come up twice as
  often, conflict and new_task 1.5 times. In 400 tasks: about 90 of the new types, 41 multi_goal, 30 weekly_goal.
- **Fewer easy examples**: `train_lora.py --easy-keep 0.5` keeps half of the examples from tasks the model passed
  on every try and all the others.
- **More data**: round 1's 384 examples go along (`PRIOR_DATA=... make_pod_bundle.sh` puts them in the bundle's
  `prior-data/`; the session trains on both). Training still starts from the original model; the
  hyperparameters are unchanged, so the difference from round 1 is the data.
- Run: `START=5000 TRAIN_ARGS="--easy-keep 0.5" nohup bash steady/ai/deploy/runpod_train.sh > session.log 2>&1 &`
  (new seeds, so no task repeats round 1's).

## Round 2 results (Nov 14, 2026)

454 examples (half of the always-passed ones left out; 17 from not_enough, where the model was right in only 23 of
136 tries), 114 updates, 21.7 minutes, loss 0.177 → 0.116, weights moved 0.46%. W&B run lora-r16-454ex-1114-0400.
Files: `evals/2026-11-14-*run2*`, `*round2*`; adapter and data in `out/lora-selfrft-round2/`.

The original model was evaluated in both sessions and scored 79% and 78%: **a 1-point difference between two runs of
the same model is noise**, so the comparison below pools both (6 runs per case):

| | original (6 runs) | round 1 | round 2 |
|---|---|---|---|
| runs passed | 78.3% | 79.6% | 79.4% |
| cases better / worse than original | | 59 / 46 (p = 0.24) | 55 / 44 (p = 0.32) |
| tokens per run | 1,254 | 1,071 | 1,086 |
| seconds per run | 24.3 | 19.0 | 19.2 |
| reminders needed | 9.4% | 7.3% | 6.8% |
| gave up | 3.4% | 3.7% | 2.3% |
| syllabus import (same session's original) | | 91.1% (91.1%) | 94.6% (90.9%), 19 made up (30) |

By category, round 2 against the original: unclear 77 → 85%, conflict 75 → 85%, plan 32 → 39%, journal 89 → 94%;
the round-1 regressions on "that event isn't yours" and "8 AM is already over" are gone. Still worse: tight
44 → 35% (saying the hours don't fit today); 17 examples weren't enough, because the model almost never does it
right on its own, and self-training can only reinforce what the model already does sometimes.

**Accuracy: no significant change in either round. Speed: about 21% faster, with fewer reminders and (round 2)
fewer give-ups.** Next for "tight": a harness fix (find_free_slots reporting the total free time, so the model
doesn't have to add it up) or a stronger teacher model for those examples.

## Round 3 preparation (Nov 18 – Dec 3): code that counts, so the model doesn't have to

Goal: 95% of eval runs passed (from 79%). Two training rounds changed accuracy by nothing measurable, and the
failures were mostly counting, arithmetic and bookkeeping a 4B model is bad at and code is perfect at. So the
harness changed first; round 3 then trains on the new tools.

Where the Nov 14 (round 2) failures were, and what changed:

| category | passed | change |
|---|---|---|
| tight (hours that don't fit) | 35% | `plan_work`: hours before a deadline, in blocks of at most 2 h; says plainly when they don't all fit (then it uses all the free time) |
| goal (weekly goals) | 45% | `plan_sessions`: counts what's booked this week (also done ones; "work out" counts "Gym"), suggests only the missing ones on free days without one, at the usual time if free |
| plan (several at once) | 39% | both tools, once per piece of work |
| injection | 75% | event and task names that read like orders to an AI are hidden from the model (Google invites now reach the calendar) |
| time (11 PM, "tonight") | 78% | `get_schedule` and `find_free_slots` say when today is over; 4 right answers ("tonight is over") were failed by the check: the phrase list was widened (no bare "over") |
| lookup | 79% | each event's length worked out in UTC (a night shift across the clock change is 7 h, not 8); finished tasks listed apart |
| depends | 80% | a move says which time it frees |
| unclear | 85% | from the 3rd `get_schedule` call, the result says: if it isn't there, say you can't find it (it looked 8 times for a dentist appointment) |
| conflict, move | 85%, 94% | a move keeps the event's length unless the user asks for one; a clash says "tell the user" (it quietly picked next week's Tuesday) |

The planning tools are offered only when the message is about goals, hours or deadlines (`PLAN_WORDS`), never for
journal requests. `scripts/check_plan_tools.py` plays the calls a model should make through the real tools and
checks: all 58 tight / goal / plan cases pass, so any failure left there is the model's, not the tools'
(`tests/test_plan_tools.py` runs it). The test set is unchanged (296 cases, same questions); three move cases got a
new sample wrong answer (wrong time instead of wrong length, which the tool now prevents). Re-scored with the wider
"tonight" phrases, Nov 14's round 2 is 79.8% instead of 79.4%.

**First measurement (Dec 3, RTX 4090, original Qwen3.5-4B + these tools, 3 runs per case): 815/888 = 92%**
(95% range 90-93%), against ~78% for the same model on Nov 14. By category: tight 44 → 83%, plan 32 → 72%,
injection → 98%, time → 97%, unclear → 100%, conflict → 94%, lookup → 92%; left: goal 77%, plan 72%, depends 81%.
(That pod's host was then removed by RunPod, with the collected data; the run was redone on a new pod.)

A laptop run of the goal / plan / depends cases (Ollama, the original model at 4 bits) showed why goal and plan
still failed, all fixed in code the same day:
- `in_addition` set for a plain goal ("coffee 3 times this week" -> 3 new instead of 2): now honored only when the
  user says add / more / another / extra.
- New sessions named "Work out" while the calendar says "Gym" (the checks look for the calendar's word): new
  sessions now take the calendar's name for the activity.
- "Study once" read as every weekday: when the message has exactly one count, that count is used.
- Deadlines like "Friday, March 12 23:59" or "2026-10-13 8:00" were refused (a lost round): read with dateutil
  when they include a time.
- One part of a multi-part request forgotten (the essay draft, the PHY writeup, the coffee sessions): before the
  final answer, one reminder lists named tasks and session goals not planned yet (`unplanned_parts`).
- `plan_work` reads a task's hours and due date from the task list when given only its name; a hand-made duplicate
  of something a planning tool handled in the same answer is refused; the move tool gives the freed time as exact
  start/end strings.

Round 3 on the pod: fresh data only (rounds 1-2 were collected with the old tools):
`TASKS=800 MINUTES=90 START=9000 TRAIN_ARGS="--easy-keep 0.5" bash steady/ai/deploy/runpod_train.sh`; step 6 packs
the fine-tuned model for the Mac's Ollama (`steady-planner-ollama.tar`).

## Full fine-tuning, next to LoRA (Dec 7)

`train_lora.py --full` trains every weight of the text part (~3.6B numbers) instead of LoRA's ~32M. The token
embeddings (also the output layer) stay frozen unless `--train-embeddings`. Weights are float32 with bfloat16 math
(autocast), because an update of 1e-5 is lost on a bfloat16 weight; float32 weights, gradients and AdamW's averages
take ~16 bytes a number, ~60 GB, so it needs an 80 GB GPU (A100 / H100). Default learning rate 1e-5 (LoRA: 1e-4).
It saves the trained weights in bfloat16 (`full_weights.safetensors`), and `merge_lora.py` writes them into a copy of
the full model (picture reader, mtp head, config and tokenizer untouched), with the same one-weight-each checks.
The summary measures ||ΔW|| / ||W|| by part and layer, as for LoRA, so the two can be compared directly.

The session runs it with `TRAIN_MODE=full`, or `TRAIN_MODE=both`: LoRA and full fine-tuning on the same examples,
both evaluated, compared with each other (`compare_evals.py`), and the one that passed more runs packed for the Mac
(a tie goes to LoRA, which forgets less). The pod stops at the start if the GPU has less than 70 GB. For `both`, use
a 120 GB volume. Tested on a tiny random Qwen3.5 (`tests/test_train_merge.py`): the merged picture-and-text model
gives the trained model's exact outputs, only text weights change, and the embeddings, picture reader and mtp stay.

Expectation: with a few hundred of the model's own examples, the data limits the gain more than the method; full
fine-tuning can also forget more (watch the syllabus import). Adopt it only by the same rule as any round.

## Toward 99%: the weak categories on the laptop (Dec 7–8)

The four weakest categories (conflict, tight, plan, depends: 72 cases) on the Mac (Ollama, the original model at
4 bits, current code), one run each: **48/72 = 67%**. `scripts/failures.py` groups the failed runs by case. Of the
24 failures:

| cause | runs | fix |
|---|---|---|
| kept calling tools until the 8-round limit; the user got "Sorry, I couldn't finish" or a bare list of cards | 11 | the last round offers no tools and says "answer now: what you suggested, and what didn't work and why" (`agent.LAST_ROUND`); such runs are marked `last_round` and never become training examples |
| the test: asked on a Wednesday to move yoga "to Wednesday at 4:30", the model took next Wednesday (free) | 3 | the generated question says "today" for today (same cases, wording only; 6 conflict questions changed) |
| asked for 11 hours "today" on a task due Friday, `plan_work` planned through Friday ("all 11 hours fit today across multiple days") | 2 | when the user names only today/tonight, `plan_work` plans today only and says how much fits |
| told "Sunday = Sunday, March 7", wrote 2027-03-08 (a Monday) 7 times | 1 | the named-day error also gives the date as YYYY-MM-DD |
| the model's own mistakes (wrong swim, questioned the task's hours, ...) | ~7 | none in code |

With those fixes (the crashed runs redone; 42 of the cases ran twice): **103/114 runs = 90%** (95% range 84–95%).
conflict 56 → 89%, tight 44 → 97%, plan 89 → 94%, depends 78 → 81%. Case by case: 20 cases fixed (failed before,
passed every run after), 1 broken (`plan/riley_week`), 8 mixed; sign test p = 0.00002. Without the 6 reworded
cases: 18 fixed, 2 broken, p = 0.0004. No run gave up; 14 answered in the tool-free last round.
Files: `evals/2026-12-07-1756-*-local-weak-dec7.jsonl` (before), `…-1941-*-fixed.jsonl` and
`…-2335-*-fixed-rest.jsonl` (after; the first stopped when the laptop's disk filled and the model was deleted).

Depends barely moved. Its failures (Dec 8), both fixed in code:
- Asked on a Thursday about "my gym on Friday", it looked up the next week four times and told the user there was
  no gym. `get_schedule` now says which days the user named fall outside the range it asked for
  (`days_not_looked_up`), and the "you've looked enough" note waits until those days were seen.
- It made the move and then asked "Would you like me to add the case study to that freed slot?". The
  before-answer reminder (`unplanned_parts`) now also covers a move whose freed time the user wanted used.

Dec 10, with those fixes plus a clear error for an end time on the next day ("did you mean end '…'?"), the
freed-time reminder also when a new event elsewhere doesn't use the freed slot, and "use Tuesday" counted as asking
for the freed time: depends **29/36 = 81%** (18 cases x 2), no better than Dec 8 (25/30) or Dec 7 (78%). File:
`evals/2026-12-10-0742-*-local-depends-dec10.jsonl`. The 7 failures (read from `logs/evals.jsonl` by run id):

| failure | runs | possible fix |
|---|---|---|
| wrote Monday, March 1 for "Saturday" (February 27), was told the right date, then didn't retry the move (maya_swap made the same slip, Sunday for Saturday, and recovered) | 1 | the named-day error ends with the corrected call: "did you mean new_start '2027-02-27 10:30'?" |
| "move my swim on Friday to Saturday at 1 PM" proposed as Friday 6 PM, then couldn't fix it ("Swim already has a pending move") | 1 | a move that stays on the event's day when the user named another day is refused with the right date; a new move of the same event in the same answer replaces the earlier one |
| put the new event at the new time on the old day (Sunday 2-3:30 PM, not the freed 12-1:30 PM); the reminder gave the right times, but its own pending suggestion now blocked them | 1 | a suggestion made earlier in the same answer can be replaced instead of blocking |
| after the move, three new events ending on the next day (15:00 to 18:00 the next day, ...) | 1 | when the start is a freed slot's start, the hint gives the freed slot's end |
| looked up next week 6 times though the note said Saturday, October 3 wasn't looked up ("Thursday", asked on a Thursday, is today and next week) | 1 | the generated depends question says "today" when the moved event is today, as for conflict |
| asked "Would you like me to proceed?" instead of proposing the move | 1 | a reminder when the user asked for a move and none was proposed |
| booked 45 min of the freed hour (8:45-9:30 PM, not 8-9 PM) | 1 | the model's mistake (the move's summary gave the exact times) |

These are laptop numbers (4-bit, one or two runs a case): good for finding failures and comparing before/after on
the same machine, not the headline accuracy. That comes from the full suite on the pod (bf16, 3 runs a case).

## Round 4 on the pod (Dec 10)

One LoRA session on an RTX 4090 (`runpod_train.sh`, ~14:10-16:00), with all the Dec 7-10 fixes above.

**Original Qwen3.5-4B with this code: 855/888 = 96.3%** (95% range 94.8-97.3%; 273 of 296 cases right in all 3
runs), against 90.0% for the same model on Dec 3 and 95.5% for round 3. By category: goal and injection 100%; move,
fixed, conflict, depends, tight and unclear 98%; delete, chat, time and find_time 97%; journal 91%, lookup 90%, plan
87%. Never passed: `plan/riley_week`, `journal/priya_future_day`. Depends is 53/54 here against 29/36 on the laptop
the same morning: the 4-bit build is weaker on these multi-step cases.

Collected: 800 practice tasks x 4 tries -> 433 examples (1.46M tokens, 288K of them the model's own). LoRA: 109
updates, 22.1 min, loss 0.1806 -> 0.1359, peak 16.1 GB, ||ΔW|| / ||W|| 0.45% (attention 0.40%, feed-forward 0.51%,
linear attention 0.40%; per layer 0.42-0.49%). W&B run `lji1bsf0`.

**Round 4: 859/888 = 96.7%** (274 of 296 in all 3 runs). Case by case: 6 fixed (`delete/priya_which_study`,
`find_time/chris_reading_before_monday`, `plan/maya_week`, `plan/riley_week`, two generated lookups), 4 broken
(`conflict/priya_call_during_final`, `tight/chris_too_much_today`, `time/alex_8am_already_over`, one generated plan):
p = 0.754, **not adopted**; the Mac keeps the original model. Conflict (98 -> 93%) and tight (98 -> 94%) went down.
It is faster, as in rounds 1-2: tokens per answer 1,005 -> 843 (-16%; fewer in 229 of 296 cases), seconds 19.7 ->
15.0 (-24%; faster in 256), runs that needed an app reminder 47 -> 37 (5.3% -> 4.2%).

Syllabus import: original 318/350 found (90.9%), times 311/318, 28 items made up, 19/26 perfect; round 4 318/350,
times 317/318, 30 made up.

Step 6 (packing for Ollama) failed; not needed, since round 4 isn't adopted; the cause hasn't been looked at.
Files: `evals/2026-12-10-1419-vllm-qwen3.5-4b-base.jsonl`, `evals/2026-12-10-1525-vllm-qwen3.5-4b-selfrft-round4.jsonl`,
`evals/2026-12-10-syllabus-import-vllm-{base,selfrft-round4}.json`. The adapter, training examples and logs are in
`steady-results.tar.gz` (121 MB; not for git).

On the Mac (same day): Ollama's own import of the merged model needs ~21 GB free (the upload, a 16-bit copy twice,
and the 4-bit result), more than the Mac had. Built instead with llama.cpp b10280: `convert_hf_to_gguf.py --outtype
f16`, then `llama-quantize ... Q4_K_M`, then rewritten with the metadata and the 426-tensor list of Ollama's own
qwen3.5:4b file (llama.cpp adds the next-token layer as block 32, which Ollama's file leaves out; the 177 float32
tensors came out identical), plus qwen3.5:4b's picture reader: `steady-planner-r4` in Ollama. On the laptop it passed
42 of the first 44 hand-written cases before the test was stopped; the original wasn't run alongside, so the Mac
kept the original model for the showcase.

Takeaway: once the tools do the counting, the model's own best tries add speed but no measurable accuracy. Next: the
depends fixes in the table above, then full fine-tuning (`TRAIN_MODE=both` on an 80 GB GPU) or a stronger teacher
for plan, lookup and journal.

## Caveats

- The teacher is the model itself: this repeats its best behavior, it doesn't add new skills.
  Task types the model almost never passes give little or no data (see the collect summary).
- Never train on eval cases or `logs/evals.jsonl`.
