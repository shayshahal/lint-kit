/**
 * The #73 controls through lint-kit's installed Svelte configuration. Svelte Doctor reports the
 * first control twice (`onMount` as legacy, `$derived` over a prop as unnecessary); the mount test
 * beside the fixtures shows both are correct code. lint-kit must report neither, and must report
 * the component Doctor's advice produces, whose `const` captures the prop's first value only.
 * That diagnosis belongs to the Svelte compiler (`state_referenced_locally`), surfaced through
 * `svelte/valid-compile`, so lint-kit adds no rule of its own for it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { config } from '../tools/eslint/svelte-skills.mjs';
import { lint } from './helpers.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/svelte-doctor/src');
const diagnose = (name) => lint(fs.readFileSync(path.join(FIXTURES, name), 'utf8'), `src/${name}`, config());
const compilerCode = (message) => message.match(/svelte\.dev\/e\/([a-z0-9_]+)/)?.[1] ?? message;

test('the control Doctor reports twice is clean under svelte-skills', () => {
	assert.deepEqual(diagnose('Control.svelte'), []);
});

test('onMount with a returned cleanup is clean under svelte-skills', () => {
	assert.deepEqual(diagnose('MountOnce.svelte'), []);
});

test("the component Doctor's advice produces is reported by the compiler, through valid-compile", () => {
	const found = diagnose('ControlAsDoctorSuggests.svelte');
	assert.deepEqual(
		found.map((m) => [m.ruleId, compilerCode(m.message), m.line]),
		[['svelte/valid-compile', 'state_referenced_locally', 4]],
	);
});
