import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkSets } from '../bin/check.js';
import { findProjects, main } from '../bin/lint-kit.js';

// Outside this repository: `check` brings its own rules and parsers, and must not need the
// repository it checks to resolve anything.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-kit-check-test-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const UV = !spawnSync('uv', ['--version'], { stdio: 'ignore' }).error;

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });

/** A git repository on `main` with `files` committed. */
function repo(name, files) {
	const dir = path.join(TMP, name);
	fs.mkdirSync(dir, { recursive: true });
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'config', 'user.email', 'test@example.com');
	git(dir, 'config', 'user.name', 'test');
	git(dir, 'config', 'core.autocrlf', 'false');
	commit(dir, files, 'base');
	return dir;
}

function commit(dir, files, message) {
	for (const [rel, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), text);
	}
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', message);
}

/** Run `lint-kit check` in `dir`; its exit code and what it printed itself (not its tools). */
async function check(dir, ...args) {
	const log = console.log;
	const lines = [];
	console.log = (msg) => lines.push(String(msg));
	try {
		const code = await main(['check', '--cwd', dir, ...args]);
		return { code, out: lines.join('\n') };
	} finally {
		console.log = log;
	}
}

/** Every path git sees in `dir`, ignored ones too: what a run must leave as it found it. */
const state = (dir) => git(dir, 'status', '--porcelain', '--ignored', '--untracked-files=all');

const SVELTE = {
	'package.json': JSON.stringify({ devDependencies: { svelte: '^5', tailwindcss: '^4', typescript: '^5' } }),
	'src/lib/Name.svelte': '<script lang="ts">\n\texport let name: string;\n</script>\n\n<p class="h-screen">{name}</p>\n',
};

test('the sets come from the dependencies; --sets names them and --skip leaves some out', () => {
	const dir = repo('sets', SVELTE);
	const projects = findProjects(dir);
	assert.deepEqual(checkSets({}, dir, projects), ['svelte-skills', 'tailwind-patterns', 'error-handling', 'typecheck', 'structure']);
	assert.deepEqual(checkSets({ skip: ['typecheck', 'structure'] }, dir, projects), ['svelte-skills', 'tailwind-patterns', 'error-handling']);
	assert.deepEqual(checkSets({ sets: ['prose', 'svelte-skills'], skip: ['svelte-skills'] }, dir, projects), ['prose']);
});

test('the ESLint sets run without init, report with their rule names, and write nothing', async () => {
	const dir = repo('eslint', SVELTE);
	const before = state(dir);
	const { code, out } = await check(dir, '--full', '--sets', 'svelte-skills,tailwind-patterns');
	assert.equal(code, 1);
	assert.match(out, /svelte-skills\/no-legacy-syntax/);
	assert.match(out, /tailwind-patterns\/viewport-vh/);
	assert.match(out, /✖ eslint \(svelte-skills, tailwind-patterns\) · \.\s+2 errors/);
	assert.equal(state(dir), before);
	assert.equal(fs.existsSync(path.join(dir, 'tools')), false);
	assert.equal(fs.existsSync(path.join(dir, 'eslint.config.js')), false);
});

test("a project's own ESLint config is not read: only lint-kit's rules report", async () => {
	const dir = repo('own-config', {
		...SVELTE,
		// a config that would fail to load here (the plugin is not installed) and a rule of its own
		'eslint.config.js': "import missing from 'eslint-plugin-not-installed';\nexport default [missing];\n",
		'src/lib/ok.ts': '// eslint-disable-next-line no-console -- a directive for a rule check does not run\nexport const ok = 1;\n',
	});
	const { code, out } = await check(dir, '--full', '--sets', 'error-handling');
	assert.equal(code, 0, out);
	assert.doesNotMatch(out, /Unused eslint-disable/);
});

test('by default only what the branch added is reported', async () => {
	const dir = repo('branch', SVELTE);
	git(dir, 'checkout', '-q', '-b', 'feature');
	commit(dir, { 'src/lib/New.svelte': '<script lang="ts">\n\texport let added: string;\n</script>\n\n<p>{added}</p>\n' }, 'feature');
	const { code, out } = await check(dir, '--base', 'main', '--sets', 'svelte-skills');
	assert.equal(code, 1);
	assert.match(out, /New\.svelte/);
	assert.doesNotMatch(out, /Name\.svelte/);
	const full = await check(dir, '--full', '--sets', 'svelte-skills');
	assert.match(full.out, /Name\.svelte/);
});

test('a clean project passes', async () => {
	const dir = repo('clean', {
		'package.json': JSON.stringify({ devDependencies: { svelte: '^5' } }),
		'src/lib/Name.svelte': '<script lang="ts">\n\tlet { name }: { name: string } = $props();\n</script>\n\n<p>{name}</p>\n',
	});
	const { code, out } = await check(dir, '--full', '--sets', 'svelte-skills,error-handling');
	assert.equal(code, 0, out);
	assert.match(out, /all passed/);
});

test('a set named in --sets that no project fits fails, rather than passing unchecked', async () => {
	const dir = repo('unfit', SVELTE);
	const { code, out } = await check(dir, '--full', '--sets', 'vitest');
	assert.equal(code, 1);
	assert.match(out, /– vitest · \.\s+no project fits it/);
});

test('the branch checks fail when the base does not resolve', async () => {
	const dir = repo('no-base', SVELTE);
	const { code, out } = await check(dir, '--sets', 'structure');
	assert.equal(code, 1);
	assert.match(out, /does not resolve here/);
	assert.match(out, /✖ structure · \.\s+no base to compare with/);
});

test('slop-patterns, named, runs oxlint with only its plugin and warns without failing', async () => {
	const dir = repo('slop', {
		'package.json': JSON.stringify({ devDependencies: { typescript: '^5' } }),
		// `debugger` is an oxlint correctness rule: with only the plugin on, it is not reported
		'src/wrap.ts': 'export function wrap(a: number) {\n\treturn Math.abs(a);\n}\ndebugger;\n',
	});
	const { code, out } = await check(dir, '--sets', 'slop-patterns');
	assert.equal(code, 0, out);
	assert.match(out, /✔ slop-patterns · \./);
});

test('fastapi: FAP finds the app package without [tool.fastapi-rules]', { skip: !UV && 'uv is not installed' }, async () => {
	const dir = repo('fastapi', {
		'pyproject.toml': '[project]\nname = "svc"\nversion = "0"\ndependencies = ["fastapi"]\n',
		'service/main.py':
			'import time\n\nfrom fastapi import FastAPI\n\napp = FastAPI()\n\n\n@app.get("/")\nasync def root() -> dict[str, bool]:\n    time.sleep(1)\n    return {"ok": True}\n',
	});
	const before = state(dir);
	const { code, out } = await check(dir, '--sets', 'fastapi');
	assert.equal(code, 1);
	// FAP001 and ruff's ASYNC251 both see time.sleep; the summary says which tool failed
	assert.match(out, /✖ fastapi \(FAP\) · \.\s+exit 1/);
	assert.match(out, /✖ fastapi \(ruff FAST, ASYNC\) · \.\s+exit 1/);
	assert.equal(state(dir), before);
});
