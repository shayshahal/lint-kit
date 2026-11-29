---
name: lint-kit-check
description: Make a repository pass `lint-kit check`. Use when the check fails on a branch, or when cleaning up the findings a repository had before it adopted lint-kit.
---

# Pass lint-kit check

`lint-kit check` runs lint-kit's sets on the repository and ends with a summary: `✔` passed, `✖`
failed, `–` could not run. Every finding is an error. By default it reports only the lines the
branch added since its base; `--full` reports every line. Its options are in lint-kit's README,
under "Check a repository".

Two branches:

- **A branch fails the check**: fix what the branch added. Start at [Fix a branch](#fix-a-branch).
- **Cleaning up what was already there**: start at [Clean up a repository](#clean-up-a-repository).

## Fix a branch

1. Run `lint-kit check`. If it says the base does not resolve, run it again with
   `--base <branch this one merges into>`.
2. Fix each finding. Every line ends with the rule that made it:
   - An ESLint rule (`svelte-skills/…`, `error-handling/…`, `tailwind-patterns/…`): its message
     says what to write instead; the rule's section in lint-kit's `tools/eslint/<set>.md` has the
     reason and an example.
   - An oxlint rule (`typescript(no-floating-promises)`, `slop-patterns(…)`): its message and help
     say what is wrong; the rule's page is `https://oxc.rs/docs/guide/usage/linter/rules/<plugin>/<rule>`.
   - `unused-directive`, or `Unused eslint-disable directive`: the comment suppresses nothing.
     Delete it.
   - A tool's own output (fallow, structure_check.py, flake8 FAP, pyright, svelte-check, ai-guard
     integrity): read it above the summary, under its `━━` header.
   - An `ai-guard integrity` finding (a skipped or deleted test, a downgraded config, a removed CI
     step): restore the check. When the person confirms the change is intended, record it with
     the `ai-guard integrity --accept <#fingerprint>` the output prints.
3. When a finding is wrong about this code, suppress that one line and say why, naming the rule:
   `// eslint-disable-next-line error-handling/no-swallowed-catch -- the caller shows the error`
   (`# noqa: FAP001 — reason` in Python). A suppression that names no rule is not one the check
   counts.
4. A `–` line for a set you named in `--sets` fails the run; its note says what is missing (no
   `uv`, no `node_modules`, no `tsconfig.json`). Provide it, or leave that set out.

Done when `lint-kit check` exits 0.

## Clean up a repository

Findings that predate the branch never fail `lint-kit check`; this is for paying them down, one
rule at a time, so each commit is one reviewable decision.

1. List the work: `lint-kit check --full`, and count the findings per rule from the rule names at
   the end of each line.
2. Take one rule. Fix every finding of it, run `lint-kit check --full --sets <its set>`, and see
   that rule gone from the output. Run the project's tests and type check when a fix changes
   behaviour or types.
3. Commit the fixes for that rule alone, the rule named in the message.
4. A rule whose findings are right by the project's design stays as it is: tell the person which
   rule, how many findings, and one example, rather than suppressing them one by one.
5. Repeat from step 2 for the next rule. Open one pull request with all the rule commits.

Done when every rule from step 1 has a commit or a reason reported to the person.
