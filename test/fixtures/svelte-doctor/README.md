# Svelte Doctor controls (#73)

Three components and a mount test, isolated from lint-kit's own dependencies so their versions
are pinned exactly. The evaluation they support is
[docs/svelte-doctor.md](../../../docs/svelte-doctor.md).

| File | What it is |
| --- | --- |
| `src/Control.svelte` | The control from #73: `$derived(count * 2)` over a prop, and an empty `onMount`. |
| `src/ControlAsDoctorSuggests.svelte` | The same component after Doctor's advice: `const doubled = count * 2`. |
| `src/MountOnce.svelte` | `onMount` handing its element to a callback that returns a cleanup. |
| `src/control.svelte.test.ts` | Mounts each one, changes the prop, and checks what renders. |

```sh
npm install
npm run doctor      # Doctor on Control.svelte: no-legacy-lifecycle (error), no-unnecessary-derived-dependency
npm run behavior    # 3 tests: the $derived follows the prop (2 -> 10), Doctor's const stays 2, onMount cleans up
```

`test/svelte-doctor-controls.test.js` runs lint-kit's installed `svelte-skills` config over the
same three components in the ordinary test suite.
