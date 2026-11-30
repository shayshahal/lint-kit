# structure

A dampener, not a threshold. Before each push it compares the branch with the code at its base and
fails only on what the branch made worse: a new over-complex function, a function that got more
complex, new duplication, a new import cycle, new dead code. What the base already had never
fails a push, however bad it is.

Why it works this way: agent-written code gets a little worse with each change while the tests
stay green ([SlopCodeBench](https://arxiv.org/abs/2603.24755),
[CodeThread](https://arxiv.org/abs/2606.21804)). A fixed limit over the whole repository doesn't
help: the complexity numbers alone didn't predict later failures, and agents learn to game them.
Comparing with the base and gating only the difference is HumanLayer's "dampener"
(design-control-loop): each change has to leave the structure no worse than it found it.

`init` adds lefthook pre-push steps, fallow for JS / TS and `tools/python/structure_check.py` for
Python, and they all compare with the same base.

## The base

The branch this project's branches merge into. `init` takes it from, in order:

1. `--base <branch>` (`--base dev` means `origin/dev`);
2. the `--base` a structure step already has (a re-run keeps it);
3. the `origin/<branch>...HEAD` that lefthook's `pre-push.files` diffs against;
4. `origin/HEAD`;
5. `origin/main`.

It is written into the steps and into the `structure:brief` script, where it can be changed. Both
tools compare with the merge-base of HEAD and that branch, so new commits on the base branch are
never counted as the branch's own. Don't leave it to fallow's default: once a branch is pushed,
fallow compares it with its own upstream and finds almost nothing.

## JS / TS: fallow audit

```yaml
pre-push:
  scripts:
    "fallow.sh":
      runner: bash
      env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: worktree.useRelativePaths, GIT_CONFIG_VALUE_0: 'false' }
# .lefthook/pre-push/fallow.sh:
#   pnpm exec fallow audit --base origin/dev
```

fallow runs as a lefthook **script**, not a command. A command is skipped when the push's changed
set has no file left after its `glob` filter is applied, and lefthook drops deleted files before
that filter: a branch whose only change is a deletion would skip fallow and never see the dead
code the deletion orphaned. That is the whole no-worse promise, so the step has to run on those
pushes too. A script is not file-filtered, so it runs on every push; `fallow audit` against the
base then reports nothing when the branch changed nothing it cares about.

[fallow](https://docs.fallow.tools) checks dead code, complexity and duplication in the changed
files. A finding the branch introduced fails the push if its rule is `"error"`. A `"warn"`
finding is reported, and an inherited one is reported as inherited. When a project has no fallow
config, `init` writes a `.fallowrc.json`:
- the rule levels JewelryX gates every push with;
- cognitive complexity 25;
- CRAP off: without a coverage file, fallow estimates coverage and flags almost any untested
  function with more than six branches;
- the Python folder, Paraglide's output and `.svelte-check` ignored.

The file is the project's from then on, and `init` never rewrites it.

The `env` lines matter in a bare repository with its worktrees beside it, where
`worktree.useRelativePaths` is on. To check a branch, `audit` checks the base out in a temporary
worktree, and fallow 3.31 cannot create one with relative paths ("could not create a temporary
worktree for base ref"). In an ordinary clone they do nothing. They sit on the script entry,
which lefthook runs before the body.

`pnpm structure:brief` (`fallow review --brief --base origin/dev`) runs the same analysis and
prints it as a "where to look" brief for a reviewer: risky files, contracts used outside the
diff, suppressions the branch added. It always exits 0.

## Python: structure_check.py

```yaml
python-structure:
  glob: 'backend/*.py'
  root: 'backend/'
  run: uv run python ../tools/python/structure_check.py --base origin/dev app
```

```
app/services/order_service.py:3583 trial_grade: complexity 15, new (max 10)
app/services/order_service.py:3564-3580 duplicates app/services/order_service.py:100-116 (17 lines), new
structure-check: 2 structure regression(s) since origin/dev (b170a4fca). Split the function, flatten the nesting, extract the shared code, or move the import into the function that needs it; what was already there does not count.
```

It checks the given folders (the FastAPI app package when `init` finds one) and does nothing when
the branch changed no `.py` file in them.

- **Complexity** of each function in the `.py` files the branch changed, at base and now, with
  mccabe (the measure ruff's C901 copies). It fails on a new function over the limit, a function
  that crossed it, and a function already over it that grew. A function already over the limit
  that stayed the same or got simpler passes. The limit is `max-complexity` in
  `[tool.structure-check]` (default 10). It only applies to functions the branch changed, so
  don't add C901 with a global `max-complexity` instead: that fails on everything already there.
- **Cognitive complexity**, the same way and against the same limit, because it is a different
  measure and not a stricter one: it charges for nesting rather than counting branches, so a
  function can cross it while its complexity stays under. Five `if`s one inside the next is
  complexity 6 and cognitive 15. The number is
  [scb-check](https://github.com/gabeorlanski/scb-check)'s, not Sonar's, so the gate and `--score`
  agree on it — a boolean operator costs one each, eleven `and`s is 11 where Sonar counts the run
  as one, and `elif` and `else` each cost one plus the depth inside the `if`. The tie to the
  pinned scorer is kept by a differential test that runs in CI; see
  [docs/adr-0001-cognitive-measure.md](adr-0001-cognitive-measure.md).

  It is gated on **new functions and functions that crossed the limit only**. The "already over
  it and grew" case is left to cyclomatic, and the reason is arithmetic rather than taste: on
  JewelryX's backend 80 functions are over 10 on both measures, 1 is over 10 cyclomatic only, and
  127 are over 10 cognitive only. Holding all of those still fails 18 of the last 23 merges that
  touched Python, against 3 for cyclomatic alone. Without it, 6 fail, and the count stays between
  3 and 5 for the cognitive half at every threshold from 10 to 20 — so what it catches is the
  branch that introduces a deeply nested function, not the number picked. A function that was
  already over the cognitive limit can still be deepened; a new one cannot start over it.
- **Nesting depth**, as its own number: how many blocks a function's deepest statement sits
  inside. Cognitive complexity already charges for depth, but never says what the depth is, and
  a function can sit four blocks deep while staying under both complexity limits. It never fails
  a push unless the project declares `max-nesting`; see [Nesting depth](#nesting-depth).
- **NPath**: how many acyclic paths run through a function. Branches in sequence multiply, so
  eight `if`s in a row are complexity 9 and NPath 256; cyclomatic and cognitive complexity call
  that a bit more than one branch. It never fails a push or prints a line unless the project
  declares `max-npath`; see [NPath](#npath).
- **Exits**, the `return`s and `raise`s plus a reachable end, are reported in `--score` and never
  gated; see [Exits](#exits). Fan-in and fan-out are not measured, for the reason in
  [Not measured](#not-measured-fan-in-and-fan-out).
- **Duplication** with [jscpd](https://github.com/kucherenko/jscpd), over the folders as they are
  and as they were at base. A clone fails when it wasn't at base **and** most of one of its copies
  is code the branch added. Moving duplicated code to another file passes. So does an
  edit made to both copies of an existing clone, or an old clone that grew by a token at its edge
  (appending a function after it does that). A third copy of an existing clone fails.
- **Import cycles**, over the modules the folders hold, at base and now. A cycle fails when no
  cycle at base contains all of its members, so one the branch grew counts and one it inherited,
  or left alone, does not. It is reported at the import that closed it, the way a clone is
  reported at the branch's own copy.

  Only the imports that run when a module is imported are edges. An import inside a function runs
  when that function is called, and one in the body of `if TYPE_CHECKING:` never runs, so neither
  closes a cycle — both are how a cycle is deliberately broken, and counting them would be advice
  to undo the fix. An `else` branch of `if TYPE_CHECKING:` does run, so an import there is an
  edge. On JewelryX's 251-module backend that is the difference between 3 cycles and 0.

  This is the Python half of what fallow reports as `circular-dependencies` for JS, which
  `init`'s `.fallowrc.json` gates by default. Worth knowing: the base pass is skipped when the
  branch's own tree has no cycle, so the usual cost is about 0.4s for 251 modules.

### Nesting depth

A block is a body that runs on some paths and not others. Each one is a level, the way BAML's
`codequality` counts nesting:

| Construct | Adds a level |
| --- | --- |
| `if` body, and each `elif` and `else` body | yes, all at the same level: an `elif` chain is one level, not one per branch |
| `else:` whose body opens with an `if` | the `else` is one level and its `if` another, because that is how it is indented |
| `for` / `async for` / `while` body, and the loop's `else` | yes, both at the same level |
| `except` / `except*` body, and a `try`'s `else` | yes |
| `try` body and `finally` | no: they run on every path |
| `match` arm (`case`) | yes |
| `with` / `async with` | no: it scopes a resource and branches nowhere |
| comprehension, conditional expression, lambda | no: an expression holds no statements |
| nested `def` or `class` | no: a nested function is measured on its own, and does not deepen the function around it |

Straight-line code is 0, and one `if` is 1. Unlike cyclomatic and cognitive complexity, which
count a nested function into the one around it the way ruff's C901 does, depth does not: the
nested function is reported with its own depth, so the same blocks are not reported twice.

With no `max-nesting` declared, nesting never fails. A function the branch made deeper is
printed as an advisory line, and the push still passes:

```
app/services/order_service.py:4448 OrderService._refund_placement_payment: nesting 2 → 3, advisory
structure-check: 1 changed .py file(s), no new complexity, duplication or import cycles; 1 advisory line(s) above, which never fail
```

A new function is not reported, since it has no depth at base to grow from. Declaring
`max-nesting` gates depth the way cognitive complexity is gated: a new function over it, or one
that crossed it, fails; a function already over it that stayed the same or got shallower passes,
and one already over it that got deeper is printed as advisory. A value that is not a whole
number stops the check with exit 2 rather than being ignored.

The ceiling is the project's to pick. Over the last 23 merges that touched JewelryX's backend (22
of them changed a function in `app`, at `97af21eb5`):

| `max-nesting` | functions already over it (of 3,297) | merges it would have failed |
| ---: | ---: | ---: |
| 3 | 23 | 0 |
| 4 | 6 | 0 |
| 5 | 2 | 0 |

With no ceiling, 3 of those merges would have printed an advisory line, 4 lines in all. On
this repository's own `tools/python` (96 functions, 8 merges), 3 would have failed 2 merges and
4 would have failed 1. `python/replay_structure.py` reproduces both tables from a clone.

### NPath

The count of Nejmeh's NPath (1988) as PMD's `NpathBaseVisitor` computes it, and BAML's
`codequality` after it: statements in sequence multiply, the branches of one statement add, and a
condition adds one per `and`/`or` in it. Each Python construct ports a PMD case; where Python has
no Java counterpart, the cost below is the one chosen, and a test pins each row:

| Python | Paths | PMD case it ports |
| --- | --- | --- |
| statements in sequence | the product of each one's paths; straight-line code is 1 | statement block |
| `if c: A` / `if c: A else: B` | A + (B, or 1) + operators in `c` | `if` |
| `elif` | an `if` that is the whole `else` | `else if` |
| `while c: A`, with an `else: B` | A + (B, or 1) + operators in `c` | `while`; the `else` takes the place of the 1 |
| `for x in xs: A`, with an `else: B` | A + (B, or 1) | foreach |
| `try: A except: H1 ... else: E finally: F` | A × E + H1 + ... + F, where a missing `else` is 1 and a missing `finally` adds nothing | `try`, which sums its blocks; `else` follows `A` on the same path, so it multiplies |
| `match` | the arms added, plus the operators in the subject and in each guard | `switch` |
| `return v` | 1 with no value, else v's paths + operators in `v` | `return` |
| `a if c else b` | a + b + operators in `c` | conditional expression |
| `with` | nothing of its own | not a branch |
| `and` / `or` outside a condition, a `return` or a conditional expression | nothing (`x = a and b` is 1) | an infix expression in PMD |
| comprehension, lambda, nested `def` or `class` | 1, not walked into | a lambda, or a nested method |

Two departures, both deliberate:

- A condition's own paths are not walked, only its operators counted. That is PMD's rule and
  BAML's, so `if (x if a else y):` costs what `if z:` does.
- `return a if c else b` is 2. PMD's visitor counts the children of the returned expression
  rather than the expression itself, so a conditional returned directly is 1 there while the
  same conditional assigned is 2. BAML counts the returned expression itself, and so does this.

Python has no `??`, `?.`, `?[]`, `?()` or `let ... else`, so BAML's cases for those have nothing
to port. `assert` is a statement like any other, 1, as Java's `assert` is in PMD.

NPath is unbounded and grows fast. On JewelryX's backend the largest is about 1.1e43, in a
910-line function of complexity 50, and `product_to_catalog_item` reaches 3.6e14 at complexity 20,
because mccabe does not count its 20 conditional expressions. Messages print values of a million
or more as `1.1e43`; the comparison uses the exact count.

With no `max-npath` declared, NPath prints nothing in the hook. It is not even an advisory line,
unlike nesting: every branch added in sequence doubles it, so on JewelryX's backend it would have
printed on 11 of the last 22 merges, 30 lines in all, mostly a function going from 2 paths to 4.
It is in `--score` instead. Declaring `max-npath` gates it the way nesting is gated, and then a
function already over it that grew is an advisory line.

Over the same 23 merges (of 3,297 functions in `app`):

| `max-npath` | functions already over it | merges it would have failed |
| ---: | ---: | ---: |
| 200 | 143 | 3 |
| 1000 | 79 | 1 |
| 10000 | 44 | 1 |

At 1000 the one merge is a new 1,728-path function (`ImportService._find_same_products`).
On this repository's own `tools/python`, 1000 would have failed 1 of 8 merges: #8, which moved
the Python tools into `tools/python`.

### No tolerance band

Any worsening fails: a function at complexity 10 that gains one necessary branch fails the push.
BAML calls a change significant only past a step per measure (3 for cyclomatic and cognitive),
so #84 asked whether the gate should tolerate a declared step before a worsening counts. It does
not, and the reason is the replay below, not taste.

The last 23 merges that touched JewelryX's backend (22 changed a function in `app`, at
`97af21eb5`), replayed through the complexity gate with each step. A step applies only to a
function that has a base to grow from, so a new function over the limit fails whatever the step.

| step | merges failing on complexity | on cognitive | on either | what the step lets through that failed at 0 |
| ---: | ---: | ---: | ---: | --- |
| 0 (today) | 4 | 5 | 6 | |
| 1 | 2 | 5 | 5 | `OrderService.place` complexity 17 → 18; `parse_product_row` 23 → 24 |
| 2 | 2 | 5 | 5 | the same, and `ImportService.preview_unified_import` 21 → 23 |
| 3 | 2 | 4 | 4 | the same, and `ReportService.generate` cognitive 8 → 11 |

What fails at step 0 is mostly new functions: `complete_interrupted_refunds` (11, cognitive 19),
`_find_same_products` (11, cognitive 28), `product_width_range_mm` and `move_legacy_size`, plus
`_refund_placement_payment` crossing from 9 to 13. No step changes those. What a step does let
through is the function already well over the limit growing a little more — `place` at 17,
`parse_product_row` at 23 — which is the slow creep the dampener exists to stop. One step saves
one merge in 22, by passing exactly that.

So every worsening still counts. A function that has to grow past the limit is a reason to
split it in the same branch, and the push says so. `python/replay_structure.py --steps 0,1,2,3`
reproduces the table from a clone.

### Exits

The ways out of a function: each explicit `return` and `raise` outside a nested function or
lambda, plus one more when control can run off the end of the body. A function whose body is a
single `return` has 1 exit, not 2. BAML always adds that last one; here it is added only when
the end is reachable, so an `if`/`else` that returns on both sides is 2, and an endless
`while True:` worker loop with no `return` is 0.

Reachability is read from the statements alone, with no inference. A `while True:` with no
`break` out of it, a `try` whose `finally` leaves, an `if` and `else` that both leave, and a
`match` with an unguarded catch-all arm whose arms all leave are each followed by nothing. A
`for` loop can run zero times, so it never ends a function. A call that never returns
(`sys.exit()`, a `NoReturn` function), `assert False` and a context manager that swallows an
exception are not modeled, so each still counts the end as reachable.

Exits are reported, never gated: they are in `--score`, beside the other measures, and never in
the hook. On JewelryX's backend 2,047 of 3,297 functions have 1 exit, and the most is 18, in a
function of complexity 32.

### Not measured: fan-in and fan-out

BAML also counts each function's distinct callers and callees. This check does not, because in
a Python backend most of them cannot be named without guessing.

A call is resolved only through what its module says: a function or class it defines, a name it
imports from a project module that defines it, or `module.f()` through a module it imports.
`self.f()` is unknown (a subclass may override `f`), and so are `obj.f()`, a call through a
parameter, `getattr`, `functools.partial` and a call of a call. Naming those takes type
inference. A function's fan-in is known only when no unknown call could reach it by its name,
it is not passed around as a value, and no decorator replaces it.

On JewelryX's backend that leaves 9,811 of the 22,473 call sites unknown, against 5,409 resolved
to a project function (the other 7,253 are builtins and library calls). Fan-out would be known
for 23% of the 3,297 functions, fan-in for 23%, and both for 10%. Most of the backend is methods
called through `self` or through a service object. A column of "unknown" on most rows is not a
signal, so neither is printed. `python/probe_call_resolution.py <project> <package>` reproduces
the count.

### The report, for a reviewer

```
$ python tools/python/structure_check.py --report --base origin/dev app
40 of 64 changed function(s) got more complex since origin/dev (29ea3d0a1).

| Function | Complexity | Cognitive | Nesting | NPath | Exits |
| --- | ---: | ---: | ---: | ---: | ---: |
| `app/api/v1/endpoints/settings_commissions.py:113` get_my_commission_rates | 5 → 7 | 15 → 28 | 2 → 3 | 14 → 218 | 1 |
| `app/services/commission_service.py:557` CommissionService.buyer_terms_for (new) | 4 | 10 | 1 | 20 | 3 |
| `app/api/v1/endpoints/admin_commissions.py:146` update_commission_settings | 4 → 6 | 4 → 10 | 2 → 3 | 6 → 12 | 1 |
...
```

That is a real JewelryX branch, the one that merged as `6f7f1f587`. The hook prints a line only
for what fails or is advisory; `--report` prints one block over every function the branch
changed, base to head on each measure, so a reviewer or an agent can read the branch's effect in
one place.

- **Which functions.** Every function in the `.py` files the branch changed that is new, or
  holds a line the branch added, changed or deleted. A function the branch did not touch never
  appears, even in a file it changed, and neither does an untouched file. A deleted function has
  no row. Functions are matched with their base selves by name (`Class.method`), so a renamed
  one is new.
- **Cells.** `5 → 7` when the measure changed, the one value when it did not, and the head value
  for a function marked `(new)`. Values of a million or more print as `1.1e43`.
- **Order.** Worst first: by how much cognitive complexity grew, then complexity, nesting and
  NPath, each largest first, with a new function counted as growing from 0. Ties fall back to
  path, line and name, so the same tree and the same base print the same bytes. The functions
  that got simpler sit at the bottom.
- **Clean.** When no function got more complex on any of those four measures, it prints one
  sentence and no table: `No function got more complex since origin/dev (29ea3d0a1).`

It exits 0 either way, and 2 only for what the check itself cannot run on, such as a base that
does not resolve. It has no limit: it reports and never gates. No hook runs it and `init` installs
nothing for it; it posts nothing anywhere. Markdown on stdout, for the adopter to pipe where they
like. Taking 2 seconds on that branch, it reads only the changed files at the merge-base and in
the working tree.

### The scores, reported and never gated

```
structure-check: scb-check scb-check==0.2.0 (report only, never fails a push)
app: verbosity 0.0413, erosion 0.5962, cognitive erosion 0.7420
  verbosity: 3171 of 76696 SLOC flagged (clone 2905, ast-grep 266, structural 60)
  erosion:   50931 of 85432 mass in 255 of 3294 functions over complexity 10 (mass = cc x sqrt(sloc))
  cognitive: 68569 of 92415 mass in 285 of 3294 functions
    heaviest over complexity 10 by mass, mccabe (nested functions named as their own):
    app/api/v1/endpoints/catalog_products.py:1106 browse_products  complexity 50, nesting 7, npath 1.1e43, exits 1, 910 sloc
    app/api/v1/endpoints/admin_products.py:127 admin_list_products  complexity 45, nesting 3, npath 3.8e12, exits 1, 413 sloc
    app/repositories/product_repository.py:1485 ProductRepository._build_catalog_base_match  complexity 62, nesting 2, npath 8.1e15, exits 1, 205 sloc
    app/repositories/product_repository.py:3522 ProductRepository.search_with_facets  complexity 30, nesting 2, npath 7.1e8, exits 1, 204 sloc
    app/repositories/product_repository.py:945 ProductRepository.list_inventory  complexity 22, nesting 3, npath 2.9e7, exits 1, 343 sloc
    ... and 80 more over 10
    deepest nesting, any complexity:
    app/api/v1/endpoints/catalog_products.py:1106 browse_products  nesting 7, complexity 50
    app/services/variant_utils.py:452 resolve_variants_for_catalog  nesting 6, complexity 10
    app/api/v1/endpoints/admin_products.py:681 get_stock_summaries  nesting 5, complexity 7
    app/api/v1/endpoints/auth.py:298 logout  nesting 5, complexity 6
    app/services/notification_service.py:1008 NotificationService.seed_templates  nesting 5, complexity 17
    ... and 1749 more with nesting
    most paths (NPath), any complexity:
    app/api/v1/endpoints/catalog_products.py:1106 browse_products  npath 1.1e43, complexity 50
    app/repositories/product_repository.py:1485 ProductRepository._build_catalog_base_match  npath 8.1e15, complexity 62
    app/api/v1/endpoints/catalog_products.py:320 product_to_catalog_item  npath 3.6e14, complexity 20
    app/repositories/product_repository.py:1853 ProductRepository._matches_effective_variant  npath 4.1e13, complexity 32
    app/api/v1/endpoints/admin_products.py:127 admin_list_products  npath 3.8e12, complexity 45
    ... and 2017 more with a branch
```

`python tools/python/structure_check.py --score app` runs
[scb-check](https://github.com/gabeorlanski/scb-check) and prints the composites SlopCodeBench
records its own results with, so they are comparable with a published run. It pins the version
because the tool's rule set changes between releases, and an unpinned run makes verbosity
incomparable across runs. (scb-check's own source says exactly that.)

- **verbosity** is flagged SLOC over total SLOC, where a line is flagged if clone detection,
  an ast-grep slop rule, or a structural rule hit it. All 197 bundled ast-grep rules are
  `language: python`, and scb-check's README says non-Python languages contribute clone lines
  only, so on a JS/TS project this number is duplication and nothing else.
- **erosion** is the share of function mass (`cc × √sloc`) sitting in functions over complexity
  10; **cognitive erosion** is the same on cognitive complexity. Note that the ordinary
  `--base` check already fails a *new* function over complexity 10 — erosion is the same
  measurement as a repo-wide ratio rather than a per-function gate.

`--score` never fails. It is not a pre-push step either: the first `uvx` run downloads
scb-check's dependencies. It is the Python counterpart of `pnpm structure:brief`, and for the
same reason — a repo-wide ratio moves for things a diff cannot see, so it is something to
compare two runs with, not something to fail one on.

The lists underneath the numbers are the part that earns its place. The `--base` check only ever
walks the files a branch changed, so it can never name a function that was already heavy — the
inherited complexity is permanently outside what a dampener may say anything about. This is the
only place in the set that names it, and it is the same measure the gate uses, so the two agree.
The second list ranks by depth alone, so a deeply nested function shows even when it is under
the complexity limit: `logout` above sits five blocks deep at complexity 6. The third ranks by
NPath.

Two things to know about reconciling the list with the line above it:

- The complexity values are not the same measure. scb-check counts boolean operators and
  `assert` statements as branches, and mccabe counts neither, so a function dense in `and`,
  `or` or `assert` scores far higher there. Eleven `and`s in one expression is complexity 1 to
  mccabe and 12 to scb-check; eleven `assert`s the same. That — and not how functions are
  partitioned — is why the line above counts 255 functions over the threshold on JewelryX's
  backend where this list has 85. What is listed here is the set the gate compares against,
  which is the point of it.
- The thresholds can differ. The gate's limit is `max-complexity` from `[tool.structure-check]`
  (default 10, and the list uses it too), while scb-check hardcodes 10. Set `max-complexity` to
  15 and the line above still counts functions over 10.

One thing worth knowing if you run scb-check by hand rather than through `--score`: on Windows
it decodes ast-grep's output with the locale codepage, so a source tree its ANSI codepage cannot
decode (Hebrew and cp1255, say) makes it die with `'NoneType' object has no attribute
'splitlines'`. `--score` sets `PYTHONUTF8=1` for it; do the same by hand.

jscpd and not pylint's duplicate-code: pylint only compares one file with another, so it misses a
function copied within the same file. That's the most common kind: on JewelryX's backend, 69 of
the 87 clones jscpd found were within one file. `init` adds jscpd as a dev dependency;
structure_check.py looks for it in `node_modules/.bin` from the Python folder up to the
repository root, then on PATH.

```toml
[tool.structure-check]
max-complexity = 10
max-nesting = 4   # optional; without it nesting never fails a push
max-npath = 1000  # optional; without it NPath never fails a push or prints a line
```

## Time

Measured on a JewelryX branch (22 commits, 116 changed files, 249 backend files):
- **structure_check.py:** about 0.9s, about 1.3s with the import-cycle pass.
- **fallow audit:** about 2.5s once warm. The first runs in a worktree took 8–12s, while fallow
  built its caches and the base worktree.
- **fallow review --brief:** about 9s; it isn't a pre-push step.
