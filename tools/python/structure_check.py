"""Fail when a branch makes its Python worse than it was at its base.

    python structure_check.py --base origin/dev [path ...]
    python structure_check.py --report --base origin/dev [path ...]
    python structure_check.py --score [path ...]

Compares the working tree with the merge-base of HEAD and --base, and fails only on what the
branch introduced, never on what was already there:

- complexity (mccabe, the measure ruff's C901 copies), in the .py files the branch changed: a
  new function over the limit, one that crossed it, or one already over it that grew. A nested
  function is named on its own (`outer.inner`), the way C901 names it, and its decisions also
  count towards the function enclosing it;
- cognitive complexity, the same way and against the same limit, because it is a different
  measure rather than a stricter one: it charges for nesting rather than counting branches, so
  a function can cross it while its complexity stays under. Five `if`s one inside the next is
  complexity 6 and cognitive 15. The number is scb-check's, so the gate and --score agree on
  it. Gated on new functions and ones that crossed the limit only, never on the one already
  over it that grew: a codebase can hold far more functions over the cognitive limit than over
  the cyclomatic one, so holding all of them still is a much bigger ask;
- nesting depth, the same way as cognitive, but only when `max-nesting` is declared. Without
  it, a function the branch made deeper is an advisory line that never fails;
- NPath, the acyclic paths through a function, the same way as nesting with `max-npath`. Without
  it, nothing is printed: one more `if` in sequence doubles it, so it would print on most pushes;
- duplication (jscpd, on the paths as they are and as they were at base): a clone that is not
  at base, and most of one of its copies is code the branch added. jscpd's own "new" alone
  would also count an old clone that grew by a token at its edge, as appending a function
  after it does. (jscpd's --baseline-from-ref does the base scan itself, but reads the whole
  repository: 65s on JewelryX, against under a second for the paths alone.)
- import cycles, over the modules the paths hold: a cycle none of the base's cycles contains.
  Only the imports that run when a module is imported count, so an import inside a function
  and one in the body of `if TYPE_CHECKING:` are not edges — both are how a cycle is
  deliberately broken, and reporting them would be advice to undo the fix. An `else` branch
  of `if TYPE_CHECKING:` does run, so imports there are edges like any other.

Exits (each `return` and `raise`, plus a reachable end) are measured too, and only reported.

--report prints every function the branch changed, base to head on each measure, as one markdown
table for a reviewer, worst first; one sentence when nothing got more complex. It exits 0.

--score is the other mode, and it never fails: it runs scb-check (uvx scb-check==0.2.0) and
prints the two composites SlopCodeBench measures, verbosity and erosion, with what each is
made of. A repo-wide score is not something one change should fail on, and it moves for
reasons a diff cannot see, so it is there to compare two runs, not to gate one. It is not a
pre-push step: the first uvx run downloads scb-check's dependencies.

The paths (default: the current folder) limit all of them. The limit is `max-complexity` in
[tool.structure-check] of ./pyproject.toml, 10 without one; `max-nesting` and `max-npath` there
are optional. Exits 0 when nothing new is worse (and when no .py file changed), 1 when something
is, 2 when it cannot run.
"""

from __future__ import annotations

import argparse
import ast
import io
import json
import math
import os
import pathlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tokenize
import tomllib
from collections.abc import Callable, Iterator
from dataclasses import dataclass

import mccabe

DEFAULT_MAX_COMPLEXITY = 10
SKIP_FOLDERS = frozenset({"__pycache__", "node_modules", "venv", ".venv"})
WINDOWS_LONG_PATH = "\\\\?\\"
# scb-check owns the composite scores, and its rule set changes between releases, so an
# unpinned run makes verbosity incomparable across runs (its own source says so).
SCB_CHECK = "scb-check==0.2.0"
# How many mass carriers `--score` names before it stops and counts the rest.
HEAVY_SHOWN = 5


class StructureError(Exception):
    """The check cannot run: no git, an unknown base, no jscpd."""


@dataclass(frozen=True)
class Regression:
    """A finding. An advisory one is printed and never fails the push."""

    where: str
    message: str
    advisory: bool = False

    def __str__(self) -> str:
        return f"{self.where} {self.message}"


def git(*args: str) -> str:
    done = subprocess.run(["git", *args], capture_output=True, text=True, encoding="utf-8")
    if done.returncode != 0:
        raise StructureError(f"git {' '.join(args)}: {done.stderr.strip()}")
    return done.stdout


def unquote_git_path(path: str) -> str:
    """A pathname git printed C-quoted back as the name it stands for.

    With the default `core.quotePath`, `git diff` writes a pathname holding a non-ASCII or
    control byte as `"caf\\303\\251.py"`, so it no longer ends in `.py` and every structure
    check that looks for `.py` silently skips it. `-z` avoids the quoting for name lists; a
    patch's `+++` header has no such form, so it is unquoted here.
    """
    if len(path) < 2 or not (path.startswith('"') and path.endswith('"')):
        return path
    raw = bytearray()
    i, end = 1, len(path) - 1
    while i < end:
        char = path[i]
        if char != "\\":
            raw += char.encode("utf-8")
            i += 1
        elif path[i + 1] in "01234567":
            j = i + 1
            while j < end and j < i + 4 and path[j] in "01234567":
                j += 1
            raw.append(int(path[i + 1 : j], 8))
            i = j
        else:
            raw.append(
                {
                    "a": 7,
                    "b": 8,
                    "t": 9,
                    "n": 10,
                    "v": 11,
                    "f": 12,
                    "r": 13,
                    '"': 34,
                    "\\": 92,
                }.get(path[i + 1], ord(path[i + 1]))
            )
            i += 2
    return raw.decode("utf-8", "surrogateescape")


def changed_python(merge_base: str, paths: list[str]) -> list[tuple[str | None, str]]:
    """(path at base or None, path now) for each .py file added, changed or renamed since base.

    `-z` because the default human-readable form C-quotes a non-ASCII pathname, and the quoted
    form does not end in `.py`: the file is skipped as if it were not Python at all.
    """
    out = git("diff", "--name-status", "-M", "--relative", "-z", merge_base, "--", *paths)
    return python_in_name_status(out)


def python_in_name_status(out: str) -> list[tuple[str | None, str]]:
    """(path at base or None, path now) for each .py file added, changed or renamed in the
    output of `git diff --name-status -M -z`."""
    return [
        (None if status == "A" else old, new)
        for status, old, new in name_status_entries(out)
        if new.endswith(".py") and status in "AMR"
    ]


def name_status_entries(out: str) -> Iterator[tuple[str, str, str]]:
    """(status letter, old path, new path) per entry: a rename or copy has two paths after its
    status, every other entry one, which is then both."""
    fields = iter(out.split("\0"))
    for status in fields:
        if not status:
            return
        old = next(fields)
        yield status[0], old, next(fields) if status[0] in "RC" else old


def added_lines(
    merge_base: str, paths: list[str], *, with_deletions: bool = False
) -> dict[str, set[int]]:
    """Path -> the line numbers the branch added or changed in it.

    `with_deletions` also marks the two lines either side of a hunk that only deleted lines
    (`@@ -10,3 +9,0 @@`), so a function the branch only removed lines from counts as touched."""
    out = git("diff", "-U0", "--relative", merge_base, "--", *paths)
    added: dict[str, set[int]] = {}
    lines: set[int] = set()
    for line in out.splitlines():
        if line.startswith("+++ "):
            name = unquote_git_path(line[4:])
            if name.startswith("b/"):
                name = name[2:]
            lines = set() if name == "/dev/null" else added.setdefault(name, set())
        elif line.startswith("@@"):
            lines.update(hunk_lines(line, with_deletions))
    return added


def hunk_lines(header: str, with_deletions: bool) -> range:
    """The new-side lines a `-U0` hunk header (`@@ -a,b +c,d @@`) covers. A hunk that only
    deleted (`d` is 0) covers none, or, `with_deletions`, the lines either side of the gap."""
    start, _, count = header.split(" ")[2][1:].partition(",")
    if with_deletions and count == "0":
        return range(int(start), int(start) + 2)
    return range(int(start), int(start) + int(count or 1))


def complexity_of(node: ast.AST) -> int:
    """One function's complexity, graphing it on its own. A function nested inside it still
    counts towards it, which is what ruff's C901 does too."""
    visitor = mccabe.PathGraphingAstVisitor()
    visitor.preorder(ast.Module(body=[node], type_ignores=[]), visitor)
    return max((g.complexity() for g in visitor.graphs.values()), default=0)


# scb-check's cognitive complexity, which is the number `--score` reports and the one the
# published measure is comparable with. A flow break costs one plus how deep it sits, a boolean
# operator costs one *each* (so `a and b and c` is 2, not 1), and `break`/`continue` cost one and
# are not walked into. `elif` and `else` are clauses of one `if_statement` in the grammar, so
# each costs one plus the depth *inside* the `if`, and their bodies sit one deeper again.
COGNITIVE_FLOW = (ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler, ast.IfExp)


def _statements_cognitive(statements: list[ast.stmt], nesting: int) -> int:
    return sum(cognitive_of_node(s, nesting) for s in statements)


def elif_of(chain: ast.If, branch: list[ast.stmt]) -> ast.If | None:
    """The `elif` that `branch`, the `orelse` of an `if` chain that started at `chain`, is, or
    None when it is an `else`.

    Python's ast nests `elif` and `else` in `orelse`; the grammar has them as clauses of the
    same `if_statement`. An `elif` is told from an `else:` that happens to open with an `if` by
    where that `if` starts: an `elif` lines up with the `if` it continues, and the body of an
    `else` is indented past it."""
    head = branch[0]
    if len(branch) == 1 and isinstance(head, ast.If) and head.col_offset == chain.col_offset:
        return head
    return None


def _if_cognitive(node: ast.If, nesting: int) -> int:
    """The `elif`/`else` chain is walked here rather than recursed into: see `elif_of`."""
    total = 1 + nesting
    total += cognitive_of_node(node.test, nesting + 1)
    total += _statements_cognitive(node.body, nesting + 1)
    branch = node.orelse
    while branch:
        total += 1 + (nesting + 1)
        if head := elif_of(node, branch):
            total += cognitive_of_node(head.test, nesting + 2)
            total += _statements_cognitive(head.body, nesting + 2)
            branch = head.orelse
        else:
            total += _statements_cognitive(branch, nesting + 2)
            branch = []
    return total


def _loop_cognitive(node: ast.For | ast.AsyncFor | ast.While, nesting: int) -> int:
    total = 1 + nesting
    # The else body is walked by the branch below, at its own depth; the generic child sweep
    # here must not also visit it, or every loop else is counted twice.
    else_body = {id(statement) for statement in node.orelse}
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.expr, ast.stmt)) and id(child) not in else_body:
            total += cognitive_of_node(child, nesting + 1)
    if node.orelse:
        total += 1 + (nesting + 1)
        total += _statements_cognitive(node.orelse, nesting + 2)
    return total


def _try_cognitive(node: ast.Try, nesting: int) -> int:
    total = _statements_cognitive(node.body, nesting)
    for handler in node.handlers:
        total += 1 + nesting
        if handler.type is not None:
            total += cognitive_of_node(handler.type, nesting + 1)
        total += _statements_cognitive(handler.body, nesting + 1)
    if node.orelse:
        total += 1 + nesting
        total += _statements_cognitive(node.orelse, nesting + 1)
    total += _statements_cognitive(node.finalbody, nesting)
    return total


def cognitive_of_node(node: ast.AST, nesting: int) -> int:
    """The cognitive complexity of `node` and everything under it, which sits `nesting` deep."""
    if isinstance(node, (ast.Break, ast.Continue)):
        return 1
    if isinstance(node, ast.BoolOp):
        return (len(node.values) - 1) + sum(
            cognitive_of_node(value, nesting) for value in node.values
        )
    if isinstance(node, ast.If):
        return _if_cognitive(node, nesting)
    if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
        return _loop_cognitive(node, nesting)
    if isinstance(node, ast.Try):
        return _try_cognitive(node, nesting)
    if isinstance(node, COGNITIVE_FLOW):
        return (
            1
            + nesting
            + sum(cognitive_of_node(child, nesting + 1) for child in ast.iter_child_nodes(node))
        )
    return sum(cognitive_of_node(child, nesting) for child in ast.iter_child_nodes(node))


def cognitive_of(node: ast.AST) -> int:
    """One function's cognitive complexity, with what is nested in it counted in, as scb-check
    counts it. No floor of 1: a function with no branch of its own is 0."""
    return cognitive_of_node(node, 0)


# Nesting depth: how many blocks a statement sits inside, at the deepest. A block is a body that
# runs only on some paths: `if`/`elif`/`else`, a loop's body and its `else`, an `except`, a
# `try`'s `else`, a `match` arm. `elif` and `else` sit at the level of the `if` they continue,
# as BAML's `else if` / `else` do. The `try` body and `finally` run on every path and `with` only
# scopes a resource, so none of them adds a level. Expressions hold no statements, so a
# comprehension, a conditional expression or a lambda adds none either. A nested function or
# class is measured on its own and does not deepen the function around it.
NESTED_SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)


def _deepest(statements: list[ast.stmt], depth: int) -> int:
    return max((_nesting_of_statement(s, depth) for s in statements), default=depth)


def _if_nesting(node: ast.If, depth: int) -> int:
    """Every body of an `if`/`elif`/`else` chain sits one deeper than the `if`: see `elif_of`."""
    deepest = _deepest(node.body, depth + 1)
    branch = node.orelse
    while branch:
        head = elif_of(node, branch)
        deepest = max(deepest, _deepest(head.body if head else branch, depth + 1))
        branch = head.orelse if head else []
    return deepest


def _nesting_of_statement(node: ast.stmt, depth: int) -> int:
    """The deepest block under `node`, which itself sits `depth` blocks deep."""
    if isinstance(node, NESTED_SCOPES):
        return depth
    if isinstance(node, ast.If):
        return _if_nesting(node, depth)
    if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
        return max(_deepest(node.body, depth + 1), _deepest(node.orelse, depth + 1))
    if isinstance(node, (ast.Try, ast.TryStar)):
        return max(
            _deepest(node.body, depth),
            *(_deepest(handler.body, depth + 1) for handler in node.handlers),
            _deepest(node.orelse, depth + 1),
            _deepest(node.finalbody, depth),
        )
    if isinstance(node, ast.Match):
        return max((_deepest(case.body, depth + 1) for case in node.cases), default=depth)
    if isinstance(node, (ast.With, ast.AsyncWith)):
        return _deepest(node.body, depth)
    return depth


def nesting_of(function: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    """One function's nesting depth: 0 for straight-line code, 1 for a body with an `if` in it."""
    return _deepest(function.body, 0)


# NPath (Nejmeh 1988): how many acyclic paths run through a function, counted the way PMD's
# NpathBaseVisitor and BAML's npath.rs count them. Statements in sequence multiply, the branches of
# one statement add, and a condition adds one per `and`/`or` in it. A lambda, a comprehension and a
# nested function or class are one path each and are not walked into. docs/structure.md maps each
# Python construct to the case it ports.
ONE_PATH = (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp, *NESTED_SCOPES)


def boolean_operators(node: ast.AST) -> int:
    """The `and`/`or` operators in `node`, outside the ones a lambda or comprehension holds:
    `a and b or c` is 2."""
    if isinstance(node, ONE_PATH):
        return 0
    own = len(node.values) - 1 if isinstance(node, ast.BoolOp) else 0
    return own + sum(boolean_operators(child) for child in ast.iter_child_nodes(node))


def _npath_of_block(statements: list[ast.stmt]) -> int:
    """Statements in sequence multiply. An absent block, such as a missing `else`, is one path."""
    return math.prod(npath_of_node(statement) for statement in statements)


def _npath_of_try(node: ast.Try | ast.TryStar) -> int:
    """PMD's try: the protected block, plus each handler, plus `finally` when there is one. A
    `try`'s `else` runs after the protected block on the same path, so the two multiply."""
    return (
        _npath_of_block(node.body) * _npath_of_block(node.orelse)
        + sum(_npath_of_block(handler.body) for handler in node.handlers)
        + (_npath_of_block(node.finalbody) if node.finalbody else 0)
    )


def _npath_of_match(node: ast.Match) -> int:
    """PMD's switch: each arm's paths added, plus the operators in what is matched. A guard is a
    condition, so its operators add too."""
    arms = sum(
        _npath_of_block(case.body) + (boolean_operators(case.guard) if case.guard else 0)
        for case in node.cases
    )
    return arms + boolean_operators(node.subject)


def npath_of_node(node: ast.AST) -> int:
    """The paths through `node`. A condition's own paths are not walked, only its operators
    counted, as PMD and BAML do."""
    if isinstance(node, ONE_PATH):
        return 1
    if isinstance(node, (ast.If, ast.While)):
        # an `elif` is an `if` alone in `orelse`, so the chain adds up as Java's `else if` does
        branches = _npath_of_block(node.body) + _npath_of_block(node.orelse)
        return branches + boolean_operators(node.test)
    if isinstance(node, (ast.For, ast.AsyncFor)):
        return _npath_of_block(node.body) + _npath_of_block(node.orelse)
    if isinstance(node, (ast.Try, ast.TryStar)):
        return _npath_of_try(node)
    if isinstance(node, ast.Match):
        return _npath_of_match(node)
    if isinstance(node, ast.Return):
        if node.value is None:
            return 1
        return npath_of_node(node.value) + boolean_operators(node.value)
    if isinstance(node, ast.IfExp):
        branches = npath_of_node(node.body) + npath_of_node(node.orelse)
        return branches + boolean_operators(node.test)
    return math.prod(npath_of_node(child) for child in ast.iter_child_nodes(node))


def npath_of(function: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    """One function's NPath: 1 for straight-line code, 2 for one `if`, 256 for eight in a row.
    Unbounded, as in PMD: a long run of sequential branches is a very large number."""
    return _npath_of_block(function.body)


# Exits: the ways out of a function. Each explicit `return` and `raise` is one, plus one more
# when control can also run off the end of the body. BAML counts that last one always; here it
# is counted only when the end is reachable, so a function whose body is a single `return` has
# one exit, not two. Reachability is read from the statements alone: a call that never returns
# (`sys.exit()`, a `NoReturn` function), `assert False` and a context manager that swallows the
# exception a `raise` in its body throws are not modeled, so each of those still counts the end.
def _explicit_exits(node: ast.AST) -> int:
    if isinstance(node, (ast.Lambda, *NESTED_SCOPES)):
        return 0
    own = 1 if isinstance(node, (ast.Return, ast.Raise)) else 0
    return own + sum(_explicit_exits(child) for child in ast.iter_child_nodes(node))


def _never_completes(statements: list[ast.stmt]) -> bool:
    """Whether control can never run off the end of `statements`: one of them always leaves."""
    return any(_always_leaves(statement) for statement in statements)


def _breaks_out(statements: list[ast.stmt]) -> bool:
    """Whether a `break` in `statements` leaves the loop they are the body of: one that is not
    inside a loop of its own, or inside a nested function."""
    for statement in statements:
        for node in _walk_this_loop(statement):
            if isinstance(node, ast.Break):
                return True
    return False


def _walk_this_loop(node: ast.AST) -> Iterator[ast.AST]:
    yield node
    if isinstance(node, (ast.For, ast.AsyncFor, ast.While, ast.Lambda, *NESTED_SCOPES)):
        return
    for child in ast.iter_child_nodes(node):
        yield from _walk_this_loop(child)


def _try_always_leaves(node: ast.Try | ast.TryStar) -> bool:
    """A `try` always leaves when its `finally` does, or when neither the protected path (body,
    then `else`) nor any handler can complete."""
    if _never_completes(node.finalbody):
        return True
    protected = _never_completes(node.body) or _never_completes(node.orelse)
    return protected and all(_never_completes(handler.body) for handler in node.handlers)


def _match_always_leaves(node: ast.Match) -> bool:
    """Only with an arm that matches anything (`case _:` or a bare capture, unguarded) and no
    arm that completes; without one, a subject no arm matches runs on past the `match`."""
    catches_all = any(
        case.guard is None
        and isinstance(case.pattern, ast.MatchAs)
        and case.pattern.pattern is None
        for case in node.cases
    )
    return catches_all and all(_never_completes(case.body) for case in node.cases)


def _loop_always_leaves(node: ast.For | ast.AsyncFor | ast.While) -> bool:
    """Without a `break`, a loop ends only by its condition, and then its `else` runs; an endless
    `while True:` does not end that way at all."""
    if _breaks_out(node.body):
        return False
    endless = (
        isinstance(node, ast.While)
        and isinstance(node.test, ast.Constant)
        and bool(node.test.value)
    )
    return endless or _never_completes(node.orelse)


def _always_leaves(node: ast.stmt) -> bool:
    """Whether `node` never lets control reach the statement after it."""
    if isinstance(node, (ast.Return, ast.Raise, ast.Break, ast.Continue)):
        return True
    if isinstance(node, ast.If):
        return _never_completes(node.body) and _never_completes(node.orelse)
    if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
        return _loop_always_leaves(node)
    if isinstance(node, (ast.Try, ast.TryStar)):
        return _try_always_leaves(node)
    if isinstance(node, ast.Match):
        return _match_always_leaves(node)
    if isinstance(node, (ast.With, ast.AsyncWith)):
        return _never_completes(node.body)
    return False


def exits_of(function: ast.FunctionDef | ast.AsyncFunctionDef) -> int:
    """The explicit `return`s and `raise`s, outside nested functions and lambdas, plus one when
    the end of the body is reachable."""
    explicit = sum(_explicit_exits(statement) for statement in function.body)
    return explicit + (0 if _never_completes(function.body) else 1)


@dataclass(frozen=True)
class Measures:
    """What the walk measures for one function."""

    line: int
    end_line: int
    complexity: int
    cognitive: int
    nesting: int
    npath: int
    exits: int


def measures_of(function: ast.FunctionDef | ast.AsyncFunctionDef) -> Measures:
    return Measures(
        line=function.lineno,
        end_line=function.end_lineno or function.lineno,
        complexity=complexity_of(function),
        cognitive=cognitive_of(function),
        nesting=nesting_of(function),
        npath=npath_of(function),
        exits=exits_of(function),
    )


def complexities(source: str) -> dict[str, Measures]:
    """Function (Class.method, outer.inner) -> its measures, for every function in the source, a
    nested one included. Unparseable source has none.

    mccabe graphs a module, and folds a nested function's decisions into the function that
    encloses it the way it treats a closure, so a nested function is never a key of its own and
    the enclosing one is reported carrying both. Each function is graphed on its own here
    instead, which reports the set ruff's C901 reports: the enclosing function still counts what
    is nested in it, and the nested one is named as well. That matters for the message rather
    than for the detection, since folding is additive and a nested function over the limit
    always puts its enclosing function over the limit too.

    The cognitive number is scb-check's, so the gate and the score agree on it. Nesting is the
    one measure a nested function does not count into the function around it: see
    `NESTED_SCOPES`.
    """
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        return {}
    found: dict[str, Measures] = {}

    def walk(node: ast.AST, prefix: str) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                name = f"{prefix}{child.name}"
                found[name] = measures_of(child)
                walk(child, f"{name}.")
            elif isinstance(child, ast.ClassDef):
                walk(child, f"{prefix}{child.name}.")
            else:
                walk(child, prefix)

    walk(tree, "")
    return found


def shown(value: int) -> str:
    """A measure as a message prints it: exact under a million, else two significant digits and
    the power of ten, as `1.2e43`. NPath runs that far, past what a float holds, so the digits
    are cut from the integer rather than formatted from a float. Compared exactly either way."""
    digits = str(value)
    if len(digits) <= 6:
        return digits
    return f"{digits[0]}.{digits[1]}e{len(digits) - 1}"


def measure_regressions(
    where: str,
    measure: str,
    was: int | None,
    now: int,
    limit: int,
    *,
    already_over_grew: bool = True,
) -> list[Regression]:
    """One function and one measure: over the limit now, and not over it, or not as far over it,
    before. A measure under the limit on both sides is not reported at all.

    `already_over_grew=False` drops the last case — a function that was over the limit before the
    branch and is further over it now. That is the case the cognitive measure is gated without:
    a codebase can hold many more functions over the cognitive limit than over the cyclomatic
    one, and holding all of them still is a far bigger ask than the signal is worth.
    """
    if now <= limit:
        return []
    if was is None:
        return [Regression(where, f"{measure} {shown(now)}, new (max {shown(limit)})")]
    if was <= limit:
        return [
            Regression(
                where, f"{measure} {shown(was)} → {shown(now)}, over the max of {shown(limit)}"
            )
        ]
    if already_over_grew and now > was:
        return [
            Regression(
                where,
                f"{measure} {shown(was)} → {shown(now)}, already over {shown(limit)} and grew",
            )
        ]
    return []


# The measures that only gate when a project declares a maximum for them, under this key in
# [tool.structure-check].
OPTIONAL_MAXIMA = {"nesting": "max-nesting", "npath": "max-npath"}
# Of those, the ones that print an advisory line for a function the branch made worse even when
# no maximum is declared. Not NPath: every branch added in sequence doubles it, so on JewelryX's
# backend it would have printed on 11 of the last 22 merges, mostly "npath 2 → 4". Nesting printed
# on 3 of them.
ADVISORY_UNDECLARED = frozenset({"nesting"})


def advisory_or_gated(
    where: str, measure: str, was: int | None, now: int, limit: int | None
) -> list[Regression]:
    """An optional measure of one function. With a declared maximum it is gated the way the
    cognitive measure is: a new function over it or one that crossed it fails, and whatever else
    got worse, under it or already over it, is printed as advisory. With none declared, it is
    advisory for the measures in ADVISORY_UNDECLARED and silent for the rest. A new function with
    no maximum to cross is never reported."""
    if limit is None and measure not in ADVISORY_UNDECLARED:
        return []
    gated = (
        measure_regressions(where, measure, was, now, limit, already_over_grew=False)
        if limit is not None
        else []
    )
    if gated:
        return gated
    if was is None or now <= was:
        return []
    return [Regression(where, f"{measure} {shown(was)} → {shown(now)}, advisory", advisory=True)]


@dataclass(frozen=True)
class FunctionChange:
    """One function in a file the branch changed: its measures at base (None when it is new)
    and now."""

    path: str
    name: str
    was: Measures | None
    now: Measures


def function_changes(merge_base: str, files: list[tuple[str | None, str]]) -> list[FunctionChange]:
    """Every function in the changed files, measured at the merge-base and in the working tree.
    A function is matched with its base self by name (`Class.method`), so a renamed one is new."""
    found = []
    for old_path, path in files:
        before = complexities(git("show", f"{merge_base}:./{old_path}")) if old_path else {}
        after = complexities(pathlib.Path(path).read_text(encoding="utf-8"))
        found += [FunctionChange(path, name, before.get(name), now) for name, now in after.items()]
    return found


def complexity_regressions(
    merge_base: str,
    files: list[tuple[str | None, str]],
    limit: int,
    optional_limits: dict[str, int | None],
) -> list[Regression]:
    """Both complexities, because they catch different functions: cognitive charges for nesting
    rather than counting branches, so one can cross its limit while the other stays under.

    The two are gated differently on purpose. Cyclomatic keeps the "already over and grew" case;
    cognitive does not. On JewelryX's backend 80 functions are over 10 on both, 1 is over 10
    cyclomatic only, and 127 are over 10 cognitive only, so gating that case for cognitive would
    fail 18 of the last 23 merges that touched Python against 3 for cyclomatic alone. Without it
    it is 4 of 23, and 3 to 5 at every threshold from 10 to 20, so what it catches is the branch
    that introduces a deeply nested function rather than the number chosen.
    """
    found = []
    for change in function_changes(merge_base, files):
        was, now = change.was, change.now
        where = f"{change.path}:{now.line} {change.name}:"
        found += measure_regressions(
            where, "complexity", was.complexity if was else None, now.complexity, limit
        )
        found += measure_regressions(
            where,
            "cognitive complexity",
            was.cognitive if was else None,
            now.cognitive,
            limit,
            already_over_grew=False,
        )
        for measure, limit_of_measure in optional_limits.items():
            found += advisory_or_gated(
                where,
                measure,
                getattr(was, measure) if was else None,
                getattr(now, measure),
                limit_of_measure,
            )
    return found


def find_jscpd() -> list[str]:
    """jscpd from the STRUCTURE_CHECK_JSCPD environment variable (a JSON list: the command that
    runs it, for a runner that brings its own copy), else from the nearest node_modules/.bin up to
    the repository root, else from PATH."""
    if named := os.environ.get("STRUCTURE_CHECK_JSCPD"):
        return json.loads(named)
    root = pathlib.Path(git("rev-parse", "--show-toplevel").strip()).resolve()
    here = pathlib.Path.cwd().resolve()
    for folder in [here, *here.parents]:
        for name in ("jscpd.cmd", "jscpd") if sys.platform == "win32" else ("jscpd",):
            if (folder / "node_modules" / ".bin" / name).is_file():
                return [str(folder / "node_modules" / ".bin" / name)]
        if folder == root:
            break
    if found := shutil.which("jscpd"):
        return [found]
    raise StructureError("jscpd not found: add it as a dev dependency (pnpm add -D jscpd)")


def relative(path: str) -> str:
    """A path jscpd reported (absolute, see --absolute) as git names it: relative, with slashes.
    On Windows jscpd writes it with the long-path prefix."""
    absolute = pathlib.Path(path.removeprefix(WINDOWS_LONG_PATH)).resolve()
    return absolute.relative_to(pathlib.Path.cwd().resolve()).as_posix()


def checkout_base(merge_base: str, paths: list[str], into: pathlib.Path) -> None:
    """The paths as they were at base, under `into`; one that did not exist is an empty folder."""
    for path in paths:
        (into / path).mkdir(parents=True, exist_ok=True)
    present = [p for p in paths if git("ls-tree", merge_base, "--", p).strip()]
    if not present:
        return
    archive = subprocess.run(
        ["git", "archive", "--format=tar", merge_base, "--", *present], capture_output=True
    )
    if archive.returncode != 0:
        raise StructureError(f"git archive: {archive.stderr.decode(errors='replace').strip()}")
    with tarfile.open(fileobj=io.BytesIO(archive.stdout)) as tar:
        tar.extractall(into, filter="data")


def jscpd(paths: list[str], cwd: pathlib.Path | None, *options: str) -> None:
    command = [*find_jscpd(), *paths, "--format", "python", "--silent", *options]
    done = subprocess.run(command, cwd=cwd, capture_output=True, text=True, encoding="utf-8")
    if done.returncode != 0:
        raise StructureError(f"jscpd failed: {(done.stderr or done.stdout).strip()}")


def duplication_regressions(merge_base: str, paths: list[str]) -> list[Regression]:
    with tempfile.TemporaryDirectory() as tmp:
        base, baseline = pathlib.Path(tmp, "base"), str(pathlib.Path(tmp, "baseline.json"))
        checkout_base(merge_base, paths, base)
        jscpd(paths, base, "--baseline", baseline, "--update-baseline", "--reporters", "silent")
        jscpd(
            paths,
            None,
            "--baseline",
            baseline,
            "--absolute",
            "--reporters",
            "json",
            "--output",
            tmp,
        )
        report = pathlib.Path(tmp, "jscpd-report.json")
        clones = json.loads(report.read_text(encoding="utf-8"))["duplicates"]
    added = added_lines(merge_base, paths)

    def mostly_added(copy: dict) -> bool:
        new = added.get(relative(copy["name"]), set())
        span = range(copy["start"], copy["end"] + 1)
        return 2 * sum(line in new for line in span) > len(span)

    found = []
    for clone in clones:
        first, second = clone["firstFile"], clone["secondFile"]
        if not clone.get("isNew") or not (mostly_added(first) or mostly_added(second)):
            continue
        if not mostly_added(first):  # name the branch's copy first: that is the one to fix
            first, second = second, first
        where = f"{relative(first['name'])}:{first['start']}-{first['end']}"
        other = f"{relative(second['name'])}:{second['start']}-{second['end']}"
        found.append(Regression(where, f"duplicates {other} ({clone['lines']} lines), new"))
    return found


def module_of(rel: str) -> str:
    """`app/services/order.py` -> `app.services.order`; a package's `__init__.py` -> the package."""
    parts = rel[: -len(".py")].split("/")
    if parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def imports_of(source: str) -> list[tuple[int, int, str, list[str]]]:
    """(line, level, module, names) for the imports that run when this source is imported.

    An import inside a function runs when that function is called, not when the module loads,
    so it does not close a cycle at import time — it is the usual way to break one. The same
    goes for the body of `if TYPE_CHECKING:`; its `else` does run, so imports there are edges.
    """
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        return []
    found: list[tuple[int, int, str, list[str]]] = []

    def type_only(test: ast.expr) -> bool:
        return (isinstance(test, ast.Name) and test.id == "TYPE_CHECKING") or (
            isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING"
        )

    def handle(child: ast.AST) -> None:
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            return
        if isinstance(child, ast.If) and type_only(child.test):
            # The body is type-only and never runs, but `else` is the runtime half: an import
            # there is an edge. Walk the else branch, one statement at a time, so an `import`
            # nested in its own `if` is still reached while a function body is still skipped.
            for statement in child.orelse:
                handle(statement)
        elif isinstance(child, ast.Import):
            found.extend((child.lineno, 0, alias.name, []) for alias in child.names)
        elif isinstance(child, ast.ImportFrom):
            found.append(
                (
                    child.lineno,
                    child.level or 0,
                    child.module or "",
                    [a.name for a in child.names],
                )
            )
        else:
            visit(child)

    def visit(node: ast.AST) -> None:
        for child in ast.iter_child_nodes(node):
            handle(child)

    visit(tree)
    return found


def python_files(root: pathlib.Path, paths: list[str]) -> dict[str, str]:
    """module -> its path relative to `root`, for every .py under the paths that is the
    project's own code. A virtualenv or a cache inside one of them is not part of the graph,
    and its thousands of files would be parsed for nothing."""
    found: dict[str, str] = {}
    for path in paths:
        for file in sorted((root / path).rglob("*.py")):
            rel = file.relative_to(root).as_posix()
            folders = rel.split("/")[:-1]
            if any(folder.startswith(".") or folder in SKIP_FOLDERS for folder in folders):
                continue
            found[module_of(rel)] = rel
    return found


def module_graph(files: dict[str, str], root: pathlib.Path) -> dict[str, dict[str, int]]:
    """module -> the modules it imports when it is imported, and the line it imports each on."""
    known = set(files)
    edges: dict[str, dict[str, int]] = {}
    for module, rel in files.items():
        package = module if rel.endswith("/__init__.py") else module.rpartition(".")[0]
        out: dict[str, int] = {}
        for line, level, name, names in imports_of((root / rel).read_text(encoding="utf-8")):
            if level:
                parts = package.split(".") if package else []
                if level > 1:
                    parts = parts[: len(parts) - (level - 1)]
                target = ".".join([*parts, *([name] if name else [])])
            else:
                target = name
            if not target:
                continue
            # `from a.b import c, d` depends on a.b, and on a.b.c / a.b.d where those are modules.
            for candidate in {target, *(f"{target}.{n}" for n in names)}:
                if candidate in known and candidate != module:
                    out.setdefault(candidate, line)
        edges[module] = out
    return edges


def cycles_of(edges: dict[str, dict[str, int]]) -> list[frozenset[str]]:
    """Tarjan's strongly connected components that are cycles: more than one module, or a
    module importing itself. The recursion depth is the graph's depth, not its size."""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    stack: list[str] = []
    on_stack: set[str] = set()
    found: list[frozenset[str]] = []

    def strong(node: str) -> None:
        index[node] = low[node] = len(index)
        stack.append(node)
        on_stack.add(node)
        for other in edges.get(node, ()):
            if other not in index:
                strong(other)
                low[node] = min(low[node], low[other])
            elif other in on_stack:
                low[node] = min(low[node], index[other])
        if low[node] != index[node]:
            return
        group: set[str] = set()
        while (popped := stack.pop()) != node:
            on_stack.discard(popped)
            group.add(popped)
        on_stack.discard(node)
        group.add(node)
        if len(group) > 1 or node in edges.get(node, ()):
            found.append(frozenset(group))

    for node in edges:
        if node not in index:
            strong(node)
    return found


def cycle_regressions(merge_base: str, paths: list[str]) -> list[Regression]:
    """A cycle fails when no cycle at base contains all of its members, so a cycle the branch
    grew counts but one it inherited, or left alone, does not. Like a clone, the regression is
    reported at the branch's own import — the one that closes the loop."""
    root = pathlib.Path.cwd()
    files = python_files(root, paths)
    edges = module_graph(files, root)
    now = cycles_of(edges)
    if not now:
        return []
    with tempfile.TemporaryDirectory() as tmp:
        base = pathlib.Path(tmp)
        checkout_base(merge_base, paths, base)
        before_edges = module_graph(python_files(base, paths), base)
        before = cycles_of(before_edges)
    found = []
    for group in now:
        if any(group <= known for known in before):
            continue
        # The imports inside the loop that the branch added: the one to move into a function.
        fresh = sorted(
            (src, dst, edges[src][dst])
            for src in group
            for dst in edges[src]
            if dst in group and dst not in before_edges.get(src, ())
        )
        closes = ", ".join(f"{src} -> {dst}" for src, dst, _ in fresh[:3])
        if len(fresh) > 3:
            closes += f" and {len(fresh) - 3} more"
        # There is always a new import: without one the cycle was already at base.
        source = fresh[0][0] if fresh else sorted(group)[0]
        at = f":{fresh[0][2]}" if fresh else ""
        found.append(
            Regression(
                f"{files[source]}{at} import cycle",
                f"{closes or ' -> '.join(sorted(group))} ({len(group)} modules), new",
            )
        )
    return found


@dataclass(frozen=True)
class MeasuredFunction:
    """A function, its measures, and how much of the score's mass it carries."""

    path: str
    line: int
    name: str
    complexity: int
    sloc: int
    nesting: int
    npath: int
    exits: int

    @property
    def mass(self) -> float:
        return self.complexity * math.sqrt(self.sloc)


# scb-check counts a line as SLOC when it carries a token that is not one of these, so a line
# inside a multi-line string is not code even when the string is not a docstring.
IGNORED_SLOC_TOKENS = frozenset(
    {
        tokenize.COMMENT,
        tokenize.DEDENT,
        tokenize.ENDMARKER,
        tokenize.INDENT,
        tokenize.NEWLINE,
        tokenize.NL,
    }
)


def _string_statement_lines(source: str) -> set[int]:
    """The lines a standalone string statement owns, which scb-check drops from SLOC — so a
    docstring is not code. `b` and `f` strings are values rather than prose and stay in, so a
    long f-string still counts."""
    owned: set[int] = set()
    lines = source.splitlines()
    for node in ast.walk(ast.parse(source)):
        if not isinstance(node, ast.Expr) or not isinstance(node.value, ast.Constant):
            continue
        if not isinstance(node.value.value, str) or node.end_lineno is None:
            continue
        # Only whitespace before the literal on its first line and after it on its last makes
        # it a statement of its own rather than part of an expression. The offsets are UTF-8
        # byte offsets, so the lines are compared as bytes.
        first = lines[node.lineno - 1].encode("utf-8")
        last = lines[node.end_lineno - 1].encode("utf-8")
        if first[: node.col_offset].strip() or last[node.end_col_offset or 0 :].strip():
            continue
        owned.update(range(node.lineno, node.end_lineno + 1))
    return owned


def sloc_lines(source: str) -> frozenset[int]:
    """The lines scb-check counts as SLOC. Not simply "non-blank and not a comment": a line
    inside a multi-line string carries no token, and a docstring's lines are dropped even though
    they do. The difference matters — it was 9 of the 19 functions --score lists on
    tools/python — and this is the only way the masses there agree with the line above them.

    Which lines a multi-line f-string occupies is the tokenizer's answer and moves between
    Python versions. scb-check tokenizes with the same one, so the two agree on any of them."""
    tokens = tokenize.generate_tokens(io.StringIO(source).readline)
    carried = {token.start[0] for token in tokens if token.type not in IGNORED_SLOC_TOKENS}
    return frozenset(carried - _string_statement_lines(source))


def function_sloc(code_lines: frozenset[int], start: int, end: int) -> int:
    """How many of a file's code lines fall inside a function's span."""
    return sum(1 for line in code_lines if start <= line <= end)


def measured_functions(paths: list[str]) -> list[MeasuredFunction]:
    """Every function under the paths, named the way the --base check names it, with its
    measures and SLOC. A file that does not parse or tokenize has none."""
    root = pathlib.Path.cwd()
    found: list[MeasuredFunction] = []
    for rel in python_files(root, paths).values():
        source = (root / rel).read_text(encoding="utf-8")
        try:
            code = sloc_lines(source)
        except (SyntaxError, ValueError, tokenize.TokenError):
            continue
        for name, measures in complexities(source).items():
            found.append(
                MeasuredFunction(
                    rel,
                    measures.line,
                    name,
                    measures.complexity,
                    function_sloc(code, measures.line, measures.end_line),
                    measures.nesting,
                    measures.npath,
                    measures.exits,
                )
            )
    return found


def most_paths(functions: list[MeasuredFunction]) -> list[MeasuredFunction]:
    """The functions with more than one path, most first, at any complexity: eight `if`s in a row
    are complexity 9 and 256 paths."""
    branching = [function for function in functions if function.npath > 1]
    branching.sort(key=lambda function: (-function.npath, function.path, function.line))
    return branching


def deepest_functions(functions: list[MeasuredFunction]) -> list[MeasuredFunction]:
    """The functions with any nesting, deepest first. Unlike the heavy list this does not stop at
    the complexity limit: a function can sit five blocks deep and stay under both complexity
    limits, and this is where it shows."""
    deep = [function for function in functions if function.nesting > 0]
    deep.sort(key=lambda function: (-function.nesting, function.path, function.line))
    return deep


def heavy_functions(paths: list[str], limit: int) -> list[MeasuredFunction]:
    """The functions over `limit`, heaviest first, by `complexity * sqrt(sloc)` — the weighting
    scb-check's erosion uses to decide which functions carry the codebase's mass.

    Measured with mccabe, the same measure the --base check gates on, so the two agree, and
    naming every function the way that check does. The numbers are not scb-check's own: it
    counts boolean operators and `assert` statements as branches and mccabe counts neither, so
    its own list of what exceeds the threshold is the longer one. What is listed here is the
    set the gate compares against.
    """
    return heavy_among(measured_functions(paths), limit)


def heavy_among(functions: list[MeasuredFunction], limit: int) -> list[MeasuredFunction]:
    heavy = [function for function in functions if function.complexity > limit]
    heavy.sort(key=lambda function: (-function.mass, function.path, function.line))
    return heavy


def scb_check_report(path: str) -> dict:
    """scb-check's JSON report for `path`.

    It exits 1 when it found anything, so the exit status is not read: the report is on stdout
    either way. `--report` and not the default human render: that one draws boxes a non-UTF-8
    console encoding cannot print, and it crashes there.

    PYTHONUTF8: scb-check decodes ast-grep's JSON with the locale encoding, because it runs that
    subprocess with `text=True` and no `encoding`. On a Windows machine whose ANSI codepage
    cannot decode the source (cp1255 and Hebrew, say) the reader thread raises, `stdout` comes
    back None, and scb-check dies on it. UTF-8 mode makes that decode correct.
    """
    uvx = shutil.which("uvx")
    if uvx is None:
        raise StructureError("uvx not found: install uv (https://docs.astral.sh/uv/)")
    done = subprocess.run(
        [uvx, SCB_CHECK, "check", path, "--report"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env={**os.environ, "PYTHONUTF8": "1"},
    )
    try:
        return json.loads(done.stdout)
    except ValueError:
        said = (done.stderr or done.stdout or "").strip().splitlines()
        raise StructureError(
            f"scb-check gave no report: {said[-1].strip() if said else 'no output'}"
        ) from None


def score_lines(path: str, report: dict) -> list[str]:
    """The report as a brief: what the two SlopCodeBench composites measure, and what they are
    made of, in ASCII, so an old console encoding can print it."""

    def of_total(value: float, total: float) -> str:
        return f"{round(value)} of {round(total)}" if total else "0 of 0"

    functions = report.get("total_functions", 0)
    flagged = report.get("verbosity_flagged_loc", 0)
    parts = (
        f"clone {report.get('clone_loc', 0)}, "
        f"ast-grep {report.get('ast_grep_flagged_loc', 0)}, "
        f"structural {report.get('structural_rule_loc', 0)}"
    )
    erosion = of_total(report.get("high_cc_mass", 0), report.get("total_mass", 0))
    cognitive = of_total(report.get("high_cog_mass", 0), report.get("total_cog_mass", 0))
    return [
        f"{path}: verbosity {report.get('verbosity', 0):.4f}, "
        f"erosion {report.get('erosion', 0):.4f}, "
        f"cognitive erosion {report.get('cog_erosion', 0):.4f}",
        f"  verbosity: {flagged} of {report.get('total_loc', 0)} SLOC flagged ({parts})",
        f"  erosion:   {erosion} mass in {report.get('high_cc_functions', 0)} of "
        f"{functions} functions over complexity 10 (mass = cc x sqrt(sloc))",
        f"  cognitive: {cognitive} mass in "
        f"{report.get('high_cog_functions', 0)} of {functions} functions",
    ]


def score(paths: list[str]) -> int:
    """Print scb-check's composites for each path, and the functions carrying the erosion mass.
    Never a gate: a repo-wide score is not something a single change should fail on, and the
    numbers move for reasons a diff cannot see. Reported so two runs can be compared."""
    print(f"structure-check: scb-check {SCB_CHECK} (report only, never fails a push)")
    limit = max_complexity()
    for path in paths:
        for line in score_lines(path, scb_check_report(path)):
            print(line)
        # The dampener only ever looks at the files a branch changed, so it can never name a
        # function that was already heavy. This is the only place that can.
        functions = measured_functions([path])
        print_ranked(
            f"heaviest over complexity {limit} by mass, mccabe (nested functions named as their "
            "own):",
            heavy_among(functions, limit),
            lambda f: (
                f"complexity {f.complexity}, nesting {f.nesting}, npath {shown(f.npath)}, "
                f"exits {f.exits}, {f.sloc} sloc"
            ),
            f"more over {limit}",
        )
        print_ranked(
            "deepest nesting, any complexity:",
            deepest_functions(functions),
            lambda f: f"nesting {f.nesting}, complexity {f.complexity}",
            "more with nesting",
        )
        print_ranked(
            "most paths (NPath), any complexity:",
            most_paths(functions),
            lambda f: f"npath {shown(f.npath)}, complexity {f.complexity}",
            "more with a branch",
        )
    return 0


def print_ranked(
    title: str,
    functions: list[MeasuredFunction],
    describe: Callable[[MeasuredFunction], str],
    rest: str,
) -> None:
    """The first HEAVY_SHOWN functions of a ranked list under `title`, then how many more."""
    if functions:
        print(f"    {title}")
    for function in functions[:HEAVY_SHOWN]:
        print(f"    {function.path}:{function.line} {function.name}  {describe(function)}")
    if len(functions) > HEAVY_SHOWN:
        print(f"    ... and {len(functions) - HEAVY_SHOWN} {rest}")


def settings() -> dict:
    """[tool.structure-check] of ./pyproject.toml, empty without one."""
    pyproject = pathlib.Path("pyproject.toml")
    if not pyproject.exists():
        return {}
    table = tomllib.loads(pyproject.read_text(encoding="utf-8")).get("tool", {})
    return table.get("structure-check", {})


def max_complexity() -> int:
    return settings().get("max-complexity", DEFAULT_MAX_COMPLEXITY)


def optional_maxima() -> dict[str, int | None]:
    """Measure -> its declared maximum, None where the project declared none. A value that is
    not a whole number cannot be gated on, so the check refuses to run rather than ignore it."""
    table = settings()
    found: dict[str, int | None] = {}
    for measure, key in OPTIONAL_MAXIMA.items():
        value = table.get(key)
        if value is not None and (type(value) is not int or value < 0):
            raise StructureError(
                f"{key} in [tool.structure-check] must be a whole number, not {value!r}"
            )
        found[measure] = value
    return found


def check(base: str, paths: list[str]) -> int:
    merge_base = git("merge-base", "HEAD", base).strip()
    files = changed_python(merge_base, paths)
    if not files:
        print(f"structure-check: no Python changes since {base}, skipped")
        return 0
    measured = complexity_regressions(merge_base, files, max_complexity(), optional_maxima())
    found = [regression for regression in measured if not regression.advisory]
    advisory = [regression for regression in measured if regression.advisory]
    found += duplication_regressions(merge_base, paths)
    found += cycle_regressions(merge_base, paths)
    for regression in [*found, *advisory]:
        print(regression)
    if found:
        print(
            f"structure-check: {len(found)} structure regression(s) since {base} "
            f"({merge_base[:9]}). Split the function, flatten the nesting, extract the shared "
            "code, or move the import into the function that needs it; what was already there "
            "does not count."
        )
        return 1
    notes = f"; {len(advisory)} advisory line(s) above, which never fail" if advisory else ""
    print(
        f"structure-check: {len(files)} changed .py file(s), "
        f"no new complexity, duplication or import cycles{notes}"
    )
    return 0


REPORT_MEASURES = (
    ("complexity", "Complexity"),
    ("cognitive", "Cognitive"),
    ("nesting", "Nesting"),
    ("npath", "NPath"),
    ("exits", "Exits"),
)
# Worst first: the measures in this order, by how much each grew, then path, line and name, so
# the same tree and base always print the same bytes. A new function grew from 0.
RANKED_BY = ("cognitive", "complexity", "nesting", "npath")


def growth(change: FunctionChange, measure: str) -> int:
    was = getattr(change.was, measure) if change.was else 0
    return getattr(change.now, measure) - was


def touched(change: FunctionChange, lines: dict[str, set[int]]) -> bool:
    """New, or holding a line the branch added, changed or deleted."""
    span = range(change.now.line, change.now.end_line + 1)
    return change.was is None or not lines.get(change.path, set()).isdisjoint(span)


def report_cell(change: FunctionChange, measure: str) -> str:
    now = shown(getattr(change.now, measure))
    if change.was is None or getattr(change.was, measure) == getattr(change.now, measure):
        return now
    return f"{shown(getattr(change.was, measure))} → {now}"


def report_row(change: FunctionChange) -> str:
    where = f"{change.path}:{change.now.line}".replace("|", "\\|")
    name = change.name + (" (new)" if change.was is None else "")
    cells = " | ".join(report_cell(change, measure) for measure, _ in REPORT_MEASURES)
    return f"| `{where}` {name} | {cells} |"


def report(base: str, paths: list[str]) -> int:
    """One markdown block for a reviewer: every function the branch changed, base to head on
    each measure, worst first. Never a gate: it exits 0 whatever the numbers say."""
    merge_base = git("merge-base", "HEAD", base).strip()
    since = f"since {base} ({merge_base[:9]})"
    lines = added_lines(merge_base, paths, with_deletions=True)
    changes = [
        change
        for change in function_changes(merge_base, changed_python(merge_base, paths))
        if touched(change, lines)
    ]
    worse = [c for c in changes if any(growth(c, measure) > 0 for measure in RANKED_BY)]
    if not worse:
        print(f"No function got more complex {since}.")
        return 0
    changes.sort(
        key=lambda c: (
            *(-growth(c, measure) for measure in RANKED_BY),
            c.path,
            c.now.line,
            c.name,
        )
    )
    print(f"{len(worse)} of {len(changes)} changed function(s) got more complex {since}.\n")
    print(f"| Function | {' | '.join(title for _, title in REPORT_MEASURES)} |")
    print(f"| --- |{' ---: |' * len(REPORT_MEASURES)}")
    for change in changes:
        print(report_row(change))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="structure_check.py", description=__doc__.split("\n")[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--base", default="origin/HEAD", help="the branch this one merges into")
    mode.add_argument(
        "--score",
        action="store_true",
        help="report scb-check's verbosity and erosion for the paths, and exit 0",
    )
    parser.add_argument(
        "--report",
        action="store_true",
        help="with --base: print the changed functions' measures as markdown, and exit 0",
    )
    parser.add_argument("paths", nargs="*", default=["."], help="folders to check")
    args = parser.parse_args(argv)
    if args.report and args.score:
        parser.error("--report compares with --base; it cannot be combined with --score")
    try:
        if args.score:
            return score(args.paths)
        if args.report:
            return report(args.base, args.paths)
        return check(args.base, args.paths)
    except StructureError as error:
        print(f"structure-check: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    # The report holds `→` and `—`. Piped (a hook, a file) on Windows, Python encodes stdout in the
    # console's code page, which may not have them, and the print raised instead of reporting.
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8")
    sys.exit(main())
