"""Every failed eval run, grouped by case, to decide what to fix: the test, the code, or the model.

    uv run scripts/failures.py evals/<results>.jsonl [more.jsonl ...] [--category plan depends] [--answers]

Prints the pass rate per category, then each case that failed at least once: how often, which checks failed
(counted across its runs), the tools the model called, how many rounds it used, and (with --answers) the final
answer of each failed run. Cases that fail every run come first: they are the most likely to have one cause.
"""

import argparse
import collections
import json
from pathlib import Path


def load(paths: list[str]) -> list[dict]:
    runs = []
    for path in paths:
        for line in Path(path).read_text().splitlines():
            if line.strip():
                runs.append(json.loads(line))
    return runs


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("files", nargs="+")
    parser.add_argument("--category", nargs="*", help="only these categories")
    parser.add_argument("--answers", action="store_true", help="print each failed run's final answer")
    args = parser.parse_args()

    runs = [r for r in load(args.files) if not args.category or r["category"] in args.category]
    by_category = collections.defaultdict(lambda: [0, 0])
    for r in runs:
        by_category[r["category"]][0] += r["passed"]
        by_category[r["category"]][1] += 1
    passed = sum(p for p, _ in by_category.values())
    print(f"{passed}/{len(runs)} runs passed ({100 * passed / max(1, len(runs)):.1f}%)\n")
    for cat, (p, n) in sorted(by_category.items(), key=lambda kv: kv[1][0] / kv[1][1]):
        print(f"  {cat:10} {p:3}/{n:<3} {100 * p / n:5.1f}%")

    cases = collections.defaultdict(list)
    for r in runs:
        cases[r["scenario"]].append(r)
    failing = [(name, rs) for name, rs in cases.items() if any(not r["passed"] for r in rs)]
    failing.sort(key=lambda item: (-sum(not r["passed"] for r in item[1]) / len(item[1]), item[0]))
    print(f"\n{len(failing)} cases failed at least once ({sum(not r['passed'] for r in runs)} failed runs)\n")
    for name, rs in failing:
        bad = [r for r in rs if not r["passed"]]
        print(f"=== {name}  failed {len(bad)}/{len(rs)}")
        print(f"    Q: {rs[0]['question']}")
        reasons = collections.Counter(f for r in bad for f in r["failures"])
        for reason, count in reasons.most_common():
            print(f"    - {reason}  (x{count})")
        tools = collections.Counter(" > ".join(r.get("tools") or ["no tools"]) for r in bad)
        print(f"    tools: {'; '.join(f'{t} (x{c})' for t, c in tools.most_common(3))}")
        print(f"    rounds: {[r.get('rounds') for r in bad]}  nudged: {sum(bool(r.get('nudged')) for r in bad)}")
        if args.answers:
            for r in bad:
                print(f"    A: {(r.get('answer') or '').strip()[:400]}")
        print()


if __name__ == "__main__":
    main()
