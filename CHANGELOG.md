# Changelog

What each release changed, newest first. The section is named after the version in
`package.json`; the Release workflow tags `v<version>` and publishes that section as the release
notes, and `test/version.test.js` fails until the two agree.

## Unreleased

- **Nesting depth in the Python structure check** (#82). `structure_check.py` measures how many
  blocks each function's deepest statement sits inside, and prints an advisory line when a branch
  makes a function deeper. It fails a push only when the project declares `max-nesting` in
  `[tool.structure-check]`, and then the way cognitive complexity does: a new function over it,
  or one that crossed it. `--score` adds the depth to each heavy function and lists the deepest
  functions at any complexity. The mapping is in
  [docs/structure.md](docs/structure.md#nesting-depth).
- **NPath in the Python structure check** (#81): the acyclic paths through each function, as PMD
  counts them, so eight `if`s in a row read as 256 paths rather than complexity 9. It prints
  nothing in the hook and fails nothing unless the project declares `max-npath`, and is then
  gated like nesting. `--score` adds it to each heavy function and lists the functions with the
  most paths. The mapping from Python constructs to PMD's cases is in
  [docs/structure.md](docs/structure.md#npath).
- **Exits in `--score`** (#83): each heavy function's `return`s and `raise`s, plus one when its
  end is reachable. Reported only. Fan-in and fan-out, the other half of #83, are not measured:
  on JewelryX's backend only 23% of functions would get a known number without type inference.
- **`structure_check.py --report --base <branch>`** (#85): one markdown table for a reviewer,
  every function the branch changed, base to head on each measure, worst first and byte-stable;
  one sentence when nothing got more complex. It always exits 0, and no hook runs it.
- **No tolerance band for the structure gate** (#84). Replayed over JewelryX's last 22 backend
  merges, a step of 1 to 3 would have passed 1 or 2 more of them, and only by letting functions
  already at complexity 17 to 23 grow further. Every worsening still fails; the replay is in
  [docs/structure.md](docs/structure.md#no-tolerance-band). `docs/enforcement.md` now says that
  the structure limits in `pyproject.toml` are not guarded by the policy guard.
- **[docs/contributing.md](docs/contributing.md)** (#76): how to add a rule, from the README's
  Develop section.
- **Svelte Doctor, evaluated and not integrated** (#73, with the no-go for #74 and #75):
  [docs/svelte-doctor.md](docs/svelte-doctor.md). Its unnecessary-`$derived` rule was wrong on
  all 137 findings in JewelryX's apps, and its suggested fix freezes a prop. lint-kit already
  fails that fix through the Svelte compiler, and `test/svelte-doctor-controls.test.js` keeps it
  that way.

## 0.6.1

Fixes from running `lint-kit check --full` on JewelryX's dev branch, where each made the branch
look worse than it is:

- **ESLint reads the project's Svelte config.** It compiled `.svelte` files with Svelte's
  defaults, so a project with `experimental.async` got a `svelte/valid-compile` error for every
  top-level `await` (78 on JewelryX). The config is loaded with `@sveltejs/load-config`, as
  svelte-check loads it.
- **mypy for a project set up for mypy.** `typecheck` ran pyright on every Python project; on a
  backend configured for mypy with the pydantic plugin that was 5,260 errors where mypy finds none.
  pyright stays the default, and wins when both are configured.
- **No svelte-check at a workspace root whose `tsconfig.json` only lists references.** It had
  nothing of its own to check and reported errors in lint-kit's own Svelte types.
- **Generated files (`*.gen.*`) are not linted.**
- A project with nothing left to lint after the ignores no longer fails with "oxlint did not run".
- **`secret-scanning` on a large branch.** `gitleaks-check.mjs` read `git ls-files` through a 1 MB
  buffer (dev's list is 2.2 MB), then diffed the whole branch with binaries forced to text, which
  passed the 512 MB a Node string can hold. It now diffs only the files with a finding, 100 at a
  time. A file renamed on the branch then counts as all added lines, so an inherited secret in it
  is reported as introduced: the safe direction for a wrong guess. Repositories that ran `init
  --sets secret-scanning` have their own copy of the script; run `init` again to update it.
- **Installed packages in a Windows virtual environment are not scanned for secrets.** Gitleaks'
  defaults skip `venv/lib/python3.x/` but not `.venv/Lib/site-packages/`, uv's layout on Windows:
  122 findings in botocore's and numpy's example data on JewelryX. `init` leaves an existing
  `tools/security/gitleaks.toml` as it is, so a repository that has one adds the new `[[allowlists]]`
  entry by hand.
- **`structure_check.py` and `fastapi_rules.py` print their report when stdout is not UTF-8.**
  Piped on Windows (a hook, a file), Python wrote the console's code page and the `→` in a
  regression line raised instead of printing.

## 0.6.0

`lint-kit check` gains three sets from anti-slop's selection: tests that prove nothing, code that
only looks finished, and branches that weaken their own checks.

- **Three `check` sets from [anti-slop](https://github.com/K-Mistele/anti-slop)'s selection**, run
  from npm dependencies with nothing vendored. `test-honesty`: @interfere/landmines' and
  eslint-plugin-ai-guard's rules for tests that sleep, poll a spy, retry, raise their timeout,
  assert behind a branch, assert a constant or assert nothing. `ai-shortcuts`: placeholder stubs,
  test-runner shortcuts, secrets that fall back to a literal, swallowed rejections and undeclared
  imports. `integrity`: `ai-guard integrity --enforce` against the base, and every eslint-, oxlint-
  or `noqa` suppression the branch adds without a reason.
- **`slop-patterns/no-chained-type-assertions` is no longer wired**: anti-slop has the same rule,
  and a repository running both was told twice. The plugin still exports it, so existing configs
  keep loading.
- Fixed: `inspection: 'branch'` read the branch's diff through a 1 MB buffer, so on a branch whose
  diff was larger every ESLint report fell back to the whole file. This was true of the hooks
  `init` installs as well as of `check`.

## 0.5.0

`lint-kit check` runs every set in one command, with nothing installed into the repository, and a
`type-safety` set arrives for it.

- **`lint-kit check`: every set in one command, without `init`.** It runs the sets from lint-kit's
  own copy of the rules and tools on any repository, writes nothing to it, and ends with a summary
  of what passed, failed or could not run. The sets come from the dependencies as `init` picks
  them; `--sets` and `--skip` narrow them, `--full` reports every line instead of the branch's.
  ESLint, oxlint, fallow, jscpd and svelte-check are now dependencies rather than dev
  dependencies, so a global install (`npm i -g git+ssh://…/lint-kit.git#<tag>`) or `npx` brings
  them along. `fastapi_rules.py` reads the app package from
  `FASTAPI_RULES_APP` when `pyproject.toml` has no `[tool.fastapi-rules]`, and
  `structure_check.py` takes the jscpd command from `STRUCTURE_CHECK_JSCPD`.
- **A `type-safety` set, in `check` only**: oxlint's type-aware rules for unhandled promises,
  thrown non-errors, untyped `.catch()` errors, non-exhaustive switches, `@ts-ignore`, `eval` and
  self-imports, with tsrs as the type backend (a lint-kit dependency, so the repository installs
  nothing). The bug-finding rules of @cloudflare/oxlint-config: 92 findings over JewelryX's
  frontend packages. oxlint is now 1.95.0, the first line that reads types through tsrs.
- **In `check`, every finding is an error, held to the branch's lines.** The oxlint sets go
  through the same branch gate as the ESLint sets, so `slop-patterns` fails a run instead of
  warning; `--full` reports every line.
- **In `check`, a disable comment that suppresses nothing is a finding**, when it names a rule the
  run checks. A directive for a plugin the project loads and `check` does not is no longer
  reported as a missing rule definition (52 such errors on JewelryX).
- **`skills/lint-kit-check`**: an agent skill for making a branch pass and for paying down a
  repository's existing findings one rule per commit.

## 0.4.0

The sets are charged only for what a branch adds, and two rule sets arrive.

- **The ESLint sets take `inspection`, and `init` writes `inspection: 'branch'`.** A rule reports
  only the lines the branch added or changed since the merge-base with its base, so installing a
  set on a repository that is already large no longer blocks the first commit on what was there
  before. `docs/enforcement.md` already said a blocking check does this, and it was not true of the
  sets until now. `full`, the default with no setting, reports the whole file. Re-running `init`
  over an existing install writes the option and keeps the previous `eslint.rules.js` as `.bak`.
- **`slop-patterns/no-chained-type-assertions`**: `input as unknown as User` throws away the type
  the value had and then claims one nobody checked. 43 findings over 1,431 files of the monorepo
  the other rules were measured on. Test files are exempt, as they are for `no-trivial-wrapper`.
- **A `prose` set, opt-in**: `no-jargon` (inflated vocabulary in a comment, with the plain word as
  an editor suggestion) and `prefer-jsdoc` (a `//` comment above an export or a member, autofixed
  to `/** */`). No dependency selects it — ask for it with `--sets prose`. 7 and 203 findings over
  791 files of the same monorepo.
- Fixed: on Windows the gate compared a path git spelled with the 8.3 short name (`RUNNER~1`)
  against the long one, so `path.relative` between the two was `..\..\..` and every report fell
  back to the whole file.

Left out on purpose, with the measurements in `tools/oxlint/slop-patterns/README.md`:
`type UserId = string` (2 findings), a class of nothing but statics (0), and the prose rules
`max-comment-length` and `no-em-dash` (1,510 and 16,969 — prose rather than slop).
