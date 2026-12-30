'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { GSD_VERSION } = require('../orchestrator-config.js');

const relayPath = path.resolve(__dirname, '..', 'bin', 'gsd-relay.js');

// Isolate real-git fixtures from the machine's global/system git config (gpgsign, hooksPath, ...).
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-config-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  return root;
}

function runRelay(root, ...args) {
  return runNode([relayPath, ...args], {
    cwd: root,
  });
}

function configPath(root) {
  return path.join(root, '.planning', 'config.json');
}

function planningEntries(root) {
  return fs.readdirSync(path.join(root, '.planning')).sort();
}

function assertNoRelayArtifacts(root) {
  assert.deepEqual(planningEntries(root).filter((entry) => entry.startsWith('.gsd-relay-config-')), []);
  assert.equal(fs.existsSync(path.join(root, '.planning', 'workstreams')), false);
}

function resolveGsdTools() {
  const homes = [
    process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  ];
  const toolsPath = homes
    .map((home) => path.join(home, 'gsd-core', 'bin', 'gsd-tools.cjs'))
    .find((candidate) => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
  assert.ok(toolsPath, 'GSD Core tools must be installed for resolver validation');
  return toolsPath;
}

function runNode(args, { cwd, env } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-command-'));
  const stdoutPath = path.join(scratch, 'stdout');
  const stderrPath = path.join(scratch, 'stderr');
  const descriptors = [];
  try {
    descriptors.push(fs.openSync(stdoutPath, 'w'));
    descriptors.push(fs.openSync(stderrPath, 'w'));
    const result = childProcess.spawnSync(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
      stdio: ['ignore', ...descriptors],
    });
    for (const descriptor of descriptors) fs.closeSync(descriptor);
    descriptors.length = 0;
    let stdout = fs.readFileSync(stdoutPath, 'utf8').trim();
    if (stdout.startsWith('@file:')) {
      const spillPath = stdout.slice(6);
      assert.ok(path.isAbsolute(spillPath) && path.normalize(spillPath).startsWith(`${scratch}${path.sep}`));
      stdout = fs.readFileSync(spillPath, 'utf8').trim();
    }
    return { ...result, stdout, stderr: fs.readFileSync(stderrPath, 'utf8').trim() };
  } finally {
    for (const descriptor of descriptors) fs.closeSync(descriptor);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function runGsd(toolsPath, root, runtime, role, field) {
  const result = runNode([
    toolsPath,
    'query',
    'resolve-execution',
    role,
    '--pick',
    field,
    '--project-dir',
    root,
  ], {
    cwd: root,
    env: { GSD_RUNTIME: runtime },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('init creates the shared config and resolves role tiers on both runtimes', (t) => {
  const root = fixture(t);
  const init = runRelay(root, 'init');
  assert.equal(init.status, 0, init.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath(root), 'utf8')), {
    model_profile: 'adaptive',
    resolve_model_ids: false,
  });
  assert.equal(fs.statSync(configPath(root)).mode & 0o777, 0o600);
  assertNoRelayArtifacts(root);

  const toolsPath = resolveGsdTools();
  const identity = runNode([toolsPath, 'runtime-identity', '--raw']);
  assert.equal(identity.status, 0, identity.stderr);
  assert.deepEqual(JSON.parse(identity.stdout), { packageName: '@opengsd/gsd-core', version: GSD_VERSION });

  const expected = {
    claude: {
      'gsd-planner': ['opus', 'xhigh'],
      'gsd-executor': ['sonnet', 'high'],
      'gsd-codebase-mapper': ['haiku', 'low'],
    },
    codex: {
      'gsd-planner': ['gpt-5.6-sol', 'xhigh'],
      'gsd-executor': ['gpt-5.6-terra', 'high'],
      'gsd-codebase-mapper': ['gpt-5.6-luna', 'low'],
    },
  };
  for (const [runtime, roles] of Object.entries(expected)) {
    for (const [role, [model, effort]] of Object.entries(roles)) {
      assert.equal(runGsd(toolsPath, root, runtime, role, 'model'), model, `${runtime} ${role} model`);
      assert.equal(runGsd(toolsPath, root, runtime, role, 'effort'), effort, `${runtime} ${role} effort`);
    }
  }
});

test('init merges only shared model settings and preserves existing permissions', (t) => {
  const root = fixture(t);
  const target = configPath(root);
  const original = {
    model_profile: 'legacy',
    resolve_model_ids: true,
    enabled: true,
    label: 'keep this setting',
    nested: { value: ['one', { two: 2 }] },
    unknown_key: null,
  };
  fs.writeFileSync(target, `${JSON.stringify(original)}\n`);
  fs.chmodSync(target, 0o640);

  const result = runRelay(root, 'init');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {
    ...original,
    model_profile: 'adaptive',
    resolve_model_ids: false,
  });
  assert.equal(fs.statSync(target).mode & 0o777, 0o640);
  assertNoRelayArtifacts(root);
});

test('repeat init leaves an already-correct config byte-for-byte and identity-wise unchanged', (t) => {
  const root = fixture(t);
  const target = configPath(root);
  const noncanonical = '{  "unknown" : [ 1, 2 ], "resolve_model_ids" : false, "model_profile" : "adaptive" }\n';
  fs.writeFileSync(target, noncanonical);
  const before = fs.statSync(target);

  const result = runRelay(root, 'init');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(target, 'utf8'), noncanonical);
  const after = fs.statSync(target);
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode, before.mode);
  assertNoRelayArtifacts(root);
});

test('init rejects malformed and non-object config documents without changing them', (t) => {
  const root = fixture(t);
  const target = configPath(root);
  const malformed = '{"secret":"do-not-print-this",';
  fs.writeFileSync(target, malformed);

  const malformedResult = runRelay(root, 'init');
  assert.equal(malformedResult.status, 1);
  assert.match(malformedResult.stderr, /config\.json/);
  assert.doesNotMatch(malformedResult.stderr, /do-not-print-this/);
  assert.equal(fs.readFileSync(target, 'utf8'), malformed);
  assertNoRelayArtifacts(root);

  const nonObject = '["not", "a config object"]\n';
  fs.writeFileSync(target, nonObject);
  const nonObjectResult = runRelay(root, 'init');
  assert.equal(nonObjectResult.status, 1);
  assert.match(nonObjectResult.stderr, /config\.json/);
  assert.equal(fs.readFileSync(target, 'utf8'), nonObject);
  assertNoRelayArtifacts(root);
});

test('init rejects a symlinked config without touching its external target', (t) => {
  const root = fixture(t);
  const sentinel = path.join(root, 'external-sentinel.json');
  const target = configPath(root);
  const sentinelBytes = '{"outside":"unchanged"}\n';
  fs.writeFileSync(sentinel, sentinelBytes);
  fs.symlinkSync(sentinel, target);

  const result = runRelay(root, 'init');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /config\.json/);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), sentinelBytes);
  assertNoRelayArtifacts(root);
});

// A git clone in local-planning mode: .planning (and the relay's own .gsd) gitignored, a base commit,
// a ROADMAP, and the dirt a freshly bootstrapped clone carries (a tracked edit + an untracked marker).
function localPlanningRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-relay-seed-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = childProcess.spawnSync('git', args, { cwd: root, encoding: 'utf8', env: GIT_ENV });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, '.gitignore'), '.planning/\n.gsd/\n');
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'base\n');
  git('add', '.gitignore', 'tracked.txt');
  git('commit', '-m', 'base');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'seeded edit\n');
  fs.writeFileSync(path.join(root, '.env.worktree'), 'LOCAL=1\n');
  return { root, git };
}

function readSeedFile(root) {
  return JSON.parse(fs.readFileSync(path.join(root, '.gsd', 'gsd-relay-seed-baseline.json'), 'utf8'));
}

test('init records the local-planning seed baseline from the dirty working tree', (t) => {
  const { root } = localPlanningRepo(t);
  const init = runRelay(root, 'init');
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /Captured local-planning seed baseline \(2 dirty path\(s\)\)/);
  const seed = readSeedFile(root);
  assert.equal(seed.version, 1);
  assert.deepEqual(seed.paths, ['.env.worktree', 'tracked.txt']);
});

test('re-running init keeps the existing seed instead of absorbing new (crash) dirt', (t) => {
  const { root } = localPlanningRepo(t);
  assert.equal(runRelay(root, 'init').status, 0);
  const first = readSeedFile(root);

  // Simulate a crashed run leaving NEW uncommitted work, then the operator's instinct to re-run init.
  fs.writeFileSync(path.join(root, 'half-written.ts'), 'crash leftover\n');
  const second = runRelay(root, 'init');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already recorded; keeping it/);
  // The seed is unchanged — the crash leftover was NOT folded in, so the next run still halts on it.
  assert.deepEqual(readSeedFile(root).paths, first.paths);
  assert.ok(!first.paths.includes('half-written.ts'));
});

test('re-running init keeps a CORRUPT seed file instead of re-capturing from a dirty tree', (t) => {
  const { root } = localPlanningRepo(t);
  assert.equal(runRelay(root, 'init').status, 0);
  // Corrupt the recorded seed, then simulate crash leftovers + the operator re-running init.
  const seedPath = path.join(root, '.gsd', 'gsd-relay-seed-baseline.json');
  fs.writeFileSync(seedPath, '{ truncated');
  fs.writeFileSync(path.join(root, 'half-written.ts'), 'crash leftover\n');
  const second = runRelay(root, 'init');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already recorded; keeping it/);
  // The corrupt file is left as-is (not silently re-seeded from the dirty tree); the operator must
  // remove it deliberately to re-baseline. The run surfaces the corruption via its own fail-closed read.
  assert.equal(fs.readFileSync(seedPath, 'utf8'), '{ truncated');
});

test('init exits non-zero when a needed local-planning seed cannot be captured', (t) => {
  const { root, git } = localPlanningRepo(t);
  // A staged rename makes the porcelain parser bail (null), so no seed can be recorded.
  git('add', 'tracked.txt');
  git('commit', '-m', 'seed tracked');
  git('mv', 'tracked.txt', 'renamed.txt');

  const init = runRelay(root, 'init');
  assert.equal(init.status, 1, init.stdout);
  assert.match(init.stdout, /could not read the working tree to capture the local-planning seed baseline/);
  assert.equal(fs.existsSync(path.join(root, '.gsd', 'gsd-relay-seed-baseline.json')), false);
});

test('init retains deterministic help and unsupported input behavior', (t) => {
  const root = fixture(t);
  const help = runRelay(root, '--help');
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('Usage: gsd-relay <command> [options]'));

  const initHelp = runRelay(root, 'init', '--help');
  assert.equal(initHelp.status, 0);
  assert.equal(initHelp.stdout, 'Usage: gsd-relay init');

  const unknown = runRelay(root, 'unsupported');
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stderr, 'Unsupported command: "unsupported"');

  const extra = runRelay(root, 'init', 'extra');
  assert.equal(extra.status, 2);
  assert.equal(extra.stderr, 'Unsupported command: "extra"');
  assert.equal(fs.existsSync(configPath(root)), false);
  assertNoRelayArtifacts(root);
});
