#!/usr/bin/env bash
# The whole training session for Qwen3.5-4B on one RunPod GPU pod, about 2-2.5 hours (~$1.50 on an RTX 4090):
#   1. install vLLM (shared with runpod_app.sh), the Steady code and the training libraries
#   2. with the ORIGINAL model: run the eval suite and the syllabus import eval, and at the same time collect
#      training examples (the model tries practice tasks; its shortest passing try per task is kept)
#   3. fine-tune with LoRA (scripts/train_lora.py), then add the adapter into a full copy of the model
#      (scripts/merge_lora.py) at /workspace/steady-ft
#   4. the same evals on the FINE-TUNED model
#   5. compare, and pack the results (not the 9 GB model) into /workspace/steady-results.tar.gz
#   6. pack the fine-tuned model for Ollama on the Mac (8-bit, with Qwen3.5's vision part for syllabus photos) into
#      /workspace/steady-planner-ollama.tar, about 5 GB: unpack it into the Mac's Ollama models folder
#
# On the Mac: bash ai/deploy/make_pod_bundle.sh, then upload ~/Downloads/steady-pod.tar.gz to /workspace in
# Jupyter. In a Jupyter terminal:
#   cd /workspace && tar xzf steady-pod.tar.gz && nohup bash steady/ai/deploy/runpod_train.sh > session.log 2>&1 &
#   tail -f /workspace/session.log
#
# It keeps going if the browser is closed. Running it again skips the steps already done (delete
# /workspace/results to start over). When it ends or fails, the pod stops itself 60 minutes later unless
# /workspace/keep-running exists. To try the fine-tuned model in the website afterwards (same pod):
#   touch /workspace/keep-running && MODEL=/workspace/steady-ft RESTART_MODEL=1 bash steady/ai/deploy/runpod_app.sh
#
# Settings (environment variables, defaults in brackets): TASKS [400] MINUTES [60] SAMPLES [4] WORKERS [16]
# START [1000] EVAL_RUNS [3] EVAL_WORKERS [8] SYLLABUS_RUNS [1] TRAIN_ARGS [""], e.g. TRAIN_ARGS="--epochs 3".
# Round 2 (Nov 14): START=5000 TRAIN_ARGS="--easy-keep 0.5", with round 1's examples in the bundle's prior-data/.
# Round 3 (Dec 3, new tools plan_sessions / plan_work): TASKS=800 MINUTES=90 START=9000 TRAIN_ARGS="--easy-keep 0.5"
# and NO prior-data (rounds 1-2 were collected with the old tools). PACK_OLLAMA [1]: 0 skips step 6.
# TRAIN_MODE [lora]: lora; full (every weight of the text part: needs an 80 GB GPU, A100 / H100); or both (train each
# on the same examples, test each, compare, and pack the one that passed more runs; a tie goes to LoRA, which forgets
# less). FULL_ARGS: extra arguments for the full fine-tune only, e.g. FULL_ARGS="--lr 2e-5". For both, use a 120 GB
# volume: two merged models plus the packing.
set -euo pipefail

TASKS="${TASKS:-400}"            # at most this many practice tasks...
MINUTES="${MINUTES:-60}"         # ...or as many as fit in this many minutes of collecting
SAMPLES="${SAMPLES:-4}"          # tries per task; the shortest passing one is kept
WORKERS="${WORKERS:-16}"         # practice tasks at the same time
START="${START:-1000}"           # first task seed; use new seeds for new data
EVAL_RUNS="${EVAL_RUNS:-3}"      # runs per eval case, for each model
EVAL_WORKERS="${EVAL_WORKERS:-8}"
SYLLABUS_RUNS="${SYLLABUS_RUNS:-1}"
TRAIN_ARGS="${TRAIN_ARGS:-}"
FULL_ARGS="${FULL_ARGS:-}"
TRAIN_MODE="${TRAIN_MODE:-lora}"
PACK_OLLAMA="${PACK_OLLAMA:-1}"
case "$TRAIN_MODE" in lora | full | both) ;; *) echo "TRAIN_MODE must be lora, full or both (it is $TRAIN_MODE)"; exit 1 ;; esac

W=/workspace
AI="$W/steady/ai"
VENV="$W/venv"                   # vLLM's own environment (the same one runpod_app.sh uses)
OUT="$W/results"
MERGED="$W/steady-ft"            # the fine-tuned model, kept on the volume for runpod_app.sh (with both: LoRA's)
MERGED_FULL="$W/steady-ft-full"  # with TRAIN_MODE=both: the fully fine-tuned one
BASE=Qwen/Qwen3.5-4B
PORT=18001                       # inside the pod only (8001 is RunPod's nginx)
URL="http://127.0.0.1:$PORT/v1"
PEFT=peft==0.21.2                # the versions tests/test_train_merge.py ran with
FLA=flash-linear-attention==0.6.0
WANDB=wandb==0.31.0              # training logs to W&B when the pod is logged in (uvx wandb login); else it skips it
# uv links installed packages to its download folder when both are on one disk (no second copy: on a pod with no
# volume, copies of vLLM's and the training's packages took ~16 GB of a 50 GB disk); across disks it copies anyway.
export HF_HOME="$W/hf" PIP_BREAK_SYSTEM_PACKAGES=1
mkdir -p "$OUT" "$W/logs"
cd "$AI"

log() { echo; echo "[$(date +%H:%M)] $*"; }

stop_pod_later() {
  echo
  echo "To save money, this pod stops itself in 60 minutes. To keep it running: touch $W/keep-running"
  sleep 3600
  [ -f "$W/keep-running" ] && return
  if command -v runpodctl > /dev/null && [ -n "${RUNPOD_POD_ID:-}" ]; then
    runpodctl stop pod "$RUNPOD_POD_ID"
  else
    echo "Couldn't stop the pod by itself: stop it in the RunPod console."
  fi
}

fail() {
  echo
  echo "FAILED: $*"
  echo "Send Claude the lines above (or the end of the file named there). Fix, then run the same command again."
  stop_pod_later
  exit 1
}

# Only one session at a time: a new run replaces an older one that's still waiting or stuck.
if [ -f "$W/session.pid" ] && kill -0 "$(cat "$W/session.pid")" 2> /dev/null; then
  kill "$(cat "$W/session.pid")" 2> /dev/null || true
fi
echo $$ > "$W/session.pid"
rm -f "$W/keep-running"

free_gpu() {  # stop the website's API and any model server, and wait until the GPU's memory is free
  pkill -f "steady-api-loop" 2> /dev/null || true
  pkill -f "uvicorn ai.server:app" 2> /dev/null || true
  pkill -f "vllm serve" 2> /dev/null || true
  for _ in $(seq 30); do
    used=$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits | head -1)
    [ "$used" -lt 2000 ] && return
    sleep 2
  done
  pkill -9 -f -i "vllm|EngineCore" 2> /dev/null || true
  sleep 5
}

start_model() {  # $1: the model (a Hugging Face name or a folder). Same flags as the website's server.
  free_gpu
  PATH="$VENV/bin:$PATH" setsid nohup "$VENV/bin/vllm" serve "$1" \
    --host 127.0.0.1 --port "$PORT" \
    --max-model-len 32768 --gpu-memory-utilization 0.92 --max-num-seqs 32 --max-num-batched-tokens 8192 \
    --enable-auto-tool-choice --tool-call-parser qwen3_coder --reasoning-parser qwen3 \
    --limit-mm-per-prompt '{"image": 12, "video": 0}' \
    > "$OUT/vllm-$(basename "$1").log" 2>&1 < /dev/null &
  for i in $(seq 1 360); do
    if curl -sf "$URL/models" | grep -q "\"$1\""; then return; fi
    pgrep -f "vllm serve" > /dev/null || { tail -25 "$OUT/vllm-$(basename "$1").log"; fail "starting the model server"; }
    [ $((i % 12)) = 0 ] && echo "  model still loading ($((i / 12)) min)"
    sleep 5
  done
  fail "the model server didn't start in 30 minutes ($OUT/vllm-$(basename "$1").log)"
}

evals() {  # $1: the model, $2: a label (base / finetuned), $3: runs at once. In the background; see wait_evals.
  uv run --frozen scripts/run_evals.py --suite all --runs "$EVAL_RUNS" --workers "$3" \
    --model "$1" --label "session-$2" > "$OUT/eval-$2.txt" 2>&1 &
  EVAL_PID=$!
  uv run --frozen scripts/eval_syllabus_import.py --model "$1" --base-url "$URL" --runs "$SYLLABUS_RUNS" \
    > "$OUT/syllabus-$2.txt" 2>&1 &
  SYLLABUS_PID=$!
}

wait_evals() {  # $1: the label
  wait "$EVAL_PID" || fail "the eval suite ($OUT/eval-$1.txt)"
  wait "$SYLLABUS_PID" || fail "the syllabus eval ($OUT/syllabus-$1.txt)"
  cp "$(ls -t evals/*-session-"$1".jsonl | head -1)" "$OUT/evals-$1.jsonl"
  cp "$(ls -t evals/*-syllabus-import-*.json | head -1)" "$OUT/syllabus-$1.json"
  touch "$OUT/eval-$1.done"
}

# --- 1. Install -----------------------------------------------------------------------------------
log "1/6 Installing (5-10 minutes the first time). GPU: $(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader)"
if [ "$TRAIN_MODE" != lora ]; then  # check now, not two hours in
  GPU_MB=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -1)
  [ "$GPU_MB" -ge 70000 ] || fail "full fine-tuning needs an 80 GB GPU (A100 or H100); this one has $GPU_MB MB. Use TRAIN_MODE=lora here."
fi
command -v uv > /dev/null || pip install -q uv || fail "installing uv"
if [ ! -x "$VENV/bin/vllm" ]; then
  # Its own environment: a plain `pip install vllm` fails on RunPod's Ubuntu 24.04 PyTorch image.
  rm -rf "$VENV"  # a half-finished earlier install
  { uv venv -q --python 3.12 --managed-python "$VENV" && uv pip install -q --python "$VENV/bin/python" vllm; } \
    || fail "installing vLLM"
fi
uv sync -q --frozen || fail "installing the Steady code"
# Training uses the same torch version as vLLM (a build that's known to work with this pod's GPU driver).
TORCH="torch==$("$VENV/bin/python" -c "import torch; print(torch.__version__.split('+')[0])")"
TRAIN_WITH=(--with "$TORCH" --with "$PEFT" --with "$FLA" --with "$WANDB")
uv run -q --frozen "${TRAIN_WITH[@]}" python -c "import torch, peft, fla; assert torch.cuda.is_available(), 'no GPU'" \
  || fail "installing the training libraries"
echo "vLLM $("$VENV/bin/python" -c "import vllm; print(vllm.__version__)"), $TORCH, $PEFT, $FLA"
cat > .env << EOF
LLM_BASE_URL=$URL
LLM_API_KEY=inside-the-pod
LLM_MODEL=$BASE
MEMORY=off
EOF

# --- 2. The original model: evals, and collecting training examples at the same time ---------------
if [ ! -f "$OUT/collect.done" ] || [ ! -f "$OUT/eval-base.done" ]; then
  log "2/6 Original model: evals ($EVAL_RUNS runs per case) while collecting examples (up to $TASKS tasks x $SAMPLES tries, at most $MINUTES min)"
  start_model "$BASE"
  [ -f "$OUT/eval-base.done" ] || evals "$BASE" base "$EVAL_WORKERS"  # shares the GPU with collecting
  if [ ! -f "$OUT/collect.done" ]; then
    rm -f data/*.jsonl  # a half-finished earlier attempt
    uv run --frozen scripts/collect_traces.py --model "$BASE" --tasks "$TASKS" --samples "$SAMPLES" --start "$START" \
      --workers "$WORKERS" --minutes "$MINUTES" > "$OUT/collect.txt" 2>&1 || fail "collecting ($OUT/collect.txt)"
    mkdir -p "$OUT/data" && cp data/*.jsonl "$OUT/data/" && touch "$OUT/collect.done"
    tail -22 "$OUT/collect.txt"
  fi
  if [ ! -f "$OUT/eval-base.done" ]; then
    echo "Collecting done; waiting for the original model's evals to finish..."
    wait_evals base
  fi
else
  log "2/6 Already done"
fi

# --- 3. Fine-tune and merge -------------------------------------------------------------------------
# What to train: "kind:where the merged model goes:eval label". LoRA keeps the label "finetuned" (as before).
case "$TRAIN_MODE" in
  lora) PLAN=("lora:$MERGED:finetuned") ;;
  full) PLAN=("full:$MERGED:full") ;;
  both) PLAN=("lora:$MERGED:finetuned" "full:$MERGED_FULL:full") ;;
esac

train_and_merge() {  # $1: lora or full, $2: where the merged model goes
  local kind=$1 dest=$2 folder="$OUT/$1" saved extra=()
  if [ "$kind" = full ]; then
    saved="$folder/full_weights.safetensors"
    # shellcheck disable=SC2206  # FULL_ARGS is meant to split into separate arguments
    extra=(--full $FULL_ARGS)
  else
    saved="$folder/adapter_config.json"
  fi
  [ -f "$dest/steady_merge.json" ] && { echo "  $kind: already fine-tuned and merged"; return; }
  free_gpu
  if [ ! -f "$saved" ]; then
    echo "  $kind: fine-tuning ($([ "$kind" = full ] && echo "every weight, about 30-60 minutes" || echo "LoRA, about 20-40 minutes"))"
    # This session's examples plus earlier rounds' (prior-data/, put in the bundle by make_pod_bundle.sh PRIOR_DATA=...).
    # shellcheck disable=SC2086  # TRAIN_ARGS is meant to split into separate arguments
    uv run --frozen "${TRAIN_WITH[@]}" scripts/train_lora.py --data "$OUT/data/*.jsonl" "$AI/prior-data/*.jsonl" \
      --out "$folder" "${extra[@]}" $TRAIN_ARGS \
      2>&1 | tee "$OUT/train-$kind.txt" || fail "fine-tuning, $kind ($OUT/train-$kind.txt)"
    [ -f "$saved" ] || fail "fine-tuning, $kind: nothing was saved ($OUT/train-$kind.txt)"
  fi
  uv run --frozen --with "$TORCH" scripts/merge_lora.py --base "$BASE" --adapter "$folder" --out "$dest" \
    2>&1 | tee "$OUT/merge-$kind.txt" || fail "merging, $kind ($OUT/merge-$kind.txt)"
  # The full weights (~7 GB) are in the merged model now; without this the results file would be gigabytes.
  [ "$kind" = full ] && rm -f "$saved"
  return 0
}

log "3/6 Fine-tuning ($TRAIN_MODE), then merging"
for item in "${PLAN[@]}"; do
  IFS=: read -r kind dest label <<< "$item"
  train_and_merge "$kind" "$dest"
done

# --- 4. The fine-tuned model(s): the same evals ------------------------------------------------------
for item in "${PLAN[@]}"; do
  IFS=: read -r kind dest label <<< "$item"
  if [ ! -f "$OUT/eval-$label.done" ]; then
    log "4/6 Fine-tuned model ($kind): the same evals (about 25-40 minutes)"
    start_model "$dest"
    evals "$dest" "$label" $((EVAL_WORKERS * 2))  # alone on the GPU: faster, same pass rates
    wait_evals "$label"
  else
    log "4/6 Already evaluated ($kind)"
  fi
done
free_gpu

# The model for the Mac: the only one, or with both, the one that passed more runs (a tie: LoRA, it forgets less).
pass_rate() { python3 -c "import json,sys; r=[json.loads(l)['passed'] for l in open(sys.argv[1]) if l.strip()]; print(f'{sum(r)/len(r):.4f}')" "$1"; }
PACK_SRC="$MERGED"
PACK_NOTE="the fine-tuned model ($TRAIN_MODE)"
if [ "$TRAIN_MODE" = both ]; then
  LORA_RATE=$(pass_rate "$OUT/evals-finetuned.jsonl"); FULL_RATE=$(pass_rate "$OUT/evals-full.jsonl")
  if python3 -c "import sys; sys.exit(0 if float(sys.argv[2]) > float(sys.argv[1]) else 1)" "$LORA_RATE" "$FULL_RATE"; then
    PACK_SRC="$MERGED_FULL"; PACK_NOTE="the full fine-tune ($FULL_RATE of runs passed, LoRA $LORA_RATE)"
  else
    PACK_NOTE="the LoRA fine-tune ($LORA_RATE of runs passed, full $FULL_RATE)"
  fi
fi

# --- 5. Compare -----------------------------------------------------------------------------------
log "5/6 Results"
{
  LABELS=(base)
  for item in "${PLAN[@]}"; do
    IFS=: read -r kind dest label <<< "$item"
    LABELS+=("$label")
    echo "=== Eval suite: original vs fine-tuned, $kind (a case counts as right if it passed most runs) ==="
    uv run --frozen scripts/compare_evals.py "$OUT/evals-base.jsonl" "$OUT/evals-$label.jsonl"
    echo
  done
  if [ "$TRAIN_MODE" = both ]; then
    echo "=== LoRA vs full fine-tuning, same examples ==="
    uv run --frozen scripts/compare_evals.py "$OUT/evals-finetuned.jsonl" "$OUT/evals-full.jsonl"
    echo
  fi
  for label in "${LABELS[@]}"; do
    echo; echo "=== $label: by category ==="
    sed -n '/^category/,/^Saved/p' "$OUT/eval-$label.txt" | grep -v "^Saved"
    echo; echo "=== $label: syllabus import ==="
    grep "^TOTAL" "$OUT/syllabus-$label.txt" || tail -3 "$OUT/syllabus-$label.txt"
  done
  echo; echo "=== Training data ==="
  grep -A 20 "^task type" "$OUT/collect.txt" || true
  for kind in lora full; do
    [ -f "$OUT/train-$kind.txt" ] || continue
    echo "--- $kind"
    grep -E "examples:|tokens,|by task type|Full fine-tuning:|Saved the|weights changed by" "$OUT/train-$kind.txt" || true
    tail -1 "$OUT/merge-$kind.txt" 2> /dev/null || true
  done
  echo; echo "For the Mac: $PACK_NOTE"
} 2>&1 | tee "$OUT/summary.txt"
tar czf "$W/steady-results.tar.gz" -C "$W" results

# --- 6. The fine-tuned model for Ollama on the Mac --------------------------------------------------
# The same recipe as on the Mac (Nov 17): Ollama imports the merged model's text part at 8 bits, and Qwen3.5's
# vision part (for syllabus photos) comes from Ollama's own copy of Qwen3.5-4B. Packed as Ollama keeps models
# (manifests/ and blobs/), so on the Mac it's only unpacked into the models folder.
ollama_up() {  # start Ollama's server in the background (on start it deletes blobs no model uses)
  OLLAMA_HOST=127.0.0.1:11434 nohup ollama serve >> "$OUT/ollama-serve.log" 2>&1 < /dev/null &
  OLLAMA_PID=$!
  for _ in $(seq 60); do curl -sf 127.0.0.1:11434/api/version > /dev/null && return; sleep 1; done
  fail "starting Ollama ($OUT/ollama-serve.log)"
}
free_gb() { df --output=avail -BG "$W" | tail -1 | tr -dc 0-9; }
if [ "$PACK_OLLAMA" = 1 ] && [ ! -f "$W/steady-planner-ollama.tar" ]; then
  log "6/6 Packing the fine-tuned model for Ollama on the Mac (about 10 minutes)"
  # Importing needs ~20 GB at once (a copy of the model, a 16-bit and an 8-bit version). The training and the evals
  # are done, so the downloaded original model and the package cache can go.
  rm -rf "$HF_HOME/hub/models--Qwen--Qwen3.5-4B"
  uv cache prune -q 2> /dev/null || true
  echo "Free disk: $(free_gb) GB"
fi
if [ "$PACK_OLLAMA" = 1 ] && [ ! -f "$W/steady-planner-ollama.tar" ] && [ "$(free_gb)" -lt 25 ]; then
  echo "Skipping the Ollama pack: only $(free_gb) GB free, about 25 GB needed. The results are packed already;"
  echo "free some space (or use a bigger disk) and run the same command again to pack the model."
elif [ "$PACK_OLLAMA" = 1 ] && [ ! -f "$W/steady-planner-ollama.tar" ]; then
  if ! command -v ollama > /dev/null; then
    command -v zstd > /dev/null || { apt-get update -qq && apt-get install -y -qq zstd; } > /dev/null 2>&1 || true
    curl -fsSL https://ollama.com/install.sh | sh > "$OUT/ollama-install.txt" 2>&1 || fail "installing Ollama ($OUT/ollama-install.txt)"
  fi
  export OLLAMA_MODELS="$W/ollama"
  ollama_up
  ollama pull qwen3.5:4b > "$OUT/ollama-pull.txt" 2>&1 || fail "downloading Qwen3.5 for its vision part ($OUT/ollama-pull.txt)"
  printf 'FROM %s\nRENDERER qwen3.5\nPARSER qwen3.5\n' "$PACK_SRC" > "$OUT/Modelfile.text"
  ollama create steady-planner-text -f "$OUT/Modelfile.text" --quantize q8_0 > "$OUT/ollama-create.txt" 2>&1 \
    || fail "importing the fine-tuned model into Ollama ($OUT/ollama-create.txt)"
  kill "$OLLAMA_PID" 2> /dev/null || true; wait "$OLLAMA_PID" 2> /dev/null || true
  ollama_up  # a restart deletes the import's leftovers (the copied model and the 16-bit version), ~17 GB
  echo "Free disk after the import: $(free_gb) GB"
  layer() {  # $1: model folder under manifests/registry.ollama.ai/library, $2: tag, $3: layer kind -> its blob path
    "$VENV/bin/python" -c "import json,sys; m=json.load(open(sys.argv[1])); print(sys.argv[3] + '/blobs/' + [l['digest'] for l in m['layers'] if l['mediaType'].endswith(sys.argv[2])][0].replace(':', '-'))" \
      "$OLLAMA_MODELS/manifests/registry.ollama.ai/library/$1/$2" "$3" "$OLLAMA_MODELS"
  }
  {
    echo "FROM $(layer steady-planner-text latest .model)"
    echo "FROM $(layer qwen3.5 4b .projector)"
    printf 'RENDERER qwen3.5\nPARSER qwen3.5\nPARAMETER presence_penalty 1.5\nPARAMETER temperature 1\n'
    printf 'PARAMETER top_k 20\nPARAMETER top_p 0.95\n'
  } > "$OUT/Modelfile.steady"
  ollama create steady-planner -f "$OUT/Modelfile.steady" >> "$OUT/ollama-create.txt" 2>&1 \
    || fail "adding the vision part ($OUT/ollama-create.txt)"
  # Only steady-planner's manifest and the blobs it uses.
  "$VENV/bin/python" - "$OLLAMA_MODELS" > "$OUT/ollama-files.txt" << 'PY'
import json, sys
root = sys.argv[1]
manifest = "manifests/registry.ollama.ai/library/steady-planner/latest"
m = json.load(open(f"{root}/{manifest}"))
print(manifest)
for layer in [m["config"], *m["layers"]]:
    print("blobs/" + layer["digest"].replace(":", "-"))
PY
  tar cf "$W/steady-planner-ollama.tar" -C "$OLLAMA_MODELS" -T "$OUT/ollama-files.txt" || fail "packing the Ollama model"
  kill "$OLLAMA_PID" 2> /dev/null || true
  echo "Packed $W/steady-planner-ollama.tar ($(du -h "$W/steady-planner-ollama.tar" | cut -f1))"
fi

echo
echo "Done. Download /workspace/steady-results.tar.gz: in Jupyter's file list, right-click it > Download."
[ -f "$W/steady-planner-ollama.tar" ] && echo "For the Mac, also download /workspace/steady-planner-ollama.tar (about 5 GB)."
echo "The fine-tuned model is in $PACK_SRC ($PACK_NOTE). To try it in the website on this pod:"
echo "  touch $W/keep-running && MODEL=$PACK_SRC RESTART_MODEL=1 bash $AI/deploy/runpod_app.sh"
stop_pod_later
