# Adding a rule

How a new check gets into lint-kit: which engine it belongs to, what has to be true before it is
written, and where its implementation, tests and explanation go so the next reader finds all three.
The commands to install and run the tests are in the README's [Develop](../README.md#develop)
section; this page names which test file covers what.

## Start from a gap, not an idea

A rule earns its place by catching something real that nothing already catches. Before writing
one:

1. **Find the problem in real code.** Name where it happened and what went wrong. A rule
   proposed from a style guide or a list of candidates
   ([agent-skills-rule-candidates.md](agent-skills-rule-candidates.md) is research, not a backlog)
   waits until it has an instance.
2. **Check what already covers it.** ruff, eslint-plugin-svelte, the Svelte compiler's own
   warnings, oxlint's built-in rules and the npm plugins `lint-kit check` already runs. If one of
   them reports it, wire that rule into a set instead of writing a second one: one problem gets
   one diagnostic. `slop-patterns/no-chained-type-assertions` is the precedent: anti-slop shipped
   the same rule, so lint-kit stopped wiring its own.
3. **Run the draft over a real repository** and read what it reports. Count the findings and
   sort them into real problems and legitimate code. If the legitimate ones cannot be told apart
   by syntax, the rule is not ready. A no-go with its numbers is a finished result: see
   [What was left out](../tools/oxlint/slop-patterns/README.md#what-was-left-out) for three rules
   that ended that way.

## Which engine

| The check needs | Engine | Lives in |
| --- | --- | --- |
| Svelte markup, runes or `.svelte` files | ESLint, through `svelte-eslint-parser` | `tools/eslint/<set>.mjs` |
| scope analysis, or an autofix | ESLint | `tools/eslint/<set>.mjs` |
| JavaScript / TypeScript syntax only, run fast over a large tree | an oxlint JS plugin | `tools/oxlint/<plugin>/rules/<rule>.ts` |
| one Python file at a time | a flake8 plugin (the `FAP` codes) | `tools/python/fastapi_rules.py` |
| a comparison with the branch's base (complexity, duplication, cycles) | `structure_check.py` | `tools/python/structure_check.py` |

Pick the narrowest engine that can see what the rule needs. Anything that must see Svelte markup
goes to ESLint even when the rest of the check would fit oxlint.

## The contract

Each new rule's doc section, and the PR that adds it, states:

- **The problem**: what goes wrong at runtime or in review, with the real instance that prompted
  it.
- **Overlap**: which existing rules were checked and why none of them reports this.
- **What it matches**: the exact syntax or identity, such as an imported name, a call shape or a
  file path. Matching by a variable's name alone is a guess.
- **Legitimate counterexamples**: the code that looks similar and must pass. Each one is a
  `valid` test, not a sentence in the doc.
- **The replacement**: the message says what to write instead. "Avoid X" is not a message.
- **Severity, and why**: which kind it is in [enforcement.md](enforcement.md), blocking, advisory
  or report-only. A rule with legitimate exceptions it cannot tell apart starts as advisory
  (`warn`), with its measured finding count in the doc.
- **What it charges a branch for**: an ESLint set takes `inspection`, so with `'branch'` a rule
  reports only on lines the branch added ([inspection.mjs](../tools/eslint/inspection.mjs)). A
  rule that must see the whole file says so, as `tailwind-patterns` does for the two ESLint core
  rules it configures.
- **Autofix**: only when the fixed code behaves the same, with an `output` test for every fixed
  shape. Otherwise no fix: a rewrite that changes behavior is worse than a report.

A finding and a failure to run are different results. A rule reports what it found; a check that
cannot run (a missing binary, an unresolvable base, an unreadable input) exits non-zero and never
prints a clean result. `gitleaks-check.mjs` exits 2, `structure_check.py` exits 2, and
`inspection.mjs` keeps every report it cannot place: a check that cannot tell must not pass.

## Where the three parts go

Keep a rule's implementation, tests and explanation where the rest of its set keeps them. A new
set follows the shape of an existing one; nothing needs moving to a folder per rule.

| Engine | Implementation | Explanation | Tests |
| --- | --- | --- | --- |
| ESLint | `tools/eslint/<set>.mjs` | a `## <rule>` section in `tools/eslint/<set>.md`, which `meta.docs.url` links to | `test/<set>.test.js` (RuleTester), and `test/docs.test.js` fails when the link and the section disagree |
| oxlint | `tools/oxlint/<plugin>/rules/<rule>.ts`, exported from `index.ts` | a section in `tools/oxlint/<plugin>/README.md` | `fixtures/<rule>/valid-*` and `invalid-*`, run through real oxlint by `test/slop-patterns.test.js` |
| flake8 | a check in `tools/python/fastapi_rules.py`, listed in its docstring | the README's [fastapi](../README.md#fastapi) section | `python/tests/test_rules.py` |
| structure | `tools/python/structure_check.py` | [structure.md](structure.md) | `python/tests/test_structure.py` |

A new set is also wired twice: into `init` (`bin/lint-kit.js`, covered by `test/init.test.js`)
and into `lint-kit check` (`bin/check.js`, covered by `test/check.test.js`). Adding a rule does
not change what is installed or run by default; turning a set on by default is its own decision.

## One rule, all the way through: `no-trivial-wrapper`

- **The problem**: a named function whose whole body forwards its own arguments to another
  function, a rename that reads as a place to look. SlopCodeBench measures it as waste.
- **Overlap**: not recorded when the rule was added, which is the one part of this contract it
  misses. A rule added now names the upstream rules it checked.
- **What it matches** and **counterexamples**: the
  [section](../tools/oxlint/slop-patterns/README.md#no-trivial-wrapper) lists what passes: a
  changed or added argument, a default value, an inline callback, a test double, and a SvelteKit
  parameter matcher in `src/params/<name>.ts`, which the framework requires.
- **Severity**: `warn`, because over a 7,200-file monorepo half of its 33 findings were
  deliberate getters and setters. `lint-kit check` runs it as an error on the branch's lines only.
- **The record**: #20 was a matcher reported by mistake. The fix added a test that proves a
  matcher in `src/params/` passes, while the same function in `src/params.ts` beside the folder
  is still reported.
- **Where**: [rules/no-trivial-wrapper.ts](../tools/oxlint/slop-patterns/rules/no-trivial-wrapper.ts),
  [fixtures/no-trivial-wrapper/](../tools/oxlint/slop-patterns/fixtures/no-trivial-wrapper/),
  and [test/slop-patterns.test.js](../test/slop-patterns.test.js), which runs real oxlint over the
  fixtures.

## Svelte rules

Svelte's reactivity is where a plausible rule most often turns out wrong, so a Svelte rule's
`valid` tests include the shapes below wherever its pattern could touch them.

- **A prop is reactive.** `const doubled = $derived(count * 2)` is correct when `count` comes
  from `$props()`: the value updates when the parent passes a new `count`. So is a value from
  `$state`, `$state.raw`, reactive state imported from a `.svelte.ts` module, and a function call
  whose reads cannot be seen. A missing local `$state` declaration proves nothing about
  reactivity. A rule that calls a derivation static has to prove it reads nothing reactive, and
  must leave alone whatever it cannot prove.
- **`onMount` is supported.** It is not legacy syntax, and neither is `onDestroy`. A one-time
  read on mount and a function that returns its own cleanup are both correct. A project that
  prefers `$effect` is stating a policy, and the rule's message must say so rather than call
  `onMount` invalid. `no-window-listener-in-effect` is the model: it reports
  `window.addEventListener` inside `onMount` or `$effect`, because `<svelte:window>` removes the
  listener for you, and leaves `onMount` itself and a listener on an element alone.
- **Compiling is not behavior.** For a rule about reactivity or lifecycle, a test that mounts the
  component, changes a prop and checks the result is the proof that its counterexamples really
  work. The Svelte compiler accepting the code is not.

[svelte-doctor.md](svelte-doctor.md) shows what happens without these: Svelte Doctor reports
both shapes as mistakes, and its suggested fix for the first one freezes the prop's first value.
