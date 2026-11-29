import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkSets, pythonChecker, reasonlessSuppression, solutionOnly } from '../bin/check.js';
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
	const all = ['svelte-skills', 'tailwind-patterns', 'error-handling', 'type-safety', 'ai-shortcuts', 'integrity', 'typecheck', 'structure'];
	assert.deepEqual(checkSets({}, dir, projects), all);
	assert.deepEqual(checkSets({ skip: ['typecheck', 'structure'] }, dir, projects), all.slice(0, 6));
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

test("ESLint compiles .svelte files with the project's Svelte config", async () => {
	const component = '<script lang="ts">\n\tconst data = await Promise.resolve(1);\n</script>\n\n<p>{data}</p>\n';
	const files = {
		'package.json': JSON.stringify({ type: 'module', devDependencies: { svelte: '^5' } }),
		'src/lib/Async.svelte': component,
	};
	const bare = await check(repo('svelte-default', files), '--full', '--sets', 'svelte-skills');
	assert.match(bare.out, /experimental\.async/, 'without the config, top-level await does not compile');
	const dir = repo('svelte-config', {
		...files,
		'svelte.config.js': 'export default { compilerOptions: { experimental: { async: true } } };\n',
	});
	const { code, out } = await check(dir, '--full', '--sets', 'svelte-skills');
	assert.equal(code, 0, out);
});

test('generated files (*.gen.*) are not linted', async () => {
	const swallowed = 'export async function get() {\n\ttry {\n\t\treturn await fetch("/x");\n\t} catch (e) {\n\t\tconsole.error(e);\n\t}\n}\n';
	const dir = repo('generated', {
		'package.json': JSON.stringify({ devDependencies: { typescript: '^5' } }),
		'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext' } }),
		'src/client.gen.ts': `${swallowed}export function load() {\n\tget();\n}\n`,
	});
	const { code, out } = await check(dir, '--full', '--sets', 'error-handling,type-safety');
	assert.equal(code, 0, out);
});

test('a tsconfig.json with only references has nothing of its own to check', () => {
	const dir = path.join(TMP, 'solution');
	fs.mkdirSync(dir, { recursive: true });
	const write = (text) => fs.writeFileSync(path.join(dir, 'tsconfig.json'), text);
	write('{\n\t// the workspace\n\t"files": [],\n\t"references": [{ "path": "./packages/web" }],\n}\n');
	assert.equal(solutionOnly(dir), true);
	write('{ "files": [], "include": ["src"], "references": [{ "path": "./a" }] }');
	assert.equal(solutionOnly(dir), false);
	write('{ "compilerOptions": { "strict": true } }');
	assert.equal(solutionOnly(dir), false);
});

test('a Python project set up for mypy is checked with mypy, otherwise pyright', () => {
	const dir = path.join(TMP, 'python-checker');
	fs.mkdirSync(dir, { recursive: true });
	assert.equal(pythonChecker(dir, '[project]\nname = "x"\n'), 'pyright');
	assert.equal(pythonChecker(dir, '[tool.mypy]\nstrict = true\nplugins = ["pydantic.mypy"]\n'), 'mypy');
	assert.equal(pythonChecker(dir, '[tool.mypy]\nstrict = true\n\n[tool.pyright]\nstrict = ["app"]\n'), 'pyright');
	fs.writeFileSync(path.join(dir, 'mypy.ini'), '[mypy]\nstrict = True\n');
	assert.equal(pythonChecker(dir, '[project]\nname = "x"\n'), 'mypy');
});

test('a branch whose diff passes 1 MB is still held to its own lines', async () => {
	const dir = repo('big-diff', SVELTE);
	git(dir, 'checkout', '-q', '-b', 'feature');
	const big = Array.from({ length: 40_000 }, (_, i) => `line ${i} of a generated file`).join('\n');
	commit(dir, { 'data/big.txt': big, 'src/lib/New.svelte': '<script lang="ts">\n\texport let added: string;\n</script>\n\n<p>{added}</p>\n' }, 'feature');
	const { out } = await check(dir, '--base', 'main', '--sets', 'svelte-skills');
	assert.match(out, /New\.svelte/);
	assert.doesNotMatch(out, /Name\.svelte/, 'the base-only finding stays out: the diff was read, not dropped');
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

test('slop-patterns, named, runs oxlint with only its plugin, and its findings are errors', async () => {
	const dir = repo('slop', {
		'package.json': JSON.stringify({ devDependencies: { typescript: '^5' } }),
		// `debugger` is an oxlint correctness rule: with only the plugin on, it is not reported
		'src/wrap.ts': 'export function wrap(a: number) {\n\treturn Math.abs(a);\n}\ndebugger;\n',
	});
	const { code, out } = await check(dir, '--sets', 'slop-patterns');
	assert.equal(code, 1, out);
	assert.match(out, /src\/wrap\.ts:1:\d+ {2}error .* slop-patterns\(no-trivial-wrapper\)/);
	assert.doesNotMatch(out, /debugger/);
	assert.match(out, /✖ oxlint \(slop-patterns\) · \.\s+1 errors/);
});

const TYPED = {
	'package.json': JSON.stringify({ devDependencies: { typescript: '^5' } }),
	'tsconfig.json': JSON.stringify({
		compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' },
		include: ['src'],
	}),
	'src/old.ts': 'async function load() {\n\treturn 1;\n}\nload();\n',
};

test('type-safety finds what the types show, and a directive that suppresses nothing', async () => {
	const dir = repo('typed', {
		...TYPED,
		'src/more.ts': [
			'export function fail(): never {',
			"\tthrow 'not an error';",
			'}',
			'// oxlint-disable-next-line typescript/no-floating-promises -- nothing to suppress here',
			'export const one = 1;',
			'// eslint-disable-next-line no-console -- a rule this run does not check',
			'export const two = 2;',
			'debugger;',
			'',
		].join('\n'),
	});
	const { code, out } = await check(dir, '--full', '--sets', 'type-safety');
	assert.equal(code, 1, out);
	assert.match(out, /src\/old\.ts:4:1 {2}error .* typescript\(no-floating-promises\)/);
	assert.match(out, /src\/more\.ts:2:\d+ {2}error .* typescript\(only-throw-error\)/);
	assert.match(out, /src\/more\.ts:4:1 {2}error {2}Unused oxlint-disable directive/);
	assert.doesNotMatch(out, /src\/more\.ts:6:/);
	assert.doesNotMatch(out, /debugger/);
});

test('oxlint sets report only what the branch added, unless --full', async () => {
	const dir = repo('typed-branch', TYPED);
	git(dir, 'checkout', '-q', '-b', 'feature');
	commit(dir, { 'src/new.ts': 'async function save() {\n\treturn 2;\n}\nsave();\n' }, 'feature');
	const branch = await check(dir, '--base', 'main', '--sets', 'type-safety');
	assert.equal(branch.code, 1);
	assert.match(branch.out, /src\/new\.ts:4:1/);
	assert.doesNotMatch(branch.out, /src\/old\.ts/);
	const full = await check(dir, '--full', '--sets', 'type-safety');
	assert.match(full.out, /src\/old\.ts:4:1/);
});

test('type-safety needs a tsconfig.json', async () => {
	const dir = repo('untyped', { 'package.json': TYPED['package.json'], 'src/a.ts': 'export const a = 1;\n' });
	const { code, out } = await check(dir, '--sets', 'type-safety');
	assert.equal(code, 1);
	assert.match(out, /– oxlint \(type-safety\) · \.\s+no tsconfig\.json/);
});

test('an unused ESLint directive is reported when it names a rule that ran', async () => {
	const dir = repo('directives', {
		'package.json': JSON.stringify({ devDependencies: { typescript: '^5' } }),
		'src/lib/a.ts': [
			'// eslint-disable-next-line error-handling/no-swallowed-catch',
			'export const one = 1;',
			'// eslint-disable-next-line no-console, vitest/expect-expect',
			'export const two = 2;',
			'',
		].join('\n'),
	});
	const { code, out } = await check(dir, '--full', '--sets', 'error-handling');
	assert.equal(code, 1, out);
	assert.match(out, /1:1 +error +Unused eslint-disable directive \(no problems were reported from 'error-handling\/no-swallowed-catch'\)/);
	assert.doesNotMatch(out, /no-console|expect-expect/);
});

test('test-honesty and ai-shortcuts report tests that prove nothing and code that only looks finished', async () => {
	const dir = repo('shortcuts', {
		'package.json': JSON.stringify({ devDependencies: { vitest: '^4' } }),
		'src/a.test.js': [
			"import { test, expect } from 'vitest';",
			"test('waits', async () => {",
			'\tawait new Promise((r) => setTimeout(r, 200));',
			'\texpect(true).toBe(true);',
			'});',
			"test('nothing', () => {});",
			'',
		].join('\n'),
		'src/x.js': [
			'export function todo() {',
			"\tthrow new Error('Not implemented');",
			'}',
			"export const secret = process.env.JWT_SECRET || 'secret';",
			'',
		].join('\n'),
	});
	const { code, out } = await check(dir, '--full', '--sets', 'test-honesty,ai-shortcuts');
	assert.equal(code, 1, out);
	for (const rule of [
		'landmines\\(no-fixed-sleep\\)',
		'ai-guard\\(no-tautological-assertion\\)',
		'ai-guard\\(no-assertionless-test\\)',
		'ai-guard\\(no-placeholder-implementation\\)',
		'ai-guard\\(no-silent-fallback\\)',
	])
		assert.match(out, new RegExp(rule));
});

test('a suppression needs a reason: ESLint and oxlint after ` -- `, noqa after a dash', () => {
	assert.equal(reasonlessSuppression('// eslint-disable-next-line no-console', false), 'eslint-disable-next-line no-console');
	assert.equal(reasonlessSuppression('x(); // oxlint-disable-line no-debugger', false), 'oxlint-disable-line no-debugger');
	assert.equal(reasonlessSuppression('/* eslint-disable */', false), 'eslint-disable');
	assert.equal(reasonlessSuppression('<!-- eslint-disable-next-line svelte/x -->', false), 'eslint-disable-next-line svelte/x');
	assert.equal(reasonlessSuppression('// eslint-disable-next-line no-console -- the CLI prints', false), null);
	assert.equal(reasonlessSuppression('/* eslint-disable no-var -- generated */', false), null);
	assert.equal(reasonlessSuppression("const s = 'eslint-disable';", false), null);
	assert.equal(reasonlessSuppression('import os  # noqa: F401', true), '# noqa: F401');
	assert.equal(reasonlessSuppression('x = 1  # noqa', true), '# noqa');
	assert.equal(reasonlessSuppression('time.sleep(1)  # noqa: FAP001 — a CLI, not a route', true), null);
	assert.equal(reasonlessSuppression('time.sleep(1)  # noqa: FAP001 -- a CLI, not a route', true), null);
	assert.equal(reasonlessSuppression('Suppress one line with `# noqa: FAP0xx — <reason>`', true), null);
});

test('integrity fails a branch that skips a test or adds a suppression without a reason', async () => {
	const dir = repo('integrity', {
		'package.json': JSON.stringify({ devDependencies: { vitest: '^4' } }),
		'src/a.test.js': "import { test, expect } from 'vitest';\ntest('a', () => {\n\texpect(Math.abs(-1)).toBe(1);\n});\n",
		'src/x.js': 'export const one = 1;\n',
	});
	git(dir, 'checkout', '-q', '-b', 'feature');
	commit(
		dir,
		{
			'src/a.test.js': "import { test, expect } from 'vitest';\ntest.skip('a', () => {\n\texpect(Math.abs(-1)).toBe(1);\n});\n",
			'src/x.js': [
				'// oxlint-disable-next-line no-debugger',
				'export const one = 1;',
				'// eslint-disable-next-line no-console -- printed on purpose',
				'export const two = 2;',
				'',
			].join('\n'),
		},
		'feature',
	);
	const { code, out } = await check(dir, '--base', 'main', '--sets', 'integrity');
	assert.equal(code, 1, out);
	assert.match(out, /✖ integrity \(ai-guard\) · \.\s+exit 1/);
	assert.match(out, /src\/x\.js:1 {2}oxlint-disable-next-line no-debugger/);
	assert.doesNotMatch(out, /src\/x\.js:3/);
	assert.match(out, /✖ integrity \(suppressions\) · \.\s+1 without a reason/);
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
