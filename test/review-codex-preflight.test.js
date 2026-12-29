'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { hash } = require('../review-wave.js');
const { implement, validateCodexImplementation } = require('../review-runtime.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-codex-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, '.codex');
  fs.mkdirSync(path.join(codexHome, 'gsd-core'), { recursive: true });
  const source = path.join(root, 'source');
  const plan = 'phase/01-01';
  for (const file of [
    '.agents/skills/gsd-execute-phase/SKILL.md', '.codex/scripts/fix-slash-commands.cjs',
    '.codex/agents/gsd-executor.toml', 'source/.planning/CRITERIA.md', 'source/.planning/config.json',
    'source/.planning/REQUIREMENTS.md', 'source/.planning/' + plan + '-PLAN.md',
  ]) {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'fixture ' + file);
  }
  return { codex: '/approved/codex', codexHome, spec: {
    source, target: path.join(root, 'target'), journal: path.join(root, 'journal'),
    summary: '.planning/' + plan + '-SUMMARY.md',
  } };
}

const wave = { phase: '1', wave: 3 };
const role = { model: 'gpt-6.1-terra', effort: 'medium' };
const execHelp = { status: 0, stdout: 'Usage: codex exec [OPTIONS]', stderr: '' };

function nativeOutput(enrollment, { runtime = 'codex', model = role.model, effort = role.effort } = {}) {
  return { status: 0, stderr: '', stdout: JSON.stringify({
    identity: { packageName: '@opengsd/gsd-core', version: '1.21.0' },
    resolution: { model, effort_effective: effort },
    init: { agent_runtime: runtime, executor_model: model, phase_found: true,
      phase_dir: path.join(enrollment.spec.source, '.planning/phase'),
      config_exists: true, state_exists: true, roadmap_exists: true, commit_docs: false,
      branching_strategy: 'none', missing_agents: [], runnable_plans: ['01-01-PLAN.md'] },
  }) };
}

test('R07: exact offline exec parser and sandbox policy share the supported named profile', t => {
  const enrollment = fixture(t);
  const calls = [];
  const invocation = validateCodexImplementation(enrollment, wave, role, (binary, args, options) => {
    assert.equal(binary, enrollment.codex);
    assert.equal(options.cwd, enrollment.spec.source);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    calls.push(args);
    return args[0] === 'exec' ? execHelp : nativeOutput(enrollment);
  });
  const [exec, sandbox] = calls;
  assert.equal(exec[0], 'exec');
  assert.equal(sandbox[0], 'sandbox');
  for (const flag of ['-P', '--permission-profile', '--sandbox', '--add-dir']) {
    assert.equal(exec.includes(flag), false);
  }
  for (const setting of ['default_permissions="relay_review"', 'permissions.relay_review.network={enabled=false}',
    'model_provider="openai"', 'approval_policy="never"',
    'chatgpt_base_url="https://chatgpt.com/backend-api/"']) {
    assert.ok(exec.includes(setting));
    assert.ok(sandbox.includes(setting));
  }
  const files = exec.find(arg => arg.startsWith('permissions.relay_review.filesystem='));
  assert.ok(files.includes(JSON.stringify(path.join(enrollment.spec.source, '.git/config')) + '="read"'));
  assert.ok(files.includes(JSON.stringify(path.join(enrollment.spec.source, '.git/relay-project-review.json')) + '="read"'));
  assert.ok(sandbox.includes(files));
  assert.ok(sandbox.includes(path.join(enrollment.codexHome, 'auth.json')));
  assert.ok(sandbox.includes(enrollment.spec.target));
  assert.ok(sandbox.includes(enrollment.spec.journal));
  assert.match(exec.at(-1), /^\/gsd:execute-phase 1 --wave 3 --no-transition\n/);
  assert.equal(invocation.invocation, hash(exec.filter(arg => arg !== '--help')));
  assert.match(invocation.assets, /^[a-f0-9]{64}$/);
  assert.ok(files.includes(JSON.stringify(path.join(enrollment.codexHome, 'scripts/fix-slash-commands.cjs')) + '="read"'));
  assert.match(files, /gsd-execute-phase\/SKILL\.md"="read"/);
  assert.ok(!files.includes(JSON.stringify(path.join(enrollment.codexHome, 'scripts')) + '="read"'));
  assert.ok(!files.includes(JSON.stringify(path.join(enrollment.codexHome, 'skills')) + '="read"'));
  assert.match(sandbox[sandbox.indexOf('-ec') + 1], /gsd_run query init\.execute-phase/);
});

test('R07: parser rejection and invalid or substituted sandbox policy block preflight', t => {
  const enrollment = fixture(t);
  let calls = 0;
  assert.throws(() => validateCodexImplementation(enrollment, wave, role, () => {
    calls++;
    return { status: 2, stderr: "error: unexpected argument '-P' found" };
  }), /exec argument preflight failed/);
  assert.equal(calls, 1);
  for (const failure of [
    { status: 1, stderr: 'unknown permission profile' },
    { status: 0, stderr: 'permission profile replaced' },
  ]) {
    assert.throws(() => validateCodexImplementation(enrollment, wave, role, (_binary, args) =>
      args[0] === 'exec' ? execHelp : failure), /permission preflight failed/);
  }
});

test('R07: a different wave cannot use the preflight digest or reserve an implementation launch', async t => {
  const enrollment = fixture(t);
  const checked = validateCodexImplementation(enrollment, wave, role, (_binary, args) =>
    args[0] === 'exec' ? execHelp : nativeOutput(enrollment));
  await assert.rejects(implement(enrollment, { ...wave, wave: 4 }, { implementation: { ...role, ...checked } }),
    /invocation differs from preflight/);
  assert.equal(fs.existsSync(enrollment.spec.journal), false);
});

test('R07: native startup rejects wrong runtime, model, and effort or missing installed assets', t => {
  const enrollment = fixture(t);
  for (const failure of [{ runtime: 'claude' }, { model: 'sonnet' }, { effort: 'low' }]) {
    assert.throws(() => validateCodexImplementation(enrollment, wave, role, (_binary, args) =>
      args[0] === 'exec' ? execHelp : nativeOutput(enrollment, failure)), /GSD initialization or model resolution/);
  }
  fs.unlinkSync(path.join(enrollment.codexHome, 'scripts/fix-slash-commands.cjs'));
  assert.throws(() => validateCodexImplementation(enrollment, wave, role, assert.fail), /fix-slash-commands/);
});

test('R07: changed GSD assets fail before the implementation process starts', async t => {
  const enrollment = fixture(t);
  const checked = validateCodexImplementation(enrollment, wave, role, (_binary, args) =>
    args[0] === 'exec' ? execHelp : nativeOutput(enrollment));
  fs.appendFileSync(path.join(enrollment.codexHome, 'scripts/fix-slash-commands.cjs'), 'changed');
  await assert.rejects(implement(enrollment, wave, { implementation: { ...role, ...checked } }),
    /GSD assets differ from preflight/);
  assert.equal(fs.existsSync(enrollment.spec.journal), false);
});

test('R07: changing a GSD asset during preflight prevents a binding', t => {
  const enrollment = fixture(t);
  assert.throws(() => validateCodexImplementation(enrollment, wave, role, (_binary, args) => {
    if (args[0] === 'exec') return execHelp;
    fs.appendFileSync(path.join(enrollment.codexHome, 'scripts/fix-slash-commands.cjs'), 'changed');
    return nativeOutput(enrollment);
  }), /GSD assets changed during preflight/);
});
