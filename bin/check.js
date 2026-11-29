/**
 * lint-kit check: run the checks lint-kit knows on a repository, in one command, from lint-kit's
 * own copy of the rules and tools. It needs no `init` and writes nothing to the repository but
 * the `.svelte-kit/` that `svelte-kit sync` generates before svelte-check.
 *
 *   lint-kit check [--sets a,b] [--skip a,b] [--base <branch>] [--full] [--cwd <dir>]
 *
 * The sets are the ones `init` installs, chosen the same way: from each project's dependencies,
 * plus the opt-in sets the repository already installed; and the sets only `check` runs
 * (type-safety, test-honesty, ai-shortcuts, integrity). `--sets` names them instead, `--skip`
 * leaves some out. Each runs in each project it fits:
 *
 *   ESLint sets      ESLint with only lint-kit's rules, on the files git knows (tracked or not
 *                    ignored), with the options `init` writes. A project's own ESLint config is
 *                    not read: this checks lint-kit's rules, not the project's.
 *   slop-patterns    oxlint with only the slop-patterns plugin.
 *   type-safety      oxlint's type-aware rules for unhandled promises, thrown non-errors,
 *                    non-exhaustive switches and @ts-ignore, through tsrs; needs a tsconfig.json.
 *                    In a project that depends on TypeScript.
 *   test-honesty     oxlint with landmines' and ai-guard's rules for tests that sleep, poll, retry
 *                    or assert nothing real. In a project with a test runner.
 *   ai-shortcuts     oxlint with ai-guard's and landmines' rules for placeholders, test-runner
 *                    shortcuts, silent fallbacks and undeclared imports. In every JS project.
 *   fastapi          flake8 with the FAP plugin, ruff's FAST and ASYNC rules, and check-deps when
 *                    the project classifies its dependencies ([tool.fastapi-rules]). Needs uv.
 *   typecheck        svelte-check (the project's, else lint-kit's), which needs the project's
 *                    node_modules, except where tsconfig.json only lists references; pyright
 *                    through uv, or mypy when the project configures mypy and not pyright, in a
 *                    throwaway environment with the project's dependencies (from uv.lock when
 *                    there is one).
 *
 * ESLint reads each Svelte project's own config (vite.config or svelte.config), so compiler
 * options such as `experimental.async` apply. Generated files (`*.gen.*`) are not linted.
 *   structure        fallow audit and structure_check.py against the base.
 *   secret-scanning  gitleaks-check.mjs against the base (needs the pinned Gitleaks on PATH).
 *   policy-guard     policy-guard.mjs, when the repository has a lint-kit.policy.json.
 *   integrity        ai-guard integrity against the base, and the suppressions the branch adds
 *                    without a reason.
 *
 * Every lint finding is an error, and like the hooks `init` wires, only what the branch changed
 * since its base is reported (`inspection: 'branch'`, which the oxlint sets are held to as well);
 * `--full` reports every line. A disable directive that names a rule this run checks and
 * suppresses nothing is a finding too. Exit 0 when every check passed, 1 when one failed, or a
 * check named in --sets could not run.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	ESLINT_FOR,
	FASTAPI_TABLE,
	OPT_IN,
	OXLINT_FOR,
	POLICY_MANIFEST,
	RELATIVE_WORKTREES_OFF,
	RUFF_RULES,
	SETS,
	TSGO,
	fallowConfig,
	fallowRoots,
	findApp,
	findBase,
	findProjects,
	gitRoot,
	installed,
	isFastapi,
	lefthookFile,
	posix,
	pythonScope,
	read,
	shellArgs,
	where,
} from './lint-kit.js';

/** This checkout: the rules and tools run from here, not from a copy in the repository. */
const SELF = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
/**
 * A dependency's folder, wherever the package manager put it (npx hoists them above SELF). Found
 * by Node's own search path rather than resolving `<name>/package.json`, which a package's
 * `exports` may not allow.
 */
function dependency(name) {
	for (const dir of require.resolve.paths(name) ?? []) {
		const candidate = path.join(dir, name);
		if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
	}
	throw new Error(`lint-kit's dependency ${name} is not installed`);
}

const say = (msg) => console.log(msg);

/** The branch gate the ESLint sets share, which also holds oxlint's and ESLint's other reports to
 * the branch's lines. */
const inspectionUrl = pathToFileURL(path.join(SELF, 'tools', 'eslint', 'inspection.mjs')).href;

/** The options `init` writes into eslint.rules.js for each set, so both run the same rules. */
const ESLINT_OPTIONS = {
	'svelte-skills': {},
	'untranslated-text': {},
	'tailwind-patterns': { uiFiles: ['src/lib/components/ui/**'], darkMode: false },
	'error-handling': {},
	prose: {},
	// The maintained plugin resolves from lint-kit's own dependencies.
	vitest: { from: import.meta.url },
};

/** What ESLint and oxlint never read, beside what git ignores. */
const BUILD_DIRS = ['build/', 'dist/', '.svelte-kit/', 'node_modules/', 'coverage/'];
/** Generated sources (`client.gen.ts` from openapi-ts, `routeTree.gen.ts`): fixed in their generator. */
const GENERATED = ['**/*.gen.*'];
const SOURCE = /\.(?:[cm]?[jt]s|svelte)$/;

// ── choosing ────────────────────────────────────────────────────────────────────

/**
 * The sets to run: --sets, else the ones a dependency calls for, plus the opt-in sets the
 * repository already installed; less --skip.
 */
export function checkSets(args, repo, projects) {
	const skip = new Set(args.skip ?? []);
	if (args.sets) return args.sets.filter((s) => !skip.has(s));
	const had = installed(repo, projects);
	const anyDep = (dep) => projects.js.some((p) => dep in p.deps);
	const fastapi = projects.py.some(isFastapi);
	const on = {
		...Object.fromEntries(
			Object.keys(ESLINT_FOR).map((s) => [s, had.eslint(s) || (!OPT_IN.has(s) && projects.js.some((p) => ESLINT_FOR[s](p.deps)))]),
		),
		...Object.fromEntries(Object.keys(OXLINT_FOR).map((s) => [s, had.oxlint(s) || projects.js.some((p) => OXLINT_FOR[s](p.deps))])),
		'type-safety': anyDep('typescript'),
		'test-honesty': projects.js.some((p) => OXLINT_SETS['test-honesty'].fits(p)),
		'ai-shortcuts': projects.js.length > 0,
		// Only in a git repository: it reads what the branch changed.
		integrity: gitRoot(repo) !== null,
		fastapi,
		typecheck: had.typecheck || anyDep('svelte') || fastapi,
		structure: had.structure || anyDep('svelte') || anyDep('typescript') || fastapi,
		'secret-scanning': had.secretScanning,
		'policy-guard': had.policyGuard,
	};
	return Object.keys(SETS).filter((s) => on[s] && !skip.has(s));
}

// ── running ─────────────────────────────────────────────────────────────────────

/**
 * Run a command with its output on the terminal: its exit code, 1 when a signal ended it, or null
 * when it did not start.
 */
function exec(cmd, argv, { cwd, env = {}, shell = false } = {}) {
	say(`$ ${[cmd, ...shellArgs(argv, true)].join(' ')}`);
	const done = spawnSync(cmd, shell ? shellArgs(argv, true) : argv, {
		cwd,
		env: { ...process.env, ...env },
		stdio: 'inherit',
		shell,
	});
	return done.error ? null : (done.status ?? 1);
}

/** A project's own dev dependency binary, through its package manager (a .cmd on Windows). */
const execProject = (project, args) => {
	const [cmd, ...pre] = project.exec.split(' ');
	return exec(cmd, [...pre, ...args], { cwd: project.dir, shell: process.platform === 'win32' });
};

/** Whether `cmd --version` runs. */
function available(cmd) {
	const done = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
	return !done.error && done.status === 0;
}

/** A temporary folder for the configs a run passes to the tools, removed at the end. */
function scratch() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'lint-kit-check-'));
}

/** The other projects inside `project`'s folder, which it must not lint a second time. */
function nested(project, all) {
	return all
		.filter((o) => o !== project && o.dir !== project.dir && !path.relative(project.dir, o.dir).startsWith('..'))
		.map((o) => posix(path.relative(project.dir, o.dir)));
}

/** The source files git knows under `dir` (tracked, or untracked and not ignored), or null. */
function gitFiles(dir, skip) {
	const done = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
		cwd: dir,
		encoding: 'utf8',
		maxBuffer: 1 << 28,
	});
	if (done.error || done.status !== 0) return null;
	const inside = (file, folder) => file === folder || file.startsWith(`${folder}/`);
	return [...new Set(done.stdout.split('\0'))]
		.filter((f) => SOURCE.test(f) && !skip.some((s) => inside(f, s)))
		.filter((f) => fs.existsSync(path.join(dir, f)));
}

/**
 * A line of the summary: `set` is the set it belongs to (what --sets names), `label` what ran.
 * A label of the form `set (tool)` names the set itself.
 */
const result = (label, project, status, note = '') => ({
	set: label.replace(/ \(.*$/, ''),
	label,
	where: project ? where(project) : '.',
	status,
	note,
});
const fromCode = (label, project, code, failNote = `exit ${code}`) =>
	code === 0
		? result(label, project, 'pass')
		: code === null
			? result(label, project, 'skip', 'did not start')
			: result(label, project, 'fail', failNote);

const header = (title) => say(`\n━━ ${title}`);

// ── ESLint ──────────────────────────────────────────────────────────────────────

const SVELTE_FILES = ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'];

/**
 * The project's Svelte config, from vite.config or svelte.config as svelte-check finds it, so the
 * parser compiles with the project's compiler options (`experimental.async`, runes). Undefined when
 * there is none, or it does not load (the project's dependencies are not installed): Svelte's
 * defaults then, which the output says.
 */
async function projectSvelteConfig(project) {
	const { loadConfig } = await import('@sveltejs/load-config');
	const loaded = await loadConfig(project.dir, { traverse: false }).catch((error) => ({ error }));
	if (loaded && 'config' in loaded) return loaded.config;
	if (loaded?.error) {
		const why = loaded.error instanceof Error ? loaded.error.message : String(loaded.error);
		say(`the project's Svelte config did not load (${why.split('\n')[0]}): Svelte's default compiler options apply`);
	}
	return undefined;
}

/** The parser setup init writes for a new project, without the Svelte plugin's own rules. */
async function parserSetup() {
	const svelte = (await import('eslint-plugin-svelte')).default;
	const tsParser = (await import('@typescript-eslint/parser')).default;
	return [
		...svelte.configs.base,
		{
			files: SVELTE_FILES,
			languageOptions: { parserOptions: { parser: tsParser, extraFileExtensions: ['.svelte'] } },
		},
		{
			files: ['**/*.{js,mjs,cjs,ts,mts,cts}'],
			ignores: ['**/*.svelte.ts', '**/*.svelte.js'],
			languageOptions: { parser: tsParser },
		},
		// A directive that suppresses nothing is an error; `ownMessages` keeps those that name a
		// rule this run checks, since the project's directives for its other rules all look unused.
		{ linterOptions: { reportUnusedDisableDirectives: 'error' } },
	];
}

const UNUSED_DIRECTIVE = /^Unused eslint-disable directive \(no problems were reported from '([^']+)'\)/;

/**
 * A result with only this run's messages: an unused directive when it names a rule that ran (a
 * blanket one, or one for the project's other rules, is not this run's to judge), on a line the
 * branch added when `state` is given; and no "Definition for rule not found" for a plugin the
 * project loads and this run does not. The counts follow.
 */
function ownMessages(result, ran, state, onBranch) {
	const messages = result.messages.filter((m) => {
		// A directive naming a plugin the project loads and this run does not: not a finding here.
		if (m.ruleId !== null && m.message.startsWith(`Definition for rule '${m.ruleId}' was not found`)) return ran.has(m.ruleId);
		if (m.ruleId !== null || !/^Unused eslint-(?:disable|enable) directive/.test(m.message)) return true;
		const rule = UNUSED_DIRECTIVE.exec(m.message)?.[1];
		return rule !== undefined && ran.has(rule) && onBranch(state, result.filePath, m.line, m.endLine ?? m.line);
	});
	const count = (severity, fixable) => messages.filter((m) => m.severity === severity && (!fixable || m.fix)).length;
	return {
		...result,
		messages,
		errorCount: count(2),
		warningCount: count(1),
		fixableErrorCount: count(2, true),
		fixableWarningCount: count(1, true),
		fatalErrorCount: messages.filter((m) => m.fatal).length,
	};
}

/** The plugin rules a config list turns on: what an unused directive may name. */
const rulesOn = (configs) =>
	new Set(
		configs
			.flatMap((c) => Object.entries(c.rules ?? {}))
			.filter(([id, v]) => id.includes('/') && ![0, 'off'].includes(Array.isArray(v) ? v[0] : v))
			.map(([id]) => id),
	);

async function runEslint(projects, sets, inspection) {
	const lints = projects.js
		.map((p) => ({ p, wanted: Object.keys(ESLINT_FOR).filter((s) => sets.includes(s) && ESLINT_FOR[s](p.deps)) }))
		.filter(({ wanted }) => wanted.length);
	if (!lints.length) return [];
	const { ESLint } = await import('eslint');
	const { branchChanges, onBranch } = await import(inspectionUrl);
	const setup = await parserSetup();
	const results = [];
	for (const { p, wanted } of lints) {
		const skip = nested(p, projects.js);
		const files = gitFiles(p.dir, skip);
		// A workspace root whose sources all belong to its members has nothing of its own to lint.
		if (files?.length === 0) continue;
		header(`ESLint · ${where(p)} (${wanted.join(', ')})`);
		const configs = [];
		for (const s of wanted) {
			const mod = (await import(pathToFileURL(path.join(SELF, 'tools', 'eslint', `${s}.mjs`)).href)).default;
			configs.push(...mod.config({ ...ESLINT_OPTIONS[s], inspection }));
		}
		const svelteConfig = 'svelte' in p.deps ? await projectSvelteConfig(p) : undefined;
		const projectSetup = svelteConfig ? [{ files: SVELTE_FILES, languageOptions: { parserOptions: { svelteConfig } } }] : [];
		const eslint = new ESLint({
			cwd: p.dir,
			overrideConfigFile: true,
			overrideConfig: [...setup, ...projectSetup, ...configs, { ignores: [...BUILD_DIRS, ...GENERATED, ...skip.map((s) => `${s}/`)] }],
			warnIgnored: false,
			errorOnUnmatchedPattern: false,
		});
		const ran = rulesOn(configs);
		const base = typeof inspection === 'object' ? inspection.base : undefined;
		const state = inspection === 'full' ? null : branchChanges(p.dir, base);
		const gate = inspection === 'full' ? () => true : onBranch;
		const linted = (await eslint.lintFiles(files ?? ['.'])).map((r) => ownMessages(r, ran, state, gate));
		const out = (await eslint.loadFormatter('stylish')).format(linted);
		say(out.trim() || `no problems in ${linted.length} files`);
		const errors = linted.reduce((n, r) => n + r.errorCount, 0);
		const warnings = linted.reduce((n, r) => n + r.warningCount, 0);
		const counts = `${errors} errors, ${warnings} warnings`;
		const line = result(`eslint (${wanted.join(', ')})`, p, errors ? 'fail' : 'pass', errors || warnings ? counts : '');
		results.push({ ...line, sets: wanted });
	}
	return results;
}

/** The vitest set's ledger: every entry in test-quarantine.json is valid and unexpired. */
async function runQuarantine(repo) {
	header('test-quarantine.json');
	const url = pathToFileURL(path.join(SELF, 'tools', 'eslint', 'check-quarantine-ledger.mjs')).href;
	const { checkQuarantineLedger } = await import(url);
	const { code, lines } = checkQuarantineLedger({ cwd: repo });
	for (const line of lines) say(line);
	return [fromCode('vitest (ledger)', null, code, lines[0])];
}

// ── oxlint ──────────────────────────────────────────────────────────────────────

/**
 * The rules of the oxlint sets `check` runs. Every one is an error: a rule is on because what it
 * finds is wrong, and only what the branch added is charged to it.
 */
const SLOP_RULES = {
	'slop-patterns/no-trivial-wrapper': 'error',
	// Not no-chained-type-assertions: anti-slop has the same rule, and JewelryX runs anti-slop.
};
/**
 * type-safety: the bugs a type checker can see and the compiler does not report. From
 * @cloudflare/oxlint-config, kept to the rules that find defects rather than style: over JewelryX's
 * frontend packages these report 92 findings (44 untyped catch callbacks, 40 unhandled promises),
 * where the preset's assertion, `any` and import-style rules report about 4,500.
 */
const TYPE_SAFETY_RULES = {
	// promises: left unhandled, or passed where a void callback goes. Not no-promise-executor-return
	// (256 findings at JewelryX's root): nearly all are `new Promise((r) => setTimeout(r, ms))`,
	// whose returned timer id is harmless.
	'typescript/no-floating-promises': 'error',
	'typescript/no-misused-promises': 'error',
	// errors: only Error objects are thrown, and a .catch() callback's error is unknown
	'typescript/only-throw-error': 'error',
	'typescript/use-unknown-in-catch-callback-variable': 'error',
	// a switch over a union handles every member
	'typescript/switch-exhaustiveness-check': [
		'error',
		{ allowDefaultCaseForExhaustiveSwitch: true, considerDefaultExhaustiveForUnions: true },
	],
	// no @ts-ignore or @ts-nocheck, and an @ts-expect-error says why
	'typescript/ban-ts-comment': 'error',
	'no-eval': 'error',
	'import/no-self-import': 'error',
};
/** Tests throw what they like: an assertion library's failures need not be Error objects. */
const TEST_FILES = ['**/*.{test,spec,integration,e2e}.{ts,tsx,mts,cts,js,mjs}', '**/__tests__/**'];

/**
 * test-honesty: tests that pass by luck, by retrying, or whatever the code does. The test rules
 * anti-slop (github.com/K-Mistele/anti-slop) takes from @interfere/landmines and
 * eslint-plugin-ai-guard, plus landmines' assertions behind a branch. Not landmines' cold-start,
 * cold-import and imported-mutation rules, which are about test speed and isolation rather than
 * honesty, nor no-test-doubles, which forbids the module mocks most suites are built on. Over
 * JewelryX's frontend packages: 61 raised timeouts, 36 fixed sleeps, 29 conditional assertions,
 * 27 polls on a spy.
 */
const TEST_HONESTY_RULES = {
	'landmines/no-fixed-sleep': 'error',
	'landmines/no-unsignaled-poll': 'error',
	'landmines/no-flake-masking': 'error',
	'landmines/strict-msw': 'error',
	'landmines/no-conditional-expect': 'error',
	'ai-guard/no-assertionless-test': 'error',
	'ai-guard/no-tautological-assertion': 'error',
};
/**
 * ai-shortcuts: code that makes a task look finished: a placeholder or stub left behind, a
 * hard-coded result when a test runner is detected, a secret that falls back to a literal or a
 * failure turned into empty data, a promise whose rejection is thrown away, and an import of a
 * package nothing declares (slopsquatting). From eslint-plugin-ai-guard and @interfere/landmines,
 * as anti-slop selects them.
 */
const AI_SHORTCUT_RULES = {
	'ai-guard/no-placeholder-implementation': 'error',
	'ai-guard/no-test-env-branch': 'error',
	'ai-guard/no-silent-fallback': 'error',
	'ai-guard/no-undeclared-import': 'error',
	'landmines/no-silent-catch': 'error',
};
/** The dependencies a project runs its tests with: test-honesty fits where one is. */
const TEST_RUNNERS = ['vitest', 'jest', '@playwright/test', 'playwright', 'mocha', 'ava'];

const OXLINT_SETS = {
	'slop-patterns': { rules: SLOP_RULES, fits: (p) => OXLINT_FOR['slop-patterns'](p.deps) },
	'type-safety': { rules: TYPE_SAFETY_RULES, fits: (p) => 'typescript' in p.deps },
	'test-honesty': { rules: TEST_HONESTY_RULES, fits: (p) => TEST_RUNNERS.some((d) => d in p.deps) },
	'ai-shortcuts': { rules: AI_SHORTCUT_RULES, fits: () => true },
};

/** The plugin each rule prefix loads from: the npm ones from lint-kit's own dependencies. */
const PLUGIN_ENTRIES = {
	landmines: () => require.resolve('@interfere/landmines'),
	'ai-guard': () => require.resolve('eslint-plugin-ai-guard'),
};

/**
 * The slop-patterns plugin, copied out of lint-kit into `tmp`. Node strips the types of a .ts file
 * only outside node_modules, and `npx` runs lint-kit from inside one; the copy's import of
 * @oxlint/plugins goes through a link to lint-kit's own.
 */
function pluginCopy(tmp) {
	const dir = path.join(tmp, 'slop-patterns');
	fs.cpSync(path.join(SELF, 'tools', 'oxlint', 'slop-patterns'), dir, {
		recursive: true,
		filter: (from) => path.basename(from) !== 'fixtures',
	});
	const link = path.join(tmp, 'node_modules', '@oxlint', 'plugins');
	fs.mkdirSync(path.dirname(link), { recursive: true });
	// A junction on Windows, which needs no privilege; a plain directory link elsewhere.
	fs.symlinkSync(dependency('@oxlint/plugins'), link, 'junction');
	return path.join(dir, 'index.ts');
}

/**
 * An executable that runs lint-kit's tsrs-lint, for OXLINT_TSGOLINT_PATH: oxlint looks for its
 * type-aware backend in the linted project's node_modules, and the project need not have one.
 */
function tsrsLauncher(tmp) {
	const script = path.join(dependency('tsrs'), 'bin', 'tsrs-lint');
	if (process.platform === 'win32') {
		const file = path.join(tmp, 'tsrs-lint.cmd');
		fs.writeFileSync(file, `@"${process.execPath}" "${script}" %*\r\n`);
		return file;
	}
	const file = path.join(tmp, 'tsrs-lint');
	fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
	return file;
}

/** The rules a disable directive names, from its comment text; none for a blanket directive. */
export function directiveRules(comment) {
	const body = comment
		.replace(/^\s*(?:\/\/|\/\*)\s*/, '')
		.replace(/\*\/\s*$/, '')
		.replace(/^(?:eslint|oxlint)-(?:disable|enable)(?:-next-line|-line)?/, '')
		.split(/\s--(?:\s|$)/)[0];
	return body
		.split(',')
		.map((r) => r.trim())
		.filter(Boolean);
}

/** A rule as this run names it: oxlint also takes typescript-eslint's prefix for its own. */
const ruleName = (rule) => rule.replace(/^@typescript-eslint\//, 'typescript/').replace(/^eslint\//, '');

/**
 * Whether an oxlint diagnostic is this run's to report. An unused disable directive is only when
 * it names a rule this run checks: one for the project's other rules is not this run's to judge,
 * and a blanket one may be suppressing them. With `state`, only lines the branch added count.
 */
function ownDiagnostic(d, dir, ran, state, onBranch) {
	const span = d.labels?.[0]?.span;
	const file = path.resolve(dir, d.filename);
	if (!d.code && /^Unused (?:oxlint|eslint)-disable directive/.test(d.message)) {
		if (!span) return false;
		const comment = fs.readFileSync(file).subarray(span.offset, span.offset + span.length).toString('utf8');
		if (!directiveRules(comment).some((r) => ran.has(ruleName(r)))) return false;
	}
	return span ? onBranch(state, file, span.line) : true;
}

/** `file:line:col  severity  message  rule`, one line per finding. */
function diagnosticLine(d) {
	const span = d.labels?.[0]?.span;
	const at = span ? `${d.filename}:${span.line}:${span.column}` : d.filename;
	return `${at}  ${d.severity}  ${d.message}  ${d.code ?? 'unused-directive'}`;
}

async function runOxlint(projects, sets, tmp, args, inspection) {
	const wanted = Object.keys(OXLINT_SETS).filter((s) => sets.includes(s));
	if (!wanted.length) return [];
	// A set named in --sets runs in every JS project; chosen by default, where it fits. A workspace
	// root whose sources all belong to its members is left to them.
	const lints = projects.js
		.map((p) => ({ p, own: wanted.filter((s) => args.sets?.includes(s) || OXLINT_SETS[s].fits(p)) }))
		.filter(({ p, own }) => own.length && gitFiles(p.dir, nested(p, projects.js))?.length !== 0);
	if (!lints.length) return [];
	const oxlint = path.join(dependency('oxlint'), 'bin', 'oxlint');
	const { branchChanges, onBranch } = await import(inspectionUrl);
	// Absolute specifiers: oxlint resolves a relative one from the config's folder.
	const entries = {
		...(wanted.includes('slop-patterns') ? { 'slop-patterns': posix(pluginCopy(tmp)) } : {}),
		...Object.fromEntries(Object.entries(PLUGIN_ENTRIES).map(([name, entry]) => [name, () => posix(entry())])),
	};
	const jsPlugins = (rules) =>
		[...new Set(Object.keys(rules).map((r) => r.split('/')[0]))]
			.filter((name) => name in entries)
			.map((name) => ({ name, specifier: typeof entries[name] === 'function' ? entries[name]() : entries[name] }));
	const launcher = wanted.includes('type-safety') ? tsrsLauncher(tmp) : null;
	const results = [];
	for (const [i, { p, own }] of lints.entries()) {
		const typed = own.includes('type-safety');
		const label = `oxlint (${own.join(', ')})`;
		header(`oxlint · ${where(p)} (${own.join(', ')})`);
		if (typed && !fs.existsSync(path.join(p.dir, 'tsconfig.json'))) {
			say(`skipped: type-safety reads its types through ${where(p)}'s tsconfig.json, and it has none`);
			results.push({ ...result(label, p, 'skip', 'no tsconfig.json'), sets: own });
			continue;
		}
		const rules = Object.assign({}, ...own.map((s) => OXLINT_SETS[s].rules));
		const config = path.join(tmp, `oxlintrc-${i}.json`);
		fs.writeFileSync(
			config,
			JSON.stringify({
				// Only these rules: with no category on, no oxlint default joins in and no upgrade adds one.
				plugins: ['typescript', 'import'],
				categories: { correctness: 'off' },
				jsPlugins: jsPlugins(rules),
				rules,
				...(typed ? { overrides: [{ files: TEST_FILES, rules: { 'typescript/only-throw-error': 'off' } }] } : {}),
			}),
		);
		const ignores = [...BUILD_DIRS, ...nested(p, projects.js).map((s) => `${s}/`)]
			.map((g) => `${g}**`)
			.concat(GENERATED)
			.flatMap((g) => ['--ignore-pattern', g]);
		const argv = ['-c', config, '--format', 'json', '--report-unused-disable-directives-severity=error', ...(typed ? ['--type-aware'] : []), ...ignores, '.'];
		say(`$ oxlint ${argv.join(' ')}`);
		const done = spawnSync(process.execPath, [oxlint, ...argv], {
			cwd: p.dir,
			env: { ...process.env, ...(launcher ? { OXLINT_TSGOLINT_PATH: launcher } : {}) },
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'inherit'],
			maxBuffer: 1 << 28,
		});
		let report;
		try {
			// With nothing to lint, oxlint prints a line of prose before its report.
			report = JSON.parse(done.stdout.slice(done.stdout.indexOf('{')));
		} catch {
			say(done.stdout?.trim() || `oxlint exited ${done.status} with no report`);
			results.push({ ...result(label, p, 'fail', 'oxlint did not run'), sets: own });
			continue;
		}
		const ran = new Set(Object.keys(rules));
		const state = inspection === 'full' ? null : branchChanges(p.dir, typeof inspection === 'object' ? inspection.base : undefined);
		const keep = (d) => inspection === 'full' ? ownDiagnostic(d, p.dir, ran, null, () => true) : ownDiagnostic(d, p.dir, ran, state, onBranch);
		const kept = report.diagnostics.filter(keep);
		for (const d of kept) say(diagnosticLine(d));
		const errors = kept.filter((d) => d.severity === 'error').length;
		const files = report.number_of_files;
		say(kept.length ? `\n${kept.length} problems (${errors} errors) in ${files} files` : `no problems in ${files} files`);
		const note = kept.length ? `${errors} errors, ${kept.length - errors} warnings` : '';
		results.push({ ...result(label, p, errors ? 'fail' : 'pass', note), sets: own });
	}
	return results;
}

// ── fastapi ─────────────────────────────────────────────────────────────────────

/** A flake8 config that selects only FAP and loads lint-kit's fastapi_rules.py. */
const flake8Config = () =>
	`[flake8]\nselect = FAP\nmax-line-length = 100\n\n[flake8:local-plugins]\nextension =\n    FAP = fastapi_rules:Plugin\npaths =\n    ${path.join(SELF, 'tools', 'python')}\n`;

function runFastapi(projects, tmp, uv) {
	const apps = projects.py.filter(isFastapi);
	if (!apps.length) return [];
	if (!uv) return apps.map((py) => result('fastapi', py, 'skip', 'uv not found'));
	const config = path.join(tmp, 'flake8.cfg');
	fs.writeFileSync(config, flake8Config());
	const rules = path.join(SELF, 'tools', 'python', 'fastapi_rules.py');
	const results = [];
	for (const py of apps) {
		const configured = FASTAPI_TABLE.test(py.text);
		const app = findApp(py.dir);
		header(`flake8 FAP · ${where(py)} (${app})`);
		// fastapi_rules.py imports fastapi, so flake8 gets it beside it; without [tool.fastapi-rules]
		// the plugin reads the app package from the environment.
		const env = configured ? {} : { FASTAPI_RULES_APP: app };
		results.push(fromCode('fastapi (FAP)', py, exec('uvx', ['--with', 'fastapi', 'flake8', '--config', config, app], { cwd: py.dir, env })));
		header(`ruff ${RUFF_RULES.join(', ')} · ${where(py)}`);
		results.push(fromCode(`fastapi (ruff ${RUFF_RULES.join(', ')})`, py, exec('uvx', ['ruff', 'check', '--no-cache', '--select', RUFF_RULES.join(','), '.'], { cwd: py.dir })));
		if (configured) {
			header(`check-deps · ${where(py)}`);
			const code = exec('uv', ['run', '--no-project', 'python', rules, 'check-deps', 'pyproject.toml'], { cwd: py.dir });
			results.push(fromCode('fastapi (check-deps)', py, code));
		}
	}
	return results;
}

// ── typecheck ───────────────────────────────────────────────────────────────────

/** Whether the project's dependencies are installed, so a type checker can resolve them. */
function depsInstalled(project) {
	try {
		createRequire(path.join(project.dir, 'package.json')).resolve('svelte/package.json');
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether the project's tsconfig.json only points at other projects (`"files": []` and
 * `references`), as a workspace root's does: there is nothing of its own to type-check, and its
 * references are checked as projects of their own.
 */
export function solutionOnly(dir) {
	const text = read(path.join(dir, 'tsconfig.json'));
	if (!text) return false;
	const config = createRequire(import.meta.url)('jsonc-parser').parse(text);
	const empty = (list) => Array.isArray(list) && list.length === 0;
	return empty(config?.files) && config.include === undefined && Array.isArray(config.references) && config.references.length > 0;
}

/** The text of a `[name]` table in a TOML file, up to the next table. */
function tomlTable(text, name) {
	const lines = (text ?? '').split(/\r?\n/);
	const start = lines.findIndex((l) => l.trim() === `[${name}]`);
	if (start < 0) return null;
	const end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
	return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

/**
 * The type checker a Python project is set up for: mypy when it configures mypy and not pyright,
 * else pyright. Pyright on a mypy codebase reports what mypy and its plugins (pydantic's) accept:
 * 5,260 errors on a backend where `mypy app --strict` finds none.
 */
export function pythonChecker(dir, pyproject) {
	const has = (f) => fs.existsSync(path.join(dir, f));
	const pyright = tomlTable(pyproject, 'tool.pyright') !== null || has('pyrightconfig.json');
	const mypy =
		tomlTable(pyproject, 'tool.mypy') !== null || has('mypy.ini') || has('.mypy.ini') || tomlTable(read(path.join(dir, 'setup.cfg')), 'mypy') !== null;
	return mypy && !pyright ? 'mypy' : 'pyright';
}

/**
 * What mypy checks: its configured `files`, else a FastAPI project's app package, else the
 * project. From the project's own dependencies when it declares mypy, so its pinned version runs.
 */
function mypyArgs(py, cache) {
	const files = /^\s*files\s*=/m.test(tomlTable(py.text, 'tool.mypy') ?? '');
	const target = files ? [] : isFastapi(py) ? [findApp(py.dir)] : ['.'];
	const declared = /["']mypy\b/.test(py.text);
	return [...(declared ? [] : ['--with', 'mypy']), 'mypy', '--cache-dir', cache, ...target];
}

function runTypecheck(projects, uv, tmp) {
	const results = [];
	for (const p of projects.js.filter((j) => 'svelte' in j.deps)) {
		header(`svelte-check · ${where(p)}`);
		if (solutionOnly(p.dir)) {
			say(`skipped: ${where(p)}/tsconfig.json only references other projects, which are checked on their own`);
			results.push(result('typecheck (svelte-check)', p, 'skip', 'tsconfig.json only has references'));
			continue;
		}
		if (!depsInstalled(p)) {
			say(`skipped: ${where(p)} has no node_modules; install its dependencies first`);
			results.push(result('typecheck (svelte-check)', p, 'skip', 'dependencies not installed'));
			continue;
		}
		if ('@sveltejs/kit' in p.deps && execProject(p, ['svelte-kit', 'sync']) !== 0) {
			results.push(result('typecheck (svelte-check)', p, 'fail', 'svelte-kit sync failed'));
			continue;
		}
		const tsgo = TSGO.some((t) => t in p.deps) ? ['--tsgo'] : [];
		const code =
			'svelte-check' in p.deps
				? execProject(p, ['svelte-check', ...tsgo])
				: exec(process.execPath, [path.join(dependency('svelte-check'), 'bin', 'svelte-check'), '--workspace', '.'], { cwd: p.dir });
		results.push(fromCode('typecheck (svelte-check)', p, code));
	}
	for (const [i, py] of projects.py.entries()) {
		const checker = pythonChecker(py.dir, py.text);
		header(`${checker} · ${where(py)}`);
		if (!uv) {
			results.push(result(`typecheck (${checker})`, py, 'skip', 'uv not found'));
			continue;
		}
		// The project and its dependencies in a throwaway environment, so imports resolve and nothing
		// (.venv, uv.lock, .mypy_cache) is written to the project; from its lock file when it has one.
		const locked = fs.existsSync(path.join(py.dir, 'uv.lock')) ? ['--frozen'] : [];
		const tool = checker === 'mypy' ? mypyArgs(py, path.join(tmp, `mypy-cache-${i}`)) : ['--with', 'pyright', 'pyright'];
		results.push(fromCode(`typecheck (${checker})`, py, exec('uv', ['run', '--isolated', ...locked, ...tool], { cwd: py.dir })));
	}
	return results;
}

// ── structure ───────────────────────────────────────────────────────────────────

const FALLOW_CONFIGS = ['.fallowrc.json', '.fallowrc.jsonc', 'fallow.toml', '.fallow.toml'];

function runStructure(repo, projects, base, tmp, uv) {
	const results = [];
	const fallow = path.join(dependency('fallow'), 'bin', 'fallow');
	for (const p of fallowRoots(projects)) {
		header(`fallow audit · ${where(p)} against ${base}`);
		const args = ['audit', '--no-cache', '--base', base];
		// A project with no fallow config gets the one init would write, from outside the repository.
		if (!FALLOW_CONFIGS.some((f) => fs.existsSync(path.join(p.dir, f)))) {
			const inside = (d) => !path.relative(p.dir, d).startsWith('..');
			const has = (dep) => projects.js.some((j) => inside(j.dir) && dep in j.deps);
			const ignores = [
				...projects.py.filter((py) => inside(py.dir) && py.dir !== p.dir).map((py) => `${posix(path.relative(p.dir, py.dir))}/**`),
				...(has('@inlang/paraglide-js') ? ['**/paraglide/**'] : []),
				...(has('svelte') ? ['**/.svelte-check/**'] : []),
			];
			const config = path.join(fs.mkdtempSync(path.join(tmp, 'fallow-')), '.fallowrc.json');
			fs.writeFileSync(config, fallowConfig(ignores));
			args.push('--config', config);
		}
		results.push(fromCode('structure (fallow)', p, exec(process.execPath, [fallow, ...args], { cwd: p.dir, env: RELATIVE_WORKTREES_OFF })));
	}
	const jscpd = path.join(dependency('jscpd'), require(path.join(dependency('jscpd'), 'package.json')).bin.jscpd);
	const script = path.join(SELF, 'tools', 'python', 'structure_check.py');
	for (const py of projects.py) {
		header(`structure_check.py · ${where(py)} against ${base}`);
		if (!uv) {
			results.push(result('structure (python)', py, 'skip', 'uv not found'));
			continue;
		}
		const env = { STRUCTURE_CHECK_JSCPD: JSON.stringify([process.execPath, jscpd]) };
		const argv = ['run', '--no-project', '--with', 'mccabe', 'python', script, '--base', base, pythonScope(py)];
		results.push(fromCode('structure (python)', py, exec('uv', argv, { cwd: py.dir, env })));
	}
	return results;
}

// ── secret-scanning, policy-guard ───────────────────────────────────────────────

function runSecrets(repo, base) {
	header(`gitleaks · against ${base}`);
	// A repository's reviewed exceptions, where init put them, else the shipped rules.
	const own = path.join(repo, 'tools', 'security', 'gitleaks.toml');
	const config = fs.existsSync(own) ? own : path.join(SELF, 'tools', 'security', 'gitleaks.toml');
	const scanner = path.join(SELF, 'tools', 'security', 'gitleaks-check.mjs');
	const code = exec(process.execPath, [scanner, '--base', base, '--source', repo, '--config', config], { cwd: repo });
	return [fromCode('secret-scanning', null, code, code === 2 ? 'could not run (exit 2)' : `exit ${code}`)];
}

function runPolicy(repo, base) {
	header(`policy-guard · against ${base}`);
	if (!fs.existsSync(path.join(repo, POLICY_MANIFEST))) {
		say(`no ${POLICY_MANIFEST}: the guard has nothing enrolled (lint-kit init --sets policy-guard writes it)`);
		return [result('policy-guard', null, 'skip', `no ${POLICY_MANIFEST}`)];
	}
	const guard = path.join(SELF, 'tools', 'policy', 'policy-guard.mjs');
	const argv = [guard, '--base', base, '--target', 'HEAD', '--trusted-ref', base, '--policy', POLICY_MANIFEST, '--mode', 'working-tree'];
	const code = exec(process.execPath, argv, { cwd: repo });
	return [fromCode('policy-guard', null, code, code === 2 ? 'could not run (exit 2)' : `exit ${code}`)];
}

// ── integrity ───────────────────────────────────────────────────────────────────

/** Source files a suppression comment can sit in. */
const SUPPRESSIBLE = /\.(?:[cm]?[jt]sx?|svelte|vue|py)$/;
/** A disable directive in a JS comment, and whatever follows the keyword on its line. */
const JS_DIRECTIVE = /(?:\/\/|\/\*|<!--)\s*((?:eslint|oxlint)-disable(?:-next-line|-line)?)\b(.*)$/;
/** A `# noqa`, with or without codes, and whatever follows them. */
const NOQA = /#\s*noqa\b(?::\s*[A-Z]+[0-9A-Za-z]*(?:\s*,\s*[A-Z]+[0-9A-Za-z]*)*)?(.*)$/;

/**
 * The suppression a line adds without saying why, or null. ESLint and oxlint read a reason after
 * ` -- `; lint-kit's Python convention is `# noqa: FAP001 — reason` (or `--`).
 */
export function reasonlessSuppression(line, python) {
	if (python) {
		const noqa = NOQA.exec(line);
		return noqa && !/^\s*(?:—|--?)\s*\S/.test(noqa[1]) ? noqa[0].trim() : null;
	}
	const found = JS_DIRECTIVE.exec(line);
	if (!found) return null;
	const rest = found[2].replace(/\s*(?:\*\/|-->)\s*$/, '');
	return /\s--\s+\S/.test(` ${rest}`) ? null : `${found[1]}${rest}`.trim();
}

/**
 * integrity: the branch weakens no check. Two parts. `ai-guard integrity --enforce` reads the
 * change for skipped, focused or deleted tests, new suppressions, downgraded configs, weakened
 * package scripts, removed CI steps and hook bypasses. Then the lines the branch added are read
 * for a disable comment that gives no reason, which anti-slop adds for what ai-guard does not
 * read: an eslint-, oxlint- or noqa suppression is a decision, and a reviewer needs its why.
 */
async function runIntegrity(repo, base) {
	const results = [];
	header(`ai-guard integrity · against ${base}`);
	const pkg = dependency('eslint-plugin-ai-guard');
	const cli = path.join(pkg, require(path.join(pkg, 'package.json')).bin['ai-guard']);
	const code = exec(process.execPath, [cli, 'integrity', '--base', base, '--enforce'], { cwd: repo });
	results.push(fromCode('integrity (ai-guard)', null, code));

	header(`suppressions without a reason · against ${base}`);
	const { branchChanges } = await import(inspectionUrl);
	const state = branchChanges(repo, base);
	if (!state) {
		say(`the branch's changes against ${base} could not be read`);
		return [...results, result('integrity (suppressions)', null, 'fail', 'could not read the diff')];
	}
	const found = [];
	const files = [...new Set([...state.added.keys(), ...state.untracked])].filter((f) => SUPPRESSIBLE.test(f));
	for (const file of files) {
		const full = path.join(state.root, file);
		if (!fs.existsSync(full)) continue;
		const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
		const added = state.untracked.has(file) ? lines.map((_, i) => i + 1) : [...state.added.get(file)];
		for (const n of added) {
			const bare = reasonlessSuppression(lines[n - 1] ?? '', file.endsWith('.py'));
			if (bare) found.push(`${file}:${n}  ${bare}`);
		}
	}
	for (const f of found) say(f);
	say(found.length ? `\n${found.length} added without a reason: fix the finding, or say why after \` -- \`` : 'every suppression the branch adds says why');
	results.push(result('integrity (suppressions)', null, found.length ? 'fail' : 'pass', found.length ? `${found.length} without a reason` : ''));
	return results;
}

// ── main ────────────────────────────────────────────────────────────────────────

/** Whether git can resolve `ref` to a commit in `repo`. */
const resolves = (repo, ref) =>
	spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repo, stdio: 'ignore' }).status === 0;

/**
 * The base the branch checks compare with: init's choice (findBase), else the --base branch as
 * named when it is local only (`--base main` in a clone with no origin/main). `ref` is null when
 * neither resolves, which the caller reports rather than letting each tool fail on its own.
 */
function checkBase(args, repo) {
	const found = findBase(args, read(lefthookFile(repo)?.file) ?? '', repo);
	if (resolves(repo, found)) return { ref: found, tried: found };
	if (args.base && resolves(repo, args.base)) return { ref: args.base, tried: args.base };
	return { ref: null, tried: found };
}

const MARK = { pass: '✔', fail: '✖', skip: '–' };
/** The sets that compare the branch with its base, and cannot run without one. */
const BRANCH_SETS = ['structure', 'secret-scanning', 'policy-guard', 'integrity'];

export async function check(args) {
	const cwd = path.resolve(args.cwd ?? '.');
	const repo = gitRoot(cwd) ?? cwd;
	const projects = findProjects(repo);
	const sets = checkSets(args, repo, projects);
	if (!sets.length) return say('nothing to check: no set fits this repository (name one with --sets)'), 0;
	say(`sets: ${sets.join(', ')}`);
	say(`projects: ${[...projects.js, ...projects.py].map(where).join(', ') || 'none'}`);
	const branchSets = sets.filter((s) => BRANCH_SETS.includes(s));
	const found = branchSets.length || (args.base && !args.full) ? checkBase(args, repo) : { ref: undefined };
	const base = found.ref;
	if (base === null) say(`→ ${found.tried} does not resolve here, so ${branchSets.join(', ') || 'the ESLint sets'} cannot compare with it; pass --base <branch>, or fetch it`);
	// Without a base the rules fall back to their own: origin/HEAD, else the upstream, else every line.
	const inspection = args.full ? 'full' : base ? { mode: 'branch', base } : 'branch';
	const uv = projects.py.length > 0 && available('uv');

	const tmp = scratch();
	const results = [];
	try {
		results.push(...(await runEslint(projects, sets, inspection)));
		if (sets.includes('vitest') && projects.js.some((p) => ESLINT_FOR.vitest(p.deps))) results.push(...(await runQuarantine(repo)));
		results.push(...(await runOxlint(projects, sets, tmp, args, inspection)));
		if (sets.includes('fastapi')) results.push(...runFastapi(projects, tmp, uv));
		if (sets.includes('typecheck')) results.push(...runTypecheck(projects, uv, tmp));
		if (base === null) results.push(...branchSets.map((s) => result(s, null, 'fail', 'no base to compare with')));
		else {
			if (sets.includes('structure')) results.push(...runStructure(repo, projects, base, tmp, uv));
			if (sets.includes('secret-scanning')) results.push(...runSecrets(repo, base));
			if (sets.includes('policy-guard')) results.push(...runPolicy(repo, base));
			if (sets.includes('integrity')) results.push(...(await runIntegrity(repo, base)));
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}

	// A chosen set no project took is said, not passed over: an ESLint set needs its dependency.
	const covered = new Set(results.flatMap((r) => r.sets ?? [r.set]));
	for (const s of sets) if (!covered.has(s)) results.push(result(s, null, 'skip', 'no project fits it'));
	// A set named in --sets that could not run is a failure: asked for, and not checked.
	const named = (r) => (r.sets ?? [r.set]).some((s) => args.sets?.includes(s));
	const failed = results.filter((r) => r.status === 'fail' || (r.status === 'skip' && named(r)));
	const line = (r) => `${r.label} · ${r.where}`;
	const width = Math.max(...results.map((r) => line(r).length), 0);
	header('summary');
	for (const r of results) say(`${MARK[r.status]} ${line(r).padEnd(width)}  ${r.note}`.trimEnd());
	say(failed.length ? `\n${failed.length} failed` : '\nall passed');
	return failed.length ? 1 : 0;
}
