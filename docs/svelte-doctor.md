# Svelte Doctor: evaluated, not integrated

[Svelte Doctor](https://github.com/Pimatis/svelte-doctor) scans a Svelte project with 110 rules
(0.4.3) and a health score. #73 asked whether its rules, or the way it structures them, would add
anything to lint-kit. They would not: its two rules closest to lint-kit's Svelte work report
correct code, its own mistake is already caught by the Svelte compiler, and most of the rest
either duplicate checks lint-kit already runs or are source heuristics with no measurement behind
them. This page is the evidence, so the question does not need asking again.

## The controls

`svelte-doctor@0.4.3` (and 0.4.0, with the same result) on the #73 control, a component with a
prop, a `$derived` over it and an empty `onMount`. The components, a mount test and pinned
versions are in [test/fixtures/svelte-doctor](../test/fixtures/svelte-doctor/README.md):

```svelte
<script lang="ts">
  import { onMount } from 'svelte';
  let { count = 0 }: { count?: number } = $props();
  const doubled = $derived(count * 2);
  onMount(() => {});
</script>
<p>{doubled}</p>
```

| Doctor says | What happens (Svelte 5.59.2, mounted in jsdom) |
| --- | --- |
| `no-legacy-lifecycle`, **error**: "replace `onMount` … with `$effect()`" | `onMount` is supported Svelte 5 API. It runs once after mount, and the cleanup it returns runs on unmount. |
| `no-unnecessary-derived-dependency`: "`doubled` reads no reactive state — should be a plain `const`" | `count` is a prop. Changing it from 1 to 5 renders 2 then 10. With Doctor's `const`, it renders 2 then 2: the advice breaks the component. |

The broken version is already caught. Svelte's compiler warns `state_referenced_locally` ("This
reference only captures the initial value of `count`") on it, and lint-kit's `svelte-skills` set
fails it through `svelte/valid-compile`, while reporting nothing on the original.
`test/svelte-doctor-controls.test.js` holds lint-kit to exactly that: the compiler owns this
diagnosis, so lint-kit adds no rule for it.

## On a real codebase

The same version over JewelryX's two SvelteKit apps at `97af21eb5`, without their
`node_modules` (Doctor bundles its own compiler): admin is 791 files, 69 errors and 1,953
warnings in 40 s; B2B is 1,053 files, 43 errors and 1,979 warnings in 56 s. Both score 0 out of
100. 53 rules fired. A score is not a measurement of anything a reviewer can act on, so the rules
are what was read.

**Unreliable** (each checked finding by finding):

- `no-unnecessary-derived-dependency`, 137 findings: **all 137** read reactive input: 55 a prop,
  27 a `$state` variable (Doctor misses `$state.raw` and `$state<T>()`), 55 another `$derived`.
  Separately, of all 1,464 `$derived(…)` calls in the two apps, **none** provably reads nothing
  reactive, so a correct version of the rule would have found nothing either. That ends #74.
- `no-legacy-lifecycle`, 17 errors: all 17 are supported `onMount` or `onDestroy`. None is
  `beforeUpdate` / `afterUpdate`, the two that runes mode does replace.
- `prop-mutation`, 69 findings, 28 of them errors: the first 8 checked were all reads
  (`if (!product) return ''`, `$derived(!!certificateUrl)`) reported as reassignments.

**Already covered**, so a second report would only duplicate one:

| Doctor | Already reported by |
| --- | --- |
| `label-without-control`, `button-has-name`, `click-needs-keyboard`, `aria-hidden-focus`, `input-without-label` | the Svelte compiler's a11y warnings, through `svelte/valid-compile` |
| `i18n-untranslated-key` | `untranslated-text` |
| `i18n-missing-key` | `typecheck`: Paraglide's messages are generated functions, so calling one that does not exist is a type error svelte-check reports |
| `no-deep-nesting`, `component-complexity-score` | `structure`: fallow measures each function in a `.svelte` script (checked: a nested function in a component reports cyclomatic 9, cognitive 36) and gates it against the base |
| `unused-page-component`, `unused-css-selector` | fallow's dead-code rules |
| `no-console` | ESLint and oxlint's `no-console` |
| `no-unsafe-html` | `svelte/no-at-html-tags` |
| `no-secrets` | `secret-scanning` (Gitleaks) |

**Heuristics with no measurement**: `no-inline-event-handler` (938), `no-repeated-derived-allocation`
(490), `no-inline-object` (329), `component-render-cost`, `performance-budget`. Each guesses at a
runtime cost from the shape of the source. An inline arrow as an event handler is ordinary Svelte
5 and costs nothing measurable. A performance claim needs a measured page, which is a different
tool.

**Inconclusive**: `i18n-unused-key` (247 in admin; nothing in lint-kit reports a catalog key no
code uses), `no-giant-component` (component size, which fallow's per-function measures do not
score), the image rules (`prefer-modern-image-format`, `oversized-image-asset`) and the few
security and SvelteKit rules with one or two findings each. They are not wrong on their face,
but were not checked one by one. Unused message keys are the one lead worth a look; it is a
catalog check, not a Svelte rule, and would start from its own instance, as
[contributing.md](contributing.md) asks.

## Lifecycle mistakes (#75)

#75 asked for one recurring lifecycle mistake to build a rule for. Over the same two apps (14
`onMount`, 63 `$effect`), a scan for the two it named found no real instance:

- **A resource started in `onMount` / `$effect` with no cleanup returned**: one hit, a deliberate
  `setTimeout(…, 0)` documented as waiting one task for a modal to settle. It does not leak.
- **`onMount` copying a prop into state**, so the state stops following the prop: one hit, a false
  match. It restores a checkout form from `sessionStorage` once, which is intended.

The one lifecycle shape lint-kit does report, `no-window-listener-in-effect`, stays as it is. With
no recurring mistake to point to, a new lifecycle rule would be built for a problem this codebase
does not have.

## Conclusion

**Do not integrate.** No Doctor rule is adopted, its engine and score are not used, and nothing
is installed. What carries over is not code:

- The two counterexamples, a reactive prop in `$derived` and supported `onMount`, are now part
  of the Svelte guidance in [contributing.md](contributing.md#svelte-rules).
- The lesson that compiling is not proof of behavior is now a test.

Revisit only if a later Doctor release fixes the reactive-input analysis and reports something
the compiler and the sets above do not.
