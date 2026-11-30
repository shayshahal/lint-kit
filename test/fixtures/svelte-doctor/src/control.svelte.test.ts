import { flushSync, mount, unmount } from 'svelte';
import { expect, test } from 'vitest';
import Control from './Control.svelte';
import ControlAsDoctorSuggests from './ControlAsDoctorSuggests.svelte';
import MountOnce from './MountOnce.svelte';

function render(component: typeof Control) {
  const props = $state({ count: 1 });
  const target = document.createElement('div');
  const instance = mount(component, { target, props });
  flushSync();
  const before = target.textContent;
  props.count = 5;
  flushSync();
  const after = target.textContent;
  unmount(instance);
  return { before, after };
}

test('$derived(count * 2) over a prop follows the prop', () => {
  expect(render(Control)).toEqual({ before: '2', after: '10' });
});

test("Doctor's suggested plain const freezes the first value", () => {
  expect(render(ControlAsDoctorSuggests)).toEqual({ before: '2', after: '2' });
});

test('onMount runs once after mount and its returned cleanup runs on unmount', () => {
  const calls: string[] = [];
  const target = document.createElement('div');
  const instance = mount(MountOnce, {
    target,
    props: {
      onready: (node: HTMLElement) => {
        calls.push(`mounted ${node.textContent}`);
        return () => calls.push('cleaned up');
      },
    },
  });
  flushSync();
  expect(calls).toEqual(['mounted ready']);
  unmount(instance);
  expect(calls).toEqual(['mounted ready', 'cleaned up']);
});
