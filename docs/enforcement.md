# Enforcement policy

Every check `init` installs is one of three kinds. The kind decides whether a finding fails the
hook, what severity the rule carries, and how the message reads. The checks are deterministic
rules or a comparison with the base; none of them is a guarantee about code quality, and the
scoring output is a signal, not a gate.

## Blocking

A finding fails the commit or push.

| Check | Where | Fails with |
| --- | --- | --- |
| ESLint sets (`svelte-skills`, `untranslated-text`, `tailwind-patterns`, `error-handling`, `prose`, `vitest`), every rule at `error`, on the lines the branch added (quarantine exceptions below) | pre-commit (`eslint {staged_files}`) | ESLint exits 1 |
| flake8 FAP rules | pre-commit | flake8 exits 1 |
| ruff `FAST` / `ASYNC` | pre-commit | ruff exits 1 |
| `svelte-check --tsgo` (Svelte projects) | pre-push | svelte-check exits 1 |
| `pyright` (Python projects) | pre-push | pyright exits 1 |
| fallow `"error"` rules: dead code the branch introduced | pre-push (script) | `fallow audit` exits 1 |
| `structure_check.py`: a new / crossed complexity, new duplication, a new import cycle; a new / crossed nesting depth or NPath, each only when its `max-nesting` / `max-npath` is declared | pre-push | exits 1 |
| `check-quarantine-ledger.mjs`: a malformed, non-regular, undecodable or expired `test-quarantine.json` (when the `vitest` set is installed) | pre-push (script) | exits 1, or 2 when the Git root it needs cannot be resolved |
| `gitleaks-check.mjs --mode branch` (opt-in `secret-scanning` set) | pre-push (`node tools/security/gitleaks-check.mjs --base <branch>`) | exit 1: an introduced secret; exit 2: the check could not run |
| policy guard: an unapproved change to an enrolled checker configuration (opt-in) | pre-push (script) | the guard exits 1 |

Secret scanning is opt-in: like `prose`, a dependency never selects it, so a repository asks for
it with `--sets secret-scanning` and it stays off by default. Its local step is feedback only —
writing the hook installs no required check and changes no forge protection, so an introduced
secret is caught in CI only when CI is wired to run the command from a trusted revision, with a
trusted tool and config, and block on both exit `1` and exit `2`. The history audit (`--mode
history`) is remediation, not a gate, and is not wired to a hook.

The policy guard is opt-in: `init --sets policy-guard` installs its pre-push script, which reports
an unapproved change to an enrolled checker configuration. It is a script, not a file-filtered
command, so a deletion-only or docs-only push still runs it. That local hook is feedback, not
authorization. A required CI check runs the same command from a trusted ref and blocks exit `1`
and `2`; writing the hook installs no required check and no forge protection, and this repository
installs no CI protection. A manual template (`tools/policy/policy-guard-ci.yml`, copied but not
activated) runs the guard from one supported protected base branch — the template's `branches`
filter and `TRUSTED_BASE_BRANCH` name the same branch, and the helper refuses an event whose
action, base repository or base branch is not that trusted context — and reads the pull request
only as Git data. Its read-only token is bound to `GITHUB_SERVER_URL`/`GITHUB_REPOSITORY`, so a
foreign host, userinfo, query, fragment or other repository is refused before a credential exists.
The enforced check nevertheless depends on external protections — that protected base branch and
this exact workflow bound as a required check through a ruleset required-workflows entry or an
equivalent trusted source. A job name alone is not a unique check identity, so enforcement is not
claimed before those protections are present.

The structure check's limits are not guarded. `max-complexity`, `max-nesting` and `max-npath` live
in `[tool.structure-check]` of the adopter's `pyproject.toml`, which the policy guard does not
enroll (TOML adapters are deferred; see [support.md](support.md)). The guard does enroll
`tools/python/structure_check.py` itself, so the rules cannot change unnoticed, but a branch can
raise a limit in `pyproject.toml` and no automatic check notices: review a change to that table
the way you would review a change to the checker.

Blocking code checks normally charge only what the branch introduced. The structure tools compare
with the merge-base of the branch and its base, and fallow reports an inherited finding as
inherited; what the base already had never fails. The ESLint sets are narrowed the same way and
against the same base: `init` writes `inspection: 'branch'`, so a rule keeps a report only when the
range it points at meets a line the branch added ([inspection.mjs](../tools/eslint/inspection.mjs)).
The exceptions, all deliberate: `tailwind-patterns` writes two of ESLint's own rules
(`no-restricted-syntax`, `no-restricted-imports`) and those still see the whole file; a repository
that removes the setting gets whole-file linting; and a file git does not track yet is reported in
full, because a new file is all new. Each check has its own regression test: the ESLint
RuleTesters, `test/inspection.test.js` for the gate itself, `python/tests/test_structure.py`, and
the real-`oxlint` deletion test for the fallow script.

The opt-in quarantine lifecycle is another deliberate exception: the pre-push validator checks
**every ledger entry**, so an inherited expired or malformed entry fails even on a docs-only push.
The skip rule also reports an expired, moved or replaced quarantined call on an inherited line.
An inherited skip with no ledger entry remains baseline-exempt; adopting the set does not
automatically charge existing unquarantined debt. See [vitest.md](../tools/eslint/vitest.md).

## Advisory

Reported, but never fails a hook `init` installs.

| Check | Where | Why it does not gate |
| --- | --- | --- |
| fallow `"warn"` rules (`unused-exports`, `unused-types`, `duplicate-exports`, `unused-enum-members`, `unused-class-members`) | pre-push | a signal worth reading, with legitimate exceptions |
| `slop-patterns/no-trivial-wrapper` at `warn` | the repository's own oxlint config | a forwarding function can be required by a framework or mirror an interface; #20 is one such wrapper. `lint-kit check` runs it as an error, on the branch's lines only |
| `pnpm structure:brief` (`fallow review --brief`) | a script the reviewer runs | a "where to look" brief; it always exits 0 |
| `structure_check.py` nesting depth: a function the branch made deeper (`…: nesting 2 → 3, advisory`) | pre-push | with no `max-nesting` declared, depth is a number to read, not a limit; with one, a function already over it that got deeper is reported the same way, as cognitive complexity leaves it ungated |
| `structure_check.py` NPath, with `max-npath` declared: a function already over it whose path count grew | pre-push | gated like nesting. With no `max-npath`, NPath prints nothing in the hook: one more `if` doubles it, so a line per increase would print on half of all pushes |

Because the installed ESLint sets use `error`, a repository that downgrades one rule to `warn`
gets report-only behavior for it: ESLint exits 0 on warnings. `init` leaves that choice alone.

## Report-only

Never gates.

| Check | Where | Why |
| --- | --- | --- |
| `structure_check.py --report --base <branch>` (each changed function's measures, base to head, as markdown) | run by hand, or piped wherever the adopter wants it | a reviewer's view of the branch; it exits 0 whatever the numbers say, and the gate stays the hook |
| `structure_check.py --score` (scb-check verbosity, erosion, cognitive erosion; per-function nesting, NPath and exits) | run by hand | a benchmark signal for comparing two runs; it moves for reasons a diff cannot see, so it is deliberately not a pre-push step |

## False-positive limits

`slop-patterns` deliberately exempts the two shapes that are forwarding but required: a SvelteKit
parameter matcher in `src/params/<name>.ts` and a test double in a test file. `#20` is the record
of the first; `test/slop-patterns.test.js` covers both, plus the equivalent wrapper outside those
paths, which is still reported. The error-handling and tailwind sets carry their own valid
fixtures for the interface mirrors they leave alone.

The scoring output above is not a claim about the code: it is scb-check's composite, reported so
two runs can be compared with a published SlopCodeBench run. The cognitive measure the gate does
use is held to the pinned scorer by the differential test in
[docs/adr-0001-cognitive-measure.md](adr-0001-cognitive-measure.md).
