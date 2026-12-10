"""Fine-tune the model on the collected examples, with LoRA (the default) or every weight (--full). Runs on a GPU
pod (deploy/runpod_train.sh).

LoRA leaves the 4B original numbers frozen and trains small extra matrices next to its text layers
(about 32M numbers). That fits on one 24 GB GPU. The result is a small "adapter"; scripts/merge_lora.py
then adds it into a full copy of the model, which vLLM serves like the original (vLLM can't load
adapters for Qwen3.5's linear-attention layers).

--full trains every weight of the text part instead (about 3.6B numbers; the token embeddings, which are also the
output layer, stay frozen unless --train-embeddings). The weights are kept in float32 and the math runs in bfloat16
(autocast): an update of 1e-5 is too small to register on a bfloat16 weight. float32 weights, their gradients and
AdamW's two running averages take ~16 bytes a number, ~60 GB, so it needs an 80 GB GPU (A100 / H100). The default
learning rate is 10x lower than LoRA's (1e-5). It saves the trained weights (bfloat16, full_weights.safetensors);
merge_lora.py writes them into a copy of the full model the same way.

Qwen3.5-4B is a picture-and-text model. This trains the text part only (transformers loads it alone
as Qwen3_5ForCausalLM); the picture reader stays as it is.

The model learns only from its own turns: thinking, tool calls and final answers. The system
prompt, the user's question and the tool results are context it reads, not text to imitate.

Run from the ai/ folder. The training libraries aren't project dependencies (they'd add 2 GB
to every laptop install), so they're added for this one run with `--with`. On a GPU, also add
flash-linear-attention: without it the linear-attention layers use a plain-torch path that is many
times slower.

    uv run --with torch --with peft==0.21.2 --with "flash-linear-attention[cuda]==0.6.0" scripts/train_lora.py
    uv run scripts/train_lora.py --check                                               # only count, any computer
    uv run --with torch --with peft==0.21.2 scripts/train_lora.py --base <tiny model> --max-steps 2   # a quick test
    uv run --with torch --with peft==0.21.2 --with "flash-linear-attention[cuda]==0.6.0" scripts/train_lora.py --full

Weights & Biases: when `wandb` is installed and logged in (`wandb login`), every update's loss, learning rate,
gradient size, speed and how much the weights have changed go to the "steady-planner" project; at the end, the
change per layer. Not logged in, or W&B fails: training goes on without it. --no-wandb turns it off.
"""

import argparse
import contextlib
import glob
import json
import math
import random
import re
import time
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

AI_DIR = Path(__file__).resolve().parents[1]
BASE_MODEL = "Qwen/Qwen3.5-4B"
# The layers LoRA adds its matrices to, in all 32 text layers: the 8 full-attention layers (q, k, v, o),
# the 24 linear-attention layers (Gated DeltaNet: qkv, z, b, a in; out), and every feed-forward part.
TARGET_MODULES = ["q_proj", "k_proj", "v_proj", "o_proj",
                  "in_proj_qkv", "in_proj_z", "in_proj_b", "in_proj_a", "out_proj",
                  "gate_proj", "up_proj", "down_proj"]

# How Qwen's chat template marks the model's own turns. Every turn starts "<think>\n", which the server
# writes itself (it ends the prompt), so the model never has to produce it.
ASSISTANT_START = "<|im_start|>assistant\n"
THINK_START = "<think>\n"
TURN_END = "<|im_end|>"


def load_examples(patterns: str | list[str], skip_reminded: bool) -> tuple[list[dict], int]:
    """Read every example from the files matching the pattern(s). Returns (examples, how many were skipped)."""
    examples, skipped = [], 0
    paths = sorted({path for pattern in ([patterns] if isinstance(patterns, str) else patterns) for path in glob.glob(pattern)})
    for path in paths:
        for line in Path(path).read_text(encoding="utf-8").splitlines():
            example = json.loads(line)
            if skip_reminded and example.get("meta", {}).get("reminded"):
                skipped += 1
                continue
            examples.append(example)
    return examples, skipped


def thin_easy(examples: list[dict], keep: float, seed: int = 0) -> tuple[list[dict], int]:
    """Keep only `keep` (0-1) of the examples from tasks the model passed on every try: they teach it little (82% of
    round 1's data). Examples from tasks it sometimes failed are all kept. Returns (examples, how many were dropped)."""
    if keep >= 1:
        return examples, 0
    rng = random.Random(seed)
    easy = lambda e: e.get("meta", {}).get("passed_tries", 0) >= e.get("meta", {}).get("tries", 1)  # noqa: E731
    kept = [e for e in examples if not easy(e) or rng.random() < keep]
    return kept, len(examples) - len(kept)


def assistant_spans(text: str) -> list[tuple[int, int]]:
    """Character ranges of the model's own turns: from after "<|im_start|>assistant\\n<think>\\n" up to and
    including "<|im_end|>", so the model also learns where to stop."""
    spans, position = [], 0
    while (start := text.find(ASSISTANT_START, position)) != -1:
        start += len(ASSISTANT_START)
        if text.startswith(THINK_START, start):
            start += len(THINK_START)
        end = text.find(TURN_END, start)
        end = len(text) if end == -1 else end + len(TURN_END)
        spans.append((start, end))
        position = end
    return spans


def with_argument_objects(messages: list[dict]) -> list[dict]:
    """Tool-call arguments as objects, as Qwen3.5's chat template needs (and vLLM does when serving).
    Examples collected before Nov 12 have them as JSON text."""
    out = []
    for m in messages:
        if m.get("tool_calls"):
            m = {**m, "tool_calls": [
                {**c, "function": {**c["function"], "arguments": json.loads(a) if isinstance(a := c["function"]["arguments"], str) else a}}
                for c in m["tool_calls"]]}
        out.append(m)
    return out


def tokenize(tokenizer, example: dict) -> tuple[list[int], list[int]]:
    """Turn one conversation into (token ids, labels). A label is the token itself where the model
    should learn it, and -100 ("ignore") everywhere else."""
    text = tokenizer.apply_chat_template(with_argument_objects(example["messages"]), tools=example["tools"], tokenize=False)
    encoded = tokenizer(text, return_offsets_mapping=True, add_special_tokens=False)
    spans = assistant_spans(text)
    labels, k = [], 0
    for token, (start, _) in zip(encoded["input_ids"], encoded["offset_mapping"]):
        while k < len(spans) and start >= spans[k][1]:
            k += 1
        inside = k < len(spans) and spans[k][0] <= start < spans[k][1]
        labels.append(token if inside else -100)
    return encoded["input_ids"], labels


def prepare(tokenizer, examples: list[dict], max_length: int) -> tuple[list[tuple], Counter]:
    """Tokenize every example; drop the ones longer than `max_length` tokens. Also returns statistics."""
    data, stats = [], Counter()
    for example in examples:
        ids, labels = tokenize(tokenizer, example)
        kind = example.get("meta", {}).get("task", "unknown").rsplit("-", 1)[0]
        if len(ids) > max_length:
            stats["too long"] += 1
            continue
        data.append((ids, labels))
        stats[f"type {kind}"] += 1
        stats["tokens"] += len(ids)
        stats["trained tokens"] += sum(label != -100 for label in labels)
        stats["longest"] = max(stats["longest"], len(ids))
    return data, stats


def chunked_loss(lm_head, hidden, labels, chunk: int = 2048):
    """Cross-entropy on the trained tokens only, a chunk at a time.

    The normal way computes a score for each of the 151,936 vocabulary tokens at every position at
    once: for a 16,000-token conversation that's ~10 GB on its own. Here only the trained positions
    get scores, a chunk at a time, and each chunk is recomputed during the backward pass instead of
    being kept (checkpoint), so memory stays small.
    """
    import torch
    import torch.nn.functional as F
    from torch.utils.checkpoint import checkpoint

    hidden = hidden[:, :-1].reshape(-1, hidden.size(-1))  # position t predicts token t + 1
    targets = labels[:, 1:].reshape(-1)
    keep = targets != -100
    hidden, targets = hidden[keep], targets[keep]

    def piece(h, y):
        return F.cross_entropy(lm_head(h).float(), y, reduction="sum")

    total = torch.zeros((), device=hidden.device)
    for i in range(0, len(targets), chunk):
        total = total + checkpoint(piece, hidden[i : i + chunk], targets[i : i + chunk], use_reentrant=False)
    return total / max(len(targets), 1)


def learning_rate_factor(step: int, warmup: int, total: int) -> float:
    """Warm up linearly, then decay along a cosine curve to 10% of the peak learning rate."""
    if step < warmup:
        return (step + 1) / warmup
    progress = (step - warmup) / max(1, total - warmup)
    return 0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * min(progress, 1.0)))


# Which part of a layer a LoRA'd module belongs to, from its name (e.g. "model.layers.3.linear_attn.in_proj_qkv").
PARTS = {"self_attn": "attention", "linear_attn": "linear_attention", "mlp": "feed_forward"}


def lora_modules(model) -> list[tuple[str, object]]:
    """The modules that got LoRA matrices, with their names."""
    return [(name, m) for name, m in model.named_modules() if hasattr(m, "lora_A") and "default" in getattr(m, "lora_A", {})]


def part_of(name: str) -> str:
    return next((part for key, part in PARTS.items() if f".{key}." in name), "other")


def layer_of(name: str) -> int:
    found = re.search(r"\.layers\.(\d+)\.", name)
    return int(found[1]) if found else -1


def weight_change(modules: list[tuple[str, object]], base_sq: dict[str, float]) -> tuple[dict, dict, list]:
    """How much training has changed the weights so far, relative to their size: ||ΔW|| / ||W||, where
    ΔW = scale·B·A is what LoRA adds. Returns (by part of the model and "all", by layer, per module).

    ||B·A||² = trace((BᵀB)(AAᵀ)) needs only rank × rank matrices, so this is cheap enough for every update
    (forming B·A itself would be up to 9216 × 2560 numbers for each of 248 modules)."""
    import torch

    change, size = defaultdict(float), defaultdict(float)
    by_layer_change, by_layer_size, per_module = defaultdict(float), defaultdict(float), []
    with torch.no_grad():
        for name, m in modules:
            a, b = m.lora_A["default"].weight.float(), m.lora_B["default"].weight.float()
            sq = max(0.0, float(((b.T @ b) * (a @ a.T)).sum())) * m.scaling["default"] ** 2
            for key in (part_of(name), "all"):
                change[key] += sq
                size[key] += base_sq[name]
            by_layer_change[layer_of(name)] += sq
            by_layer_size[layer_of(name)] += base_sq[name]
            per_module.append(math.sqrt(sq / base_sq[name]))
    by_part = {k: math.sqrt(change[k] / size[k]) for k in change}
    by_layer = {k: math.sqrt(by_layer_change[k] / by_layer_size[k]) for k in sorted(by_layer_change)}
    return by_part, by_layer, per_module


def full_weight_change(params: list[tuple[str, object]], start: dict) -> tuple[dict, dict, list]:
    """The same measure for full fine-tuning: ||W - W0|| / ||W0||, with W0 the weights before training (kept on the
    CPU). Returns (by part of the model and "all", by layer, per weight), like weight_change."""
    import torch

    change, size = defaultdict(float), defaultdict(float)
    by_layer_change, by_layer_size, per_module = defaultdict(float), defaultdict(float), []
    with torch.no_grad():
        for name, p in params:
            w0 = start[name].to(p.device, torch.float32)
            sq, base = float((p.float() - w0).pow(2).sum()), float(w0.pow(2).sum())
            if base == 0:
                continue
            for key in (part_of(name), "all"):
                change[key] += sq
                size[key] += base
            if layer_of(name) >= 0:
                by_layer_change[layer_of(name)] += sq
                by_layer_size[layer_of(name)] += base
            per_module.append(math.sqrt(sq / base))
    by_part = {k: math.sqrt(change[k] / size[k]) for k in change}
    by_layer = {k: math.sqrt(by_layer_change[k] / by_layer_size[k]) for k in sorted(by_layer_change)}
    return by_part, by_layer, per_module


def start_wandb(args, stats: Counter, n_examples: int, total_steps: int):
    """A W&B run, or None when W&B isn't installed, isn't logged in, or fails: training never depends on it."""
    if args.no_wandb:
        return None
    try:
        import wandb
    except ImportError:
        print("W&B isn't installed, so nothing is logged there (uv pip install wandb, then wandb login).", flush=True)
        return None
    try:
        config = {"base": args.base, "mode": "full" if args.full else "lora", "rank": None if args.full else args.rank,
                  "lora_alpha": None if args.full else 2 * args.rank, "learning_rate": args.lr,
                  "epochs": args.epochs, "accum": args.accum, "updates": total_steps, "max_length": args.max_length,
                  "examples": n_examples, "skip_reminded": args.skip_reminded, "target_modules": TARGET_MODULES,
                  "tokens": stats["tokens"], "trained_tokens": stats["trained tokens"],
                  "examples_by_type": {k[5:]: v for k, v in stats.items() if k.startswith("type ")}}
        run = wandb.init(project=args.wandb_project, config=config, dir=str(Path(args.out).parent),
                         name=f"{'full' if args.full else f'lora-r{args.rank}'}-{n_examples}ex-{datetime.now():%m%d-%H%M}")
        print(f"Logging to W&B: {run.url}", flush=True)
        return run
    except Exception as error:  # noqa: BLE001 (not logged in, no network, ...)
        print(f"W&B didn't start ({error}); training goes on without it.", flush=True)
        return None


def train(args, data: list[tuple], stats: Counter) -> None:
    import torch
    from peft import LoraConfig, get_peft_model
    from transformers import AutoModelForCausalLM

    random.seed(args.seed)
    torch.manual_seed(args.seed)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"Loading {args.base} on {device}...", flush=True)
    # The text part only. Its weights are stored as "model.language_model.layers..." and transformers renames
    # them; if that ever failed, the layers would start from random numbers, so check nothing is missing.
    # Full fine-tuning keeps float32 weights (see the top of this file); LoRA's frozen weights can stay bfloat16.
    dtype = torch.float32 if args.full else torch.bfloat16
    model, info = AutoModelForCausalLM.from_pretrained(args.base, dtype=dtype, output_loading_info=True)
    missing = [k for k in info["missing_keys"] if k != "lm_head.weight"]  # lm_head is the embeddings (tied)
    if missing:
        raise SystemExit(f"{len(missing)} weights weren't found in {args.base}, e.g. {missing[:3]}")
    model = model.to(device)
    try:
        import fla  # noqa: F401  (transformers uses its fast kernels when it's installed)
    except ImportError:
        if device == "cuda":
            print("WARNING: flash-linear-attention isn't installed, so training is many times slower.", flush=True)
    model.config.use_cache = False
    # Keep only each layer's input during the forward pass and recompute the rest when computing
    # gradients: slower (~30%) but needs far less memory for long conversations.
    model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    if args.full:
        if not args.train_embeddings:  # also the output layer (tied): a few hundred examples shouldn't move it
            model.get_input_embeddings().weight.requires_grad_(False)
        inner, modules, base_sq = model, [], {}
        named = [(name, p) for name, p in model.named_parameters() if p.requires_grad]
        start = {name: p.detach().to("cpu", torch.bfloat16) for name, p in named}  # exact: the checkpoint is bfloat16
        count = sum(p.numel() for _, p in named)
        print(f"Full fine-tuning: {count:,} weights train (~{16 * count / 1e9:.0f} GB for weights, gradients and "
              f"AdamW's averages), learning rate {args.lr:g}", flush=True)
    else:
        config = LoraConfig(r=args.rank, lora_alpha=2 * args.rank, lora_dropout=0.05,
                            target_modules=TARGET_MODULES, task_type="CAUSAL_LM")
        model = get_peft_model(model, config)
        model.print_trainable_parameters()
        inner = model.get_base_model()  # the original model, now with LoRA matrices inside its layers
        modules = lora_modules(model)
        with torch.no_grad():  # ||W||² of each original weight, for "how much has it changed" (they stay frozen)
            base_sq = {name: float(m.base_layer.weight.float().pow(2).sum()) for name, m in modules}
    # bfloat16 math for float32 weights (full fine-tuning on a GPU); LoRA's weights are bfloat16 already.
    autocast = torch.autocast("cuda", dtype=torch.bfloat16) if args.full and device == "cuda" else contextlib.nullcontext()

    trainable = [p for p in model.parameters() if p.requires_grad]
    optimizer = torch.optim.AdamW(trainable, lr=args.lr, weight_decay=0.0, fused=device == "cuda")
    micro_steps = len(data) * args.epochs  # one conversation at a time
    total_steps = math.ceil(micro_steps / args.accum)  # weights update once per `accum` conversations
    if args.max_steps:
        total_steps = min(total_steps, args.max_steps)
    warmup = max(1, round(0.1 * total_steps))
    scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda s: learning_rate_factor(s, warmup, total_steps))
    print(f"{len(data)} conversations x {args.epochs} epochs = {total_steps} updates "
          f"(each from {args.accum} conversations)", flush=True)
    run = start_wandb(args, stats, len(data), total_steps)

    model.train()
    history, started, step, done, window_loss, window_tokens = [], time.time(), 0, 0, [], 0
    order = [i for _ in range(args.epochs) for i in random.sample(range(len(data)), len(data))]
    for n, index in enumerate(order, 1):
        ids, labels = data[index]
        input_ids = torch.tensor([ids], device=device)
        with autocast:
            hidden = inner.model(input_ids=input_ids).last_hidden_state
            loss = chunked_loss(inner.lm_head, hidden, torch.tensor([labels], device=device))
        (loss / args.accum).backward()
        window_loss.append(loss.item())
        window_tokens += len(ids)

        if n % args.accum == 0 or n == len(order):
            grad_norm = float(torch.nn.utils.clip_grad_norm_(trainable, 1.0))
            optimizer.step()
            scheduler.step()
            optimizer.zero_grad(set_to_none=True)
            step += 1
            elapsed = time.time() - started
            average = sum(window_loss) / len(window_loss)
            history.append(round(average, 4))
            print(f"update {step}/{total_steps}  loss {average:.3f}  lr {scheduler.get_last_lr()[0]:.1e}  "
                  f"{window_tokens / max(elapsed - done, 1e-6):.0f} tokens/s  "
                  f"{elapsed / 60:.1f} min, about {elapsed / step * (total_steps - step) / 60:.0f} min left", flush=True)
            if run:
                try:
                    by_part = {} if args.full else weight_change(modules, base_sq)[0]  # full: measured at the end
                    run.log({"train/loss": average, "train/learning_rate": scheduler.get_last_lr()[0],
                             "train/grad_norm": grad_norm, "train/tokens_per_s": window_tokens / max(elapsed - done, 1e-6),
                             "train/epoch": n / len(data), **{f"weights/change_{k}": v for k, v in by_part.items()}},
                            step=step)
                except Exception as error:  # noqa: BLE001 (never stop training for a chart)
                    print(f"W&B logging failed ({error}); continuing.", flush=True)
            window_loss, window_tokens, done = [], 0, elapsed
            if step >= total_steps:
                break

    out = Path(args.out)
    if args.full:  # the trained weights only, as bfloat16 like the checkpoint (merge_lora.py puts them in place)
        from safetensors.torch import save_file

        out.mkdir(parents=True, exist_ok=True)
        save_file({name: p.detach().to("cpu", torch.bfloat16).contiguous() for name, p in named},
                  out / "full_weights.safetensors", metadata={"format": "pt"})
    else:
        model.save_pretrained(out)  # only the LoRA matrices (the adapter), not the 8 GB model
    summary = {
        "base": args.base, "mode": "full" if args.full else "lora", "examples": len(data), "epochs": args.epochs,
        "updates": step, "accum": args.accum, "learning_rate": args.lr, "rank": None if args.full else args.rank,
        "trainable_parameters": sum(p.numel() for p in trainable), "max_length": args.max_length,
        "skip_reminded": args.skip_reminded, "loss_per_update": history,
        "minutes": round((time.time() - started) / 60, 1),
        "peak_gpu_gb": round(torch.cuda.max_memory_allocated() / 1e9, 1) if device == "cuda" else None,
        "data": {k: v for k, v in stats.items()},
    }
    by_part, by_layer, per_module = full_weight_change(named, start) if args.full else weight_change(modules, base_sq)
    # Layer numbers as text: W&B's summary (like JSON) only takes text keys; ints crashed the final W&B step on Nov 14.
    summary["weight_change"] = {"by_part": by_part, "by_layer": {str(k): v for k, v in by_layer.items()}}
    (out / "train_summary.json").write_text(json.dumps(summary, indent=2))
    what = "the fully fine-tuned weights" if args.full else "the adapter"
    print(f"Saved {what} to {out} ({summary['minutes']} min, loss {history[0]} -> {history[-1]})")
    print("weights changed by (||ΔW|| / ||W||): " + ", ".join(f"{k} {v:.4f}" for k, v in sorted(by_part.items())))
    if run:
        try:
            import wandb

            table = wandb.Table(data=[[layer, change] for layer, change in by_layer.items()], columns=["layer", "change"])
            run.log({"weights/change_by_layer": wandb.plot.bar(table, "layer", "change", title="How much each layer changed"),
                     "weights/change_per_module": wandb.Histogram(per_module)})
            run.summary.update({k: v for k, v in summary.items() if k not in ("loss_per_update", "data")})
            run.finish()
        except Exception as error:  # noqa: BLE001
            print(f"W&B final logging failed ({error}).", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Fine-tune the model on collected examples, with LoRA or every weight.")
    parser.add_argument("--data", nargs="+", default=[str(AI_DIR / "data" / "*.jsonl")],
                        help="files with training examples (one or more patterns, e.g. this round's and earlier rounds')")
    parser.add_argument("--easy-keep", type=float, default=1.0,
                        help="keep this share (0-1) of the examples from tasks the model passed on every try")
    parser.add_argument("--out", default=str(AI_DIR / "out" / "lora"), help="where to save the adapter")
    parser.add_argument("--base", default=BASE_MODEL, help="the model to fine-tune")
    parser.add_argument("--epochs", type=int, default=2, help="passes over the data")
    parser.add_argument("--full", action="store_true", help="train every weight of the text part, not LoRA (80 GB GPU)")
    parser.add_argument("--train-embeddings", action="store_true", help="with --full, train the token embeddings too")
    parser.add_argument("--lr", type=float, default=None, help="peak learning rate (default 1e-4 for LoRA, 1e-5 for --full)")
    parser.add_argument("--rank", type=int, default=16, help="LoRA rank: size of the extra matrices")
    parser.add_argument("--accum", type=int, default=8, help="conversations per weight update")
    parser.add_argument("--max-length", type=int, default=16384, help="skip longer conversations (tokens)")
    parser.add_argument("--skip-reminded", action="store_true", help="leave out examples that needed the reminder")
    parser.add_argument("--max-steps", type=int, default=0, help="stop after this many updates (for a quick test)")
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--check", action="store_true", help="only tokenize and print statistics")
    parser.add_argument("--wandb-project", default="steady-planner", help="the W&B project to log to")
    parser.add_argument("--no-wandb", action="store_true", help="don't log to W&B even if it's set up")
    args = parser.parse_args()
    if args.lr is None:
        args.lr = 1e-5 if args.full else 1e-4

    from transformers import AutoTokenizer

    examples, skipped = load_examples(args.data, args.skip_reminded)
    if not examples:
        raise SystemExit(f"No examples in {args.data}. Collect some first: scripts/collect_traces.py")
    examples, dropped = thin_easy(examples, args.easy_keep, args.seed)
    if dropped:
        print(f"Left out {dropped} examples from tasks passed on every try (--easy-keep {args.easy_keep})")
    tokenizer = AutoTokenizer.from_pretrained(args.base)
    data, stats = prepare(tokenizer, examples, args.max_length)
    print(f"{len(examples) + skipped} examples: {len(data)} used, {stats['too long']} longer than "
          f"{args.max_length} tokens, {skipped} skipped because they needed the reminder")
    print(f"{stats['tokens']:,} tokens, {stats['trained tokens']:,} of them the model's own "
          f"({stats['trained tokens'] / max(stats['tokens'], 1):.0%}); longest {stats['longest']:,}")
    print("by task type: " + ", ".join(f"{k[5:]} {v}" for k, v in sorted(stats.items()) if k.startswith("type ")))
    if not args.check:
        train(args, data, stats)


if __name__ == "__main__":
    main()
