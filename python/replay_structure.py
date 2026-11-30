"""Replay structure_check's per-function measures over a repository's past merges.

    uv run python replay_structure.py --repo <clone> --folder packages/backend --scope app \
        --merges 23 [--ceilings nesting=3,4,5 --ceilings npath=200,1000]

The evidence behind a gate's numbers. For each of the last `--merges` first-parent merges that
touched `--folder`, it measures every function in the `.py` files the merged branch changed under
`--folder/--scope`, at the merge-base and at the branch tip, as `structure_check.py --base` would
have on that branch's last push. It prints, for each optional measure:

- its distribution over the scope in the checked-out tree;
- for each ceiling, how many functions are already over it, and which merges it would have
  failed: a new function over it, or one that crossed it (the cognitive measure's rule);
- which merges made an existing function worse on it: with no ceiling, the advisory lines
  the hook prints for the measures that print one.

It reads history and the checked-out tree only, and writes nothing. Not shipped: `init` copies
`tools/`, and this is the development evidence for what lives there.
"""

from __future__ import annotations

import argparse
import collections
import pathlib
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "tools" / "python"))

from structure_check import (  # noqa: E402
    SKIP_FOLDERS,
    Measures,
    complexities,
    python_in_name_status,
)

DEFAULT_CEILINGS = {"nesting": [3, 4, 5], "npath": [200, 1000, 10000]}


def git(repo: pathlib.Path, *args: str) -> str:
    done = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, encoding="utf-8"
    )
    if done.returncode != 0:
        raise SystemExit(f"git {' '.join(args)}: {done.stderr.strip()}")
    return done.stdout


@dataclass(frozen=True)
class FunctionChange:
    path: str
    name: str
    was: Measures | None
    now: Measures

    def value(self, measure: str) -> tuple[int | None, int]:
        was = getattr(self.was, measure) if self.was else None
        return was, getattr(self.now, measure)

    def describe(self, measure: str) -> str:
        was, now = self.value(measure)
        return f"{self.path.rsplit('/', 1)[-1]} {self.name} {'new' if was is None else was}→{now}"


@dataclass(frozen=True)
class Merge:
    sha: str
    changes: list[FunctionChange]


def merges_touching(repo: pathlib.Path, folder: str, count: int) -> list[str]:
    out = git(
        repo, "log", "--first-parent", "--merges", "--format=%H", "-n", str(count), "--", folder
    )
    return out.split()


def measure_merge(repo: pathlib.Path, sha: str, scope: str) -> Merge:
    """What structure_check.py --base <first parent> would have measured on the merged branch."""
    tip = f"{sha}^2"
    merge_base = git(repo, "merge-base", f"{sha}^1", tip).strip()
    out = git(repo, "diff", "--name-status", "-M", "-z", merge_base, tip, "--", scope)
    changes: list[FunctionChange] = []
    for old, new in python_in_name_status(out):
        before = complexities(git(repo, "show", f"{merge_base}:{old}")) if old else {}
        after = complexities(git(repo, "show", f"{tip}:{new}"))
        changes += [FunctionChange(new, name, before.get(name), m) for name, m in after.items()]
    return Merge(sha[:9], changes)


def gated(change: FunctionChange, measure: str, ceiling: int) -> bool:
    """New over the ceiling, or crossed it: the rule an optional maximum is gated with."""
    was, now = change.value(measure)
    return now > ceiling and (was is None or was <= ceiling)


def worse(change: FunctionChange, measure: str) -> bool:
    """An existing function that got worse on the measure."""
    was, now = change.value(measure)
    return was is not None and now > was


def distribution(repo: pathlib.Path, scope: str, measure: str) -> collections.Counter[int]:
    found: collections.Counter[int] = collections.Counter()
    root = repo / scope
    for file in sorted(root.rglob("*.py")):
        folders = file.relative_to(root).parts[:-1]
        if any(part.startswith(".") or part in SKIP_FOLDERS for part in folders):
            continue
        for measures in complexities(file.read_text(encoding="utf-8")).values():
            found[getattr(measures, measure)] += 1
    return found


def selected(
    merges: list[Merge], keep: Callable[[FunctionChange], bool]
) -> list[tuple[Merge, list[FunctionChange]]]:
    """Each merge with the changes `keep` selects, leaving out merges with none."""
    picked = [(merge, [c for c in merge.changes if keep(c)]) for merge in merges]
    return [(merge, changes) for merge, changes in picked if changes]


def named(picked: list[tuple[Merge, list[FunctionChange]]], measure: str) -> str:
    return (
        "; ".join(
            f"{merge.sha}: " + ", ".join(change.describe(measure) for change in changes)
            for merge, changes in picked
        )
        or "-"
    )


def bands(counts: collections.Counter[int]) -> list[tuple[str, int]]:
    """Each value with its count, or, when there are more than a dozen values, power-of-two bands:
    NPath runs into the millions."""
    if len(counts) <= 12:
        return [(str(value), counts[value]) for value in sorted(counts)]
    banded: collections.Counter[int] = collections.Counter()
    for value, functions in counts.items():
        banded[max(value - 1, 0).bit_length()] += functions
    return [
        (str(1 << band) if band < 2 else f"{(1 << (band - 1)) + 1}–{1 << band}", banded[band])
        for band in sorted(banded)
    ]


def print_measure(
    measure: str, counts: collections.Counter[int], merges: list[Merge], ceilings: list[int]
) -> None:
    print(f"## {measure}: {sum(counts.values())} functions\n")
    print("| value | functions |\n| ---: | ---: |")
    for label, functions in bands(counts):
        print(f"| {label} | {functions} |")
    print(f"\n### max-{measure} over {len(merges)} merges that changed a function\n")
    print("| ceiling | already over | merges failed | what fails them |")
    print("| ---: | ---: | ---: | --- |")
    for ceiling in ceilings:
        over = sum(n for value, n in counts.items() if value > ceiling)
        failing = selected(merges, lambda c, ceiling=ceiling: gated(c, measure, ceiling))
        print(f"| {ceiling} | {over} | {len(failing)} | {named(failing, measure)} |")
    worsened = selected(merges, lambda c: worse(c, measure))
    functions = sum(len(changes) for _, changes in worsened)
    print(f"\nMade an existing function worse: {len(worsened)} merges, {functions} function(s):")
    print(f"{named(worsened, measure)}\n")


# The two gated measures, and whether each keeps the "already over and grew" case, as
# structure_check.complexity_regressions gates them.
GATED = (("complexity", True), ("cognitive", False))


def fails(change: FunctionChange, measure: str, limit: int, step: int, over_grew: bool) -> bool:
    """Whether the gate fails `change` on `measure` when a worsening of up to `step` is
    tolerated. A new function over the limit has no base to grow from, so no step applies."""
    was, now = change.value(measure)
    if now <= limit:
        return False
    if was is None:
        return True
    if was <= limit or over_grew:
        return now - was > step
    return False


def failing(merges: list[Merge], limit: int, step: int, measures=GATED) -> list[Merge]:
    return [
        merge
        for merge in merges
        if any(
            fails(change, measure, limit, step, over_grew)
            for change in merge.changes
            for measure, over_grew in measures
        )
    ]


def print_tolerance(merges: list[Merge], limit: int, steps: list[int]) -> None:
    """Per step: how many merges the complexity gate fails, per measure and together, and which
    of step 0's failures each step lets through, named."""
    print(f"## Tolerance over {len(merges)} merges that changed a function (limit {limit})\n")
    print("| step | complexity fails | cognitive fails | either fails | passes that failed at 0 |")
    print("| ---: | ---: | ---: | ---: | --- |")
    for step in steps:
        per = [len(failing(merges, limit, step, (gate,))) for gate in GATED]
        let_through = [
            f"{merge.sha}: "
            + ", ".join(
                f"{change.path.rsplit('/', 1)[-1]} {change.name} {measure} "
                f"{change.value(measure)[0]}→{change.value(measure)[1]}"
                for change in merge.changes
                for measure, over_grew in GATED
                if fails(change, measure, limit, 0, over_grew)
                and not fails(change, measure, limit, step, over_grew)
            )
            for merge in merges
        ]
        named = "; ".join(entry for entry in let_through if not entry.endswith(": ")) or "-"
        either = len(failing(merges, limit, step))
        print(f"| {step} | {per[0]} | {per[1]} | {either} | {named} |")
    print()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--repo", type=pathlib.Path, required=True)
    parser.add_argument("--folder", required=True, help="the Python project, from the repo root")
    parser.add_argument("--scope", default=".", help="what structure_check is given, in --folder")
    parser.add_argument("--merges", type=int, default=23)
    parser.add_argument(
        "--ceilings",
        action="append",
        default=[],
        help="measure=a,b,c; once per measure, the defaults for the rest",
    )
    parser.add_argument(
        "--steps",
        help="a,b,c: replay the complexity gate tolerating each worsening step instead",
    )
    parser.add_argument("--limit", type=int, default=10, help="max-complexity, for --steps")
    args = parser.parse_args()
    scope = f"{args.folder}/{args.scope}".removesuffix("/.")
    ceilings = dict(DEFAULT_CEILINGS)
    for given in args.ceilings:
        measure, _, values = given.partition("=")
        ceilings[measure] = [int(value) for value in values.split(",")]

    head = git(args.repo, "rev-parse", "--short=9", "HEAD").strip()
    shas = merges_touching(args.repo, args.folder, args.merges)
    merges = [merge for sha in shas if (merge := measure_merge(args.repo, sha, scope)).changes]
    print(f"# {scope} at {head}: the last {len(shas)} merges touching {args.folder}\n")
    if args.steps:
        print_tolerance(merges, args.limit, [int(step) for step in args.steps.split(",")])
        return 0
    for measure, values in ceilings.items():
        print_measure(measure, distribution(args.repo, scope, measure), merges, values)
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    sys.exit(main())
