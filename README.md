# lint-kit

An installer for the deterministic tools a repository uses: lint rules for **Svelte 5 /
SvelteKit**, **i18n**, **Tailwind / shadcn**, **error handling**, **indirection that adds
nothing** and **FastAPI**, the type checkers, and pre-push checks that a branch leaves the code's
structure no worse than its base. Each message says what to write instead.

`init` copies the rules into the repository's `tools/` folder and writes the tools' own config.
Almost nothing it leaves behind is named after it — the exception is the opt-in
`lint-kit.policy.json` the `policy-guard` set writes — and nothing depends on this repository
afterwards: the repository owns the copies, and only whoever runs `init` needs access here.

`lint-kit check` runs the same checks in one command, with nothing installed into the
repository: see [Check a repository](#check-a-repository).

| Set | Tool | What it checks |
| --- | --- | --- |
| `svelte-skills` | ESLint | 22 rules: runes instead of Svelte 4 syntax, remote functions, throw-less `error()` / `redirect()`, `$state` written in `$effect` / `$derived`, `{@const}`, index and volatile `{#each}` keys… |
| `untranslated-text` | ESLint | text users read comes from the message catalogue (Paraglide `m.key()`) |
| `tailwind-patterns` | ESLint | `h-screen` / `vh`, `transition-all`, `dark:` overrides outside `ui/`, `bg-white` with dark mode, dialogs without a title, the `@lucide/svelte` barrel |
| `error-handling` | ESLint | catch blocks (and promise `.catch()`) that drop the error, only log it, return a fixed default, or turn it into a string |
| `prose` | ESLint | inflated vocabulary in comments, and `//` comments above an export or a member that should be JSDoc (opt-in) |
| `vitest` | ESLint | `test.only` / `it.only` / `describe.only` left in the project's tests, which silently skip everything else, async assertions that are not awaited or returned, and unconditional skips (`test.skip`, `x*`, `pending()`) unless a live `test-quarantine.json` entry excuses the exact call (opt-in) |
| `slop-patterns` | oxlint | a named function whose whole body forwards its arguments to another function |
| `type-safety` | oxlint, tsrs | unhandled promises, thrown non-errors, untyped `.catch()` errors, non-exhaustive switches, `@ts-ignore`; `lint-kit check` only ([details](#check-a-repository)) |
| `test-honesty` | oxlint | tests that sleep, poll a spy, retry or raise their timeout, assert inside a branch, assert a constant or assert nothing; `lint-kit check` only |
| `ai-shortcuts` | oxlint | placeholder stubs, a hard-coded result when a test runner is detected, secrets that fall back to a literal, swallowed rejections, imports nothing declares; `lint-kit check` only |
| `integrity` | ai-guard | a branch that weakens its own checks: skipped or deleted tests, downgraded configs, removed CI steps, a suppression added without a reason; `lint-kit check` only |
| `fastapi` | flake8 | FAP001–017: blocking calls reached from `async def`, Pydantic v1 config, `...` defaults, `Annotated` dependencies, router-level guards, bare status codes… |
| `typecheck` | svelte-check, pyright | the type checkers, as lefthook pre-push steps: `svelte-check --tsgo` (TypeScript 7's Go compiler) for Svelte projects, `pyright` for Python ones |
| `structure` | fallow, `structure_check.py` | lefthook pre-push steps that fail when a branch adds complexity, duplication, an import cycle or dead code its base did not have, and never on what was already there ([docs](docs/structure.md)) |
| `secret-scanning` | Gitleaks | a pre-push branch scan for credentials the branch introduced, with the pinned Gitleaks 8.30.1 (opt-in; you provision the pinned binary) |
| `policy-guard` | policy-guard | an opt-in pre-push guard that reports an unapproved change to enrolled checker configuration; the local hook is feedback, not CI authorization |

Each ESLint rule links to its section in the `.md` copied beside it in `tools/eslint/` (editors
show the link with the message); the FAP rules are listed in `tools/python/fastapi_rules.py`'s
docstring.

## Run it

```sh
npx github:shayshahal/lint-kit init          # or pin a release: github:shayshahal/lint-kit#v0.6.1
```

With this repository private, use a URL your git can clone it with, e.g.
`npx git+ssh://git@github.com/shayshahal/lint-kit.git init`.

It finds the repository's projects, asks which sets you want (defaults come from their
dependencies), installs the third-party tools with each project's package manager (and `uv` for
Python), copies the rules and writes the config.

**Projects.** In a monorepo, the JS projects are the workspace members (`pnpm-workspace.yaml`, or
`"workspaces"` in the root `package.json`), so a stray `package.json` in a scratch folder is not
one; without a workspace, every `package.json`. Python projects are every `pyproject.toml` with a
`[project]` table. Folders starting with `.`, `node_modules`, `dist` and `build` are skipped.
Each set goes into each project it fits, and with several projects a step's name ends in the
project's folder (`eslint-admin`, `svelte-check-shop`).

- **ESLint sets**, in each project that has an ESLint config or depends on Svelte, for the sets
  its dependencies call for (`svelte-skills`: svelte; `untranslated-text`: Paraglide;
  `tailwind-patterns`: tailwindcss; `error-handling`: svelte or typescript). The rules go to
  `tools/eslint/<set>.mjs`; the project's `eslint.rules.js` imports them with their options, and
  its ESLint config (`eslint.config.js`, or `.mjs` / `.cjs` / `.ts` / `.mts` / `.cts`) spreads it
  last. Without a config, the project gets an `eslint.config.js` with the Svelte / TypeScript
  parser setup.
- **fastapi**, in each Python project that depends on FastAPI: `tools/python/fastapi_rules.py`,
  loaded by flake8 as a local plugin (`[flake8:local-plugins]` in `.flake8`, which also selects
  `FAP`); `[tool.fastapi-rules]` in `pyproject.toml`; and ruff's `FAST` and `ASYNC` rules in the
  ruff config ruff reads for the project (`ruff.toml`, or `[tool.ruff.lint]`). FAP holds only
  what those rules miss, so the set expects both. `flake8` and `ruff` become dev dependencies.
- **oxlint sets**, in each project that depends on oxlint or has an oxlint config, for the sets
  its dependencies call for (`slop-patterns`: oxlint). The plugin goes to
  `tools/oxlint/<set>/`, and the project's config gains its `jsPlugins` entry and its rule at
  `warn`: `.oxlintrc.json` / `.jsonc` and any `oxlint.config.{js,mjs,cjs,ts,mts,cts}` are
  edited in place, never rewritten, so the per-rule finding counts and comments these configs
  are hand-annotated with stay where they are. oxlint auto-discovers only four names; the rest
  are reachable through `oxlint -c`, and a project running that way would never read a
  `.oxlintrc.json` written beside the file it actually passes. The plugin's own folder is added
  to `ignorePatterns`, because a repository should not lint a tool that was copied into it. A
  config that cannot name that folder gains no such entry: oxlint resolves these within the
  config file's directory and refuses `..`, so a project whose config is not at the repository
  root would get a pattern oxlint will not load at all, and that project is not pointed at the
  root's `tools/` anyway. Without a config, the project gets a `.oxlintrc.json`. There is no
  lefthook step either: a repository that runs oxlint already has one.
- **lefthook**: when the repository has a `lefthook.yml`, pre-commit steps run ESLint on staged
  `src/` files — and, when the `vitest` set is installed, on the `*.test.*` / `*.spec.*` files
  anywhere in the project — flake8 (FAP) on the app package, `check-deps` when `pyproject.toml`
  changes, and `ruff check`. The ESLint and ruff steps are skipped when a step already runs that
  tool for the project. Globs follow `glob_matcher`: under `doublestar` they are `dir/**/*.py`.
- **typecheck**: pre-push steps, since a type checker needs the whole project, not the staged
  files: `svelte-kit sync && svelte-check --tsgo` for each Svelte project, `uv run pyright` for
  each Python one. `--tsgo` needs TypeScript 7 next to the 6 svelte-check loads Svelte with, so
  `init` adds `svelte-check` and `@typescript/native@npm:typescript@7` if they are missing. Like
  svelte-check's `--incremental`, `--tsgo` skips `.svelte` files outside the tsconfig's root
  folder. On by default when the repository has a `lefthook.yml`.
- **structure**: pre-push steps that compare the branch with its base. `fallow audit` runs at the
  workspace root (or in each JS project without a workspace), `tools/python/structure_check.py`
  in each Python project, which fails on a new complex function, new duplication or an import
  cycle the branch introduced. `--score` reports the verbosity and erosion composites
  SlopCodeBench records its results with, and never fails; `--report --base <branch>` prints the
  functions the branch changed as a markdown table for a reviewer, and never fails. The base comes from `--base`, else the `origin/<branch>...HEAD`
  lefthook's pre-push `files` diffs against, else `origin/HEAD`. `init` adds `fallow` and `jscpd`
  as dev dependencies, and `mccabe` to a Python project without flake8. A fallow root without a
  fallow config gets a `.fallowrc.json`, and `package.json` gets a `structure:brief` script:
  `fallow review --brief`, a "where to look" brief for a reviewer that always exits 0. On by
  default when the repository has a `lefthook.yml`. See [docs/structure.md](docs/structure.md).
  What fails a hook and what is only reported is in [docs/enforcement.md](docs/enforcement.md).

**Re-running** copies `tools/` again (the copies are the installer's: edit the options in
`eslint.rules.js` and the config files, not the copies) and adds what is missing: a set, a
project, a step. It never removes anything; sets already there default to yes and stay in
`eslint.rules.js`. To drop a set, delete its config and steps by hand. Config files you edited
are left as they are; `eslint.rules.js` is rewritten when a set is added, and the previous one
kept as `eslint.rules.js.bak`.

The supported config shapes and the fallback for anything else are in
[docs/support.md](docs/support.md): an unrecognized shape is left as it is, with the manual entry
to add, never reported as wired.

Options: `--sets svelte-skills,fastapi` and `--yes` skip the questions, `--no-install` writes
files only, `--base <branch>` names the branch structure, secret-scanning and the policy guard
compare with, `--cwd <dir>` runs it on another repository.

## Check a repository

Install the command once, pinned to a release, and run it in any repository:

```sh
npm i -g git+ssh://git@github.com/shayshahal/lint-kit.git#v0.6.1

lint-kit check                    # every set that fits, against the branch's base
lint-kit check --sets fastapi     # only these sets
lint-kit check --skip typecheck   # all but these
```

The install keeps its version until you install another, so the checks do not change under you;
re-run it with a newer tag to update. Without installing, `npx github:shayshahal/lint-kit check`
runs the same command, at the cost of checking the package on every run.

`check` runs the sets from lint-kit's own copy of the rules and tools, on any repository, with no
`init` first. It writes nothing to the repository: no `tools/`, no config, no `node_modules`, no
`.venv` or `uv.lock`; the one exception is the `.svelte-kit/` that `svelte-kit sync` generates
before svelte-check, as it does in any SvelteKit build. It finds the projects as `init` does and
picks the sets the same way, from their dependencies, plus the opt-in sets the repository already
installed; an ESLint set needs no ESLint config or Svelte dependency, only the dependency it is
for. Each set runs in each project it fits, and a summary lists what passed, failed or could not
run:

| Set | What `check` runs |
| --- | --- |
| ESLint sets | ESLint with only lint-kit's rules and the options `init` writes, on the files git knows (tracked, or untracked and not ignored). The project's own ESLint config is not read, so its other rules do not report and its plugins need not be installed. Each Svelte project's own config (vite.config or svelte.config, as svelte-check finds it) is passed to the parser, so compiler options such as `experimental.async` apply. Generated files (`*.gen.*`) are not linted by ESLint or oxlint. |
| `slop-patterns` | oxlint with only the slop-patterns plugin. Named in `--sets`, it runs in every JS project, not only those that depend on oxlint. |
| `type-safety` | Only `check` runs it; `init` has nothing to install for it. oxlint's type-aware rules, with lint-kit's [tsrs](https://oxc.rs/docs/guide/usage/typechecker) reading the types through the project's `tsconfig.json`: unhandled promises (`no-floating-promises`, `no-misused-promises`), thrown non-errors (`only-throw-error`, test files exempt), an untyped `.catch()` error (`use-unknown-in-catch-callback-variable`), a `switch` that misses a member of its union, `@ts-ignore` and an `@ts-expect-error` with no reason (`ban-ts-comment`), `eval` and a module importing itself. The rules that find defects from [@cloudflare/oxlint-config](https://github.com/cloudflare/oxlint-config): 92 findings over JewelryX's frontend packages, where the preset's assertion, `any` and import-style rules add about 4,500. In each project that depends on TypeScript. |
| `test-honesty` | oxlint with the test rules [anti-slop](https://github.com/K-Mistele/anti-slop) takes from [@interfere/landmines](https://github.com/interfere-inc/landmines) and [eslint-plugin-ai-guard](https://github.com/ai-guard-dev/eslint-plugin-ai-guard): a fixed sleep or Playwright timed wait, a poll on a spy, retries and raised timeouts, MSW that lets unmocked requests through, an `expect` behind a branch, an assertion of a constant, a test with no assertion. In each project with a test runner (Vitest, Jest, Playwright, Mocha, AVA). Over JewelryX's frontend packages: 61 raised timeouts, 36 sleeps, 29 conditional assertions, 27 polls. |
| `ai-shortcuts` | oxlint with ai-guard's `no-placeholder-implementation`, `no-test-env-branch`, `no-silent-fallback` and `no-undeclared-import`, and landmines' `no-silent-catch`. In every JS project. `no-silent-fallback` also reports a `catch` that returns empty data, which `error-handling` reports too. |
| `integrity` | `ai-guard integrity --enforce` against the base (skipped, focused or deleted tests, new suppressions, downgraded ESLint, TypeScript and coverage settings, weakened scripts, removed CI steps, hook bypasses), then every eslint-, oxlint- or `noqa` suppression the branch adds without a reason (` -- why`; `# noqa: X — why`). ai-guard's `--accept <#fingerprint>` records an intended change in `.ai-guard-baseline.json`. |
| `fastapi` | flake8 with the FAP plugin, ruff's `FAST` and `ASYNC` rules, and `check-deps` when `pyproject.toml` has `[tool.fastapi-rules]`. Without that table, FAP checks the package that creates `FastAPI()`. |
| `typecheck` | `svelte-kit sync` and svelte-check (the project's own, with `--tsgo` when it has TypeScript 7; else lint-kit's), which need the project's `node_modules`, and not where `tsconfig.json` only lists references (a workspace root); pyright in a throwaway uv environment with the project's dependencies (from `uv.lock` when there is one), or mypy when the project configures mypy and not pyright (on its configured `files`, else a FastAPI app's package, with the project's own mypy when it declares one). |
| `structure` | `fallow audit` (with the config `init` would write, when the project has none) and `structure_check.py`, against the base. |
| `secret-scanning` | `gitleaks-check.mjs` against the base, with the repository's `tools/security/gitleaks.toml` when it has one. Needs the pinned Gitleaks 8.30.1 on PATH. |
| `policy-guard` | `policy-guard.mjs` in working-tree mode, when the repository has a `lint-kit.policy.json`. |

The Python sets need `uv`. Every lint finding is an error. As in the hooks `init` wires, the
ESLint rules report only the lines the branch added since its base, and `check` holds the oxlint
sets to the same lines; `--full` reports every line. A disable comment that names one of the rules
the run checks and suppresses nothing is reported too (a blanket one, or one for the project's own
rules, is not this run's to judge). `init` still writes the oxlint sets at `warn` into the
repository's own config, which has no such branch gate. The base is the one `init` would
use (`--base`, a structure step's, lefthook's pre-push `files`, `origin/HEAD`, else
`origin/main`); `--base main` also takes a local branch when there is no `origin/main`. When the
base does not resolve, the branch-comparing sets fail rather than pass unchecked.

Exit `0` when every check passed, `1` when one failed. A check that could not run (no `uv`, no
`node_modules`) is listed as skipped, and fails the run only when its set was named in `--sets`.
Options: `--sets`, `--skip`, `--base <branch>`, `--full`, `--cwd <dir>`.

What `check` does not read: the options in a repository's own `eslint.rules.js` (`allow`
patterns, `uiFiles`, `darkMode`), so a repository that tuned them gets the defaults here. Its
pre-commit hooks and editor are unaffected either way: they run what `init` installed.

For agents, [`skills/lint-kit-check`](skills/lint-kit-check/SKILL.md) is how to make a branch
pass, and how to pay down the findings a repository already had, one rule per commit. Copy it
into the agent's skills folder.

## ESLint sets

All six expect the Svelte and TypeScript parsers to be set up (eslint-plugin-svelte's
recommended config, `@typescript-eslint/parser`). The five application sets default to `src/**`
with tests, specs and stories left out; `vitest` is the opposite — it checks the tests themselves,
`*.test.*` and `*.spec.*` inside or outside `src/`. The options, in `eslint.rules.js`:

```js
import svelteSkills from './tools/eslint/svelte-skills.mjs';
import untranslatedText from './tools/eslint/untranslated-text.mjs';
import tailwindPatterns, { classRule } from './tools/eslint/tailwind-patterns.mjs';
import errorHandling from './tools/eslint/error-handling.mjs';
import prose from './tools/eslint/prose.mjs';
import vitest from './tools/eslint/vitest.mjs';

export default [
	...svelteSkills.config({ ignores: ['src/legacy/**'] }),
	...untranslatedText.config({
		allow: ['Acme( Inc)?'], // regex sources of strings that are not text
		bannedInCode: '[\\u0590-\\u05FF]', // a script no string in code may contain
		locales: ['he', 'en'], // an inline { he, en } pair counts as translated
		inlineLocales: false, // lang === 'en' ? 'X' : 'Y' passes (components without a catalogue)
		messages: { text: 'Use messages/en.json via m.key().' },
	}),
	...tailwindPatterns.config({
		uiFiles: ['src/lib/components/ui/**'],
		darkMode: true,
		// ESLint keeps one list per rule: add your own patterns here, not in a later entry
		extra: [{ selector: "CallExpression[callee.object.name='toast'][callee.property.name='error']", message: 'Use notify.error.' }],
		extraUi: classRule(String.raw`/(^|\s)text-destructive(\s|$)/`, 'Use text-error-text.'),
		restrictedImports: [{ name: 'svelte/transition', importNames: ['fly'], message: '…' }],
	}),
	...errorHandling.config(),
	...prose.config({ inspection: 'branch' }), // opt-in: ask for it with --sets prose
	...vitest.config({ inspection: 'branch', from: import.meta.url }), // opt-in: ask for it with --sets vitest
];
```

`svelteSkills.config()` also turns on three eslint-plugin-svelte rules: `valid-compile` with
warnings, `require-each-key` and `prefer-style-directive`. The plugins are exported too
(`svelteSkills.plugin`, `untranslatedText.plugin`, `tailwindPatterns.plugin`,
`errorHandling.plugin`, `vitest.plugin`) for wiring rules one by one.

`prose` and `vitest` are the two ESLint sets `init` never picks from a project's dependencies:
ask for prose with `--sets prose`, vitest with `--sets vitest`, and each stays on a re-run.
`no-jargon` reports 7 findings over the same 791-file monorepo (6 of them in generated SDK files)
and `prefer-jsdoc` 203, every one autofixed. Both rules and the words they know are in
[tools/eslint/prose.md](tools/eslint/prose.md).

`vitest` needs a project that depends on Vitest. It checks `*.test.*` and `*.spec.*` files
anywhere in the project, inside or outside `src/`, for a focused test, for assertions the runner
does not wait for, and for unconditional skips. A focused test (`test.only()` / `it.only()` /
`describe.only()`) makes the runner skip every other test in the file, and a promise chain that is
never returned or awaited runs its expectation after the test has finished — the assertion can
escape the test's tracking even though the process may still fail from a late rejection. A disabled
test (`test.skip` / `it.skip` / `describe.skip`, the Jest-only `x*` names and `pending()`) is the
same kind of silent hole; it is blocking unless a live entry in the repository-root
`test-quarantine.json` addresses that exact call. The checks are `@vitest/eslint-plugin`'s
`vitest/no-focused-tests`, `vitest/valid-expect`, `vitest/valid-expect-in-promise` and
`vitest/no-disabled-tests`, at error; a locally bound `test`, a `fit`/`fdescribe` Jest name, a
`test.only` imported from another library, or a shadowed `expect` passes, and `test.todo`,
`test.fails` and `skipIf`/`runIf` stay valid. The async rules are syntactic, so an assertion behind
a project helper is not resolved. `init` adds `@vitest/eslint-plugin@1.6.27`, routes the test files
to the pre-commit ESLint step, and wires a separate pre-push `check-quarantine-ledger.mjs` script
that validates every `test-quarantine.json` entry even when a push changes no test file; a
repository that already runs its own ESLint command keeps it and the run says what to add.
`init` neither creates nor enrolls `test-quarantine.json`: the ledger is the repository's, and
enrolling it `opaque` in `lint-kit.policy.json` is a reviewed trusted-ref change made by hand
([tools/eslint/vitest.md](tools/eslint/vitest.md)). Only
Vitest is supported. The set resolves the plugin from the config's own
folder (`from: import.meta.url`), so a pnpm workspace member whose `node_modules` holds the plugin
works even though `tools/eslint/` is copied once at the repository root. An
`@vitest/eslint-plugin` the project already has is left alone: a version other than the verified
1.6.27 is untested, and the run does not claim otherwise.

`eslint --fix` rewrites what has one right answer: `class:` directives into the class attribute,
`{@const}` into `$derived`, `throw error()` into `error()`, `$derived(() => …)` into
`$derived.by`, and `h-screen` / `[90vh]` into `h-dvh` / `[90dvh]`.

Every set also takes `inspection`: `'branch'` reports a rule only on the lines the branch added or
changed since the merge-base with its base, so installing a set on a repository that is already
large does not block the first commit on what was there before. `init` writes
`inspection: 'branch'`; with no setting a rule reports the whole file. The base is `origin/HEAD`,
else the branch's upstream; name one where branches merge elsewhere:
`inspection: { mode: 'branch', base: 'origin/dev' }`. The merge-base and not `HEAD` is what makes
this mean the same thing in the pre-commit hook, in CI and in an editor — the hook sees the staged
files, CI and pre-push lint a clean checkout. One `git diff -U0` per run.

What the diff cannot answer is reported rather than skipped: a file git does not track yet (a new
file is all new, and `git diff` never shows an untracked one), a directory that is not a
repository, an unresolvable base, and a file outside the repository. A report is kept when the
range it points at meets an added line. A rule's own entry can override the set:
`['error', { inspection: 'full' }]`. Two rules are never narrowed: `tailwind-patterns` writes
`no-restricted-syntax` and `no-restricted-imports`, which are ESLint's, so they still see the whole
file.

## oxlint sets

```jsonc
// .oxlintrc.json — added by init, and the project's from then on
{
	"ignorePatterns": ["tools/oxlint/slop-patterns/**"],
	"jsPlugins": [{ "name": "slop-patterns", "specifier": "./tools/oxlint/slop-patterns/index.ts" }],
	"rules": {
		"slop-patterns/no-trivial-wrapper": "warn"
	}
}
```

`slop-patterns` holds the waste patterns a rule can name a replacement for. Two of the three
SlopCodeBench measures are deliberately absent: a single-use function is mostly a route handler
or a lifecycle hook a framework calls by name, and a single-method class is mostly a middleware
or an exception. Over a 7,200-file SvelteKit monorepo those found 1,337 and 0. Narrowing the
first to what a rule would actually see — the functions a branch adds — it is 4 of 15 short new
functions in 3 of 23 merges, which is the complexity gate's order rather than noise, and still
not worth a rule: what it finds is a well-factored helper with one or two call sites, and two
call sites is what a helper is for. See
[tools/oxlint/slop-patterns/README.md](tools/oxlint/slop-patterns/README.md).

Both oxlint config syntaxes are written into, because oxlint loads one config per directory and a
`.oxlintrc.json` beside a `oxlint.config.ts` would leave neither working. A module config is
found through its `defineConfig(` call, or its `export default {` / `module.exports = {`, and
not the first `{` in the file — an `import { defineConfig } from 'oxlint'` has one of those
first. Its keys are written bare, and which module form it uses is the file's own: `.mjs`,
`.mts` and `.ts` are ESM, `.cjs` and `.cts` must assign to `module.exports`, and `.js` follows
the package's `type`. Node refuses to load a `.cts` that exports ESM, so that one is not a
choice:

```ts
// oxlint.config.ts — the same two entries, in its own syntax
import { defineConfig } from 'oxlint';

export default defineConfig({
	jsPlugins: [{ name: 'slop-patterns', specifier: './tools/oxlint/slop-patterns/index.ts' }],
	rules: {
		'no-console': 'error', // an existing member keeps its comment, and gains its comma
		'slop-patterns/no-trivial-wrapper': 'warn',
	},
});
```

```js
// oxlint.config.cjs — the same two entries, assigned rather than default-exported
module.exports = {
	jsPlugins: [{ name: 'slop-patterns', specifier: './tools/oxlint/slop-patterns/index.ts' }],
	rules: {
		'no-console': 'error', // an existing member keeps its comment, and gains its comma
		'slop-patterns/no-trivial-wrapper': 'warn',
	},
};
```

A config in none of those shapes is left alone, with the two lines to add printed instead.

`no-trivial-wrapper` reports a named function whose whole body is one call passing its own
arguments on unchanged. It passes a transformed, reordered or added argument, a default value,
an anonymous callback, a body with more than one statement, and a callee that computes its own
receiver (`new Intl.NumberFormat(…).format`). It leaves test files alone — a test double's `get`
and `set` forward to a `Map` because they must mirror the real signature — and `src/params/<name>.ts`,
where SvelteKit names the matchers and calls them from the router. A file beside that folder
(`src/params.ts`) is not a matcher and is still reported.

`no-chained-type-assertions` is no longer wired by `init` or run by `check`:
[anti-slop](https://github.com/K-Mistele/anti-slop) has the same rule, and a repository that
runs both was told twice. The plugin still exports it, so a config that names it keeps loading;
delete the entry once anti-slop's runs. It reports two or more assertions nested in one expression
(`input as unknown as User`, `<Config><unknown>input`). The first discards everything the value's
type said, so nothing downstream is checked and the second is a claim no one verified. A single
assertion passes, and so does a chain of nothing but `as const`. It leaves test files alone too,
where a double has to stand in for a type it is not (`new FakeXHR() as unknown as XMLHttpRequest`).
Over the same 1,431 files of a SvelteKit monorepo it reports 43; `no-trivial-wrapper` reports 38 on
that tree.

The set lands at `warn`. Rules are checked with `node --test test/slop-patterns.test.js`.

## secret-scanning

A pre-push branch scan for credentials the branch introduced, using the pinned **Gitleaks 8.30.1**
scanner. No dependency selects it: ask for it with `--sets secret-scanning`, and it stays on a
re-run. The set is repository-wide — it needs no project dependency, because the command uses Node
built-ins only. It copies `tools/security/gitleaks-check.mjs`, its `gitleaks-report.mjs` reader and
`gitleaks-check.md`, writes the selected `gitleaks.toml`, and adds one repository-root lefthook step:

```yaml
pre-push:
  commands:
    secret-scanning:
      run: node tools/security/gitleaks-check.mjs --base origin/main
```

The base is chosen the way the structure steps choose theirs: `--base`, the base an existing
structure step names, the `origin/<branch>...HEAD` lefthook's pre-push `files` diffs against,
`origin/HEAD`, else `origin/main`.

The command answers three questions separately — what this branch introduced, what it inherited,
and whether the check could run at all. It exits `0` clean, `1` on an introduced finding, and `2`
when it could not run (a missing or wrong-version binary, an invalid config, a timeout, a source
`.gitleaksignore`). A push that reaches it fails on `1` **and** `2`; a skip is never reported as
success. `init` does **not** install the scanner: put Gitleaks 8.30.1 on `PATH`, or pass
`--gitleaks <path>`. The official release assets, their recorded SHA-256, and the offline and
unsupported-platform behaviour are in `tools/security/gitleaks-check.md`. Do not substitute a
package from a registry.

The initial/history audit is a separate remediation workflow, never a push step:

```sh
node tools/security/gitleaks-check.mjs --mode history   # or: npm run secret-scanning:history
```

It scans every ref and the working tree and reports every finding, including a credential a later
commit deleted. `init` adds the `secret-scanning:history` script when a root `package.json` exists;
otherwise run the command directly. A re-run never duplicates the step, and never rewrites or
broadens `tools/security/gitleaks.toml`: reviewed exceptions live there, so an edited config is
left byte-for-byte.

A pre-push step counts as already wired only when it is exactly this repository-root command with
an optional plain `--base` ref. A step that merely mentions `gitleaks-check` — `echo
gitleaks-check`, `... || true`, a subfolder `root:`, a file `glob:`, `skip:`, or `--mode history` —
is left untouched and reported as a manual action, never as wired. A base that is not a plain ref
is not embedded in the generated shell command; `init` prints the step to add by hand instead.

**CI.** The local hook is feedback only. A required check needs CI to run the command from a
**trusted revision**, with the tool and config in trusted paths, before the untrusted checkout
executes. Start with a source checkout containing full history (`fetch-depth: 0` in
`actions/checkout`), so a branch and an advanced main still have a discoverable merge-base.
This Linux x64 sample is a snippet to adapt, not a protected workflow `init` installs:

```yaml
- name: Provision the pinned Gitleaks and the trusted command in temp paths
  run: |
    set -euo pipefail
    rm -rf /tmp/trusted && mkdir -p /tmp/trusted
    curl -fsSLo /tmp/gitleaks.tar.gz \
      https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz
    echo "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  /tmp/gitleaks.tar.gz" | sha256sum -c -
    tar -xzf /tmp/gitleaks.tar.gz -C /tmp
    git fetch origin main
    git rev-parse FETCH_HEAD > /tmp/trusted-rev
    trusted="$(cat /tmp/trusted-rev)"
    for f in gitleaks-check.mjs gitleaks-report.mjs gitleaks.toml; do
      git show "${trusted}:tools/security/${f}" > "/tmp/trusted/${f}"
    done
- name: Scan the change with the trusted command and config
  run: |
    set -euo pipefail
    node /tmp/trusted/gitleaks-check.mjs --source "$PWD" --gitleaks /tmp/gitleaks \
      --config /tmp/trusted/gitleaks.toml --base "$(cat /tmp/trusted-rev)"
```

The revision is pinned once (`/tmp/trusted-rev`) and the temp directory is emptied first, so a
stale or half-written trusted config is never scanned. `set -euo pipefail` fails the step on a
download, checksum, `git show` or extraction error. Run the trusted copy, not the branch's, so a
pull request cannot edit the command or add an allowlist. Block the job on both exit `1` and exit
`2`. Writing the hook does **not** create a required check or any branch protection: those are
external forge settings set by the repository's administrator, and this install makes no claim
that they exist.

## fastapi

```toml
[tool.fastapi-rules]
app = "app"   # the application package, relative to pyproject.toml

[tool.fastapi-rules.dependencies]
weasyprint = ["weasyprint.HTML"]   # calls into it that block the event loop
inhouse-sdk = "async client only"  # or why it is safe in async code
```

```ini
# .flake8
[flake8]
select = FAP

[flake8:local-plugins]
extension =
    FAP = fastapi_rules:Plugin
paths =
    ../tools/python
```

FAP001 follows calls through your own sync helpers across modules, so it indexes the app package
once per run. Common libraries (bcrypt, boto3, pandas, openpyxl, reportlab, requests, Pillow,
sync redis / pymongo…) come classified; `python tools/python/fastapi_rules.py check-deps` fails
while a `[project.dependencies]` entry is classified nowhere, so adding a library means deciding.

## policy-guard

`init --sets policy-guard` installs the opt-in policy guard: a copied command that reports a change
to an enrolled checker configuration. No dependency selects it — ask for it by name, and it stays
on a re-run. It copies `tools/policy/policy-guard.mjs`, the trusted-CI helper
`tools/policy/policy-guard-ci.mjs` and the manual template `tools/policy/policy-guard-ci.yml` into
the repository, writes one `lint-kit.policy.json`, and wires one repository-root pre-push script.
It writes no workflow and activates no check.

```json
{
	"version": 1,
	"enrollments": [
		{ "id": "tools/policy/policy-guard.mjs", "source": "tools/policy/policy-guard.mjs", "format": "opaque" },
		{
			"id": ".fallowrc.json",
			"source": ".fallowrc.json",
			"format": "jsonc",
			"adapter": "fallow-jsonc",
			"identities": [
				{ "id": "health.maxCognitive", "unit": "score", "direction": "max" },
				{ "id": "health.maxCrap", "unit": "score", "direction": "max" },
				{ "id": "rules", "unit": "severity-map", "direction": "min" },
				{ "id": "ignorePatterns", "unit": "glob-list", "direction": "subset" }
			]
		}
	]
}
```

The manifest links to the checker's own file; it stores no threshold, severity or ignore list. An
enrollment's `id` is its source path, so two configs a slug would fold together (`apps/a-b` and
`apps/a_b`) stay distinct. A fresh install enrolls only what it can verify: the copied guard
`opaque`, each real `.fallowrc.json` with only the identities it provably has, and
`tools/python/structure_check.py` `opaque` when present. A Fallow shape with no adapter is
protected `opaque` without evaluation; a config that is not a regular UTF-8 file is left unchanged
and enrolled nowhere, or protected `opaque` when it is only its bytes that are not UTF-8. A repeat
never rewrites or broadens an existing manifest.

The generated script runs `node tools/policy/policy-guard.mjs --base <resolved> --target HEAD
--trusted-ref <resolved> --policy lint-kit.policy.json --mode working-tree`. It is a script, not a
file-filtered command, so a deletion-only push still runs it. An existing command is recognised
only when it has no file filter (a command with a `glob` or `files` filter is skipped when a push
leaves no matching file, so that shape is a manual action); the step must be exactly
`{ runner: bash }` with the exact generated body, and an orphan file of that name is left
byte-for-byte unless it is that exact body. working-tree mode judges partial staging by the
working tree, not the index. The trusted ref is explicit and never defaulted to `HEAD`; a fresh
enrollment must be reviewed and landed at that ref before the local guard can run, and until then
it exits `2`, not clean.

The `jsonc` adapter needs `jsonc-parser` `3.3.1` resolvable from the repository root, where the
copied command lives: a dependency in one workspace member does not resolve there. `init` adds
`jsonc-parser@3.3.1` to a root `package.json`; a repository without one or `--no-install` is a
manual action. A different declared version is preserved as it is: the copied guard does not check
the declared version and loads the parser only when a parsed enrollment needs it, so that version
is untested here. A missing parser (needed to compare a parsed enrollment) exits `2`.

The local hook is **feedback, not authorization**. Required CI runs the same command from a
trusted ref and blocks exit `1` and `2`. `init` also copies a manual template
(`tools/policy/policy-guard-ci.yml`) that runs the guard from one supported protected base branch
(the template's `branches` filter and `TRUSTED_BASE_BRANCH` name the same branch) and reads the
pull request only as Git data; the helper refuses a foreign event base and binds its read-only
token to `GITHUB_SERVER_URL`/`GITHUB_REPOSITORY`, so no credential is sent to another host or
repository. The template is not activated and installs no check: the enforced check depends on
external protections (that base branch protected, and this exact workflow bound as a required
check through a ruleset required-workflows entry or an equivalent trusted source). Writing the hook
installs no required check or branch protection, and a job name alone is not a unique check
identity. See [docs/support.md](docs/support.md) and
[tools/policy/README.md](tools/policy/README.md).

## Develop

`tools/` holds exactly what `init` copies; `python/` is the dev environment for `tools/python`.
To add a rule, start with [docs/contributing.md](docs/contributing.md): which engine it belongs to,
what it has to show before it is written, and where its code, tests and explanation go.

```sh
pnpm install && (cd python && uv sync)
pnpm test                      # RuleTester for every ESLint rule, and init and check end to end
(cd python && uv run pytest)   # every FAP rule, and structure_check.py (uses jscpd from pnpm install)
```

To release, bump the version in `package.json`, the pinned command above, and add a section to
`CHANGELOG.md` named after it (`test/version.test.js` fails until all three agree). Once CI passes
on `main`, the Release workflow tags `v<version>` and publishes that section as the release notes.
