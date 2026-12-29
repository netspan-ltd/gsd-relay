'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gitText: git, readReceipt } = require('../review-integration.js');
const { inventory, runProjectOperation, toolsIdentity } = require('../review-operator.js');
const { settleProjectCheck } = require('../review-verification.js');
const { hash } = require('../review-wave.js');

test('R07: registry lane mounts only lock data and rejects substituted tool bytes', {
  skip: process.platform !== 'linux' || process.env.GSD_RELAY_OS_ISOLATION_TEST !== '1',
}, async (t) => {
  const priorToken = process.env.NPM_TOKEN;
  process.env.NPM_TOKEN = 'offline-fixture-canary';
  t.after(() => {
    if (priorToken === undefined) delete process.env.NPM_TOKEN;
    else process.env.NPM_TOKEN = priorToken;
  });
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-audit-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const source = path.join(parent, 'source');
  const journal = path.join(parent, 'journal');
  const npm = path.join(parent, 'npm');
  [source, journal, npm].forEach(dir => fs.mkdirSync(dir, { mode: 0o700 }));
  git(source, 'init', '-q');
  for (const [file, bytes] of Object.entries({
    'package.json': '{"scripts":{"preinstall":"exit 99"}}',
    'pnpm-workspace.yaml': 'packages: []\n',
    'pnpm-lock.yaml': 'known exact lock bytes\n',
    '.npmrc': 'registry=https://invalid.example/\n',
    '.pnpmfile.cjs': 'throw new Error("unexpected project config");\n',
    '.gitignore': '/.planning/\n',
    'scripts/verify.mjs': 'throw new Error("unexpected candidate execution");\n',
  })) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), bytes);
  }
  fs.mkdirSync(path.join(source, '.planning'));
  fs.writeFileSync(path.join(source, '.planning/REQUIREMENTS.md'), 'private planning');
  git(source, 'add', '--all');
  git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const base = git(source, 'rev-parse', 'HEAD');
  const trustedAudit = path.join(parent, 'pnpm');
  const script = [
    '#!/bin/sh', 'set -e', 'test "$1" = audit', 'test "$2" = --audit-level=high',
    'test "$3" = --json', 'test "$4" = --registry=https://registry.npmjs.org/',
    'test "$5" = --ignore-scripts', 'test "$6" = --ignore-pnpmfile',
    ...['package.json', 'pnpm-workspace.yaml', '.pnpmfile.cjs', '.npmrc', '.planning', '/candidate', '/home/.npmrc']
      .map(file => 'test ! -e ' + file),
    'test -z "$NPM_TOKEN$ANTHROPIC_API_KEY$OPENAI_API_KEY"', 'read -r entry < pnpm-lock.yaml',
    'test "$entry" = "known exact lock bytes"', 'read -r registry < "$NPM_CONFIG_USERCONFIG"',
    'test "$registry" = "registry=https://registry.npmjs.org/"',
    'echo \'{"advisories":{},"metadata":{"totalDependencies":1,"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0}}}\'',
  ].join('\n') + '\n';
  fs.writeFileSync(trustedAudit, script, { mode: 0o700 });
  const tools = { node: fs.realpathSync(process.execPath), npm, pnpm: trustedAudit };
  const projectVerification = { mode: 'public-pnpm-v1', localEntry: 'scripts/verify.mjs',
    toolchain: toolsIdentity(tools), store: '1'.repeat(64), metadata: '2'.repeat(64) };
  const spec = { source, journal, base, projectVerification, planningMode: 'local', phaseAudit: true,
    reviewMode: 'claude-structured-v1' };
  const coordinates = { candidate: base, tree: git(source, 'rev-parse', 'HEAD^{tree}'), planning: '3'.repeat(64) };
  fs.appendFileSync(trustedAudit, '\n# substituted tool bytes\n');
  assert.throws(() => runProjectOperation(spec, { tools }, 'audit', { inputs: projectVerification }),
    /toolchain identity changed/);
  fs.writeFileSync(trustedAudit, script);
  const receipt = await settleProjectCheck(spec, coordinates, 'audit', (claim) =>
    runProjectOperation(spec, { tools }, 'audit', claim));
  assert.match(receipt.observation, /^[a-f0-9]{64}$/);
});

test('CRG-27: the isolated named check sees only exact committed source bytes', {
  skip: process.platform !== 'linux' || process.env.GSD_RELAY_OS_ISOLATION_TEST !== '1',
}, async (t) => {
  for (const transformed of [false, true]) {
    await t.test(transformed ? 'clean Git checkout with transformed bytes' : 'exact checkout and tracked discovery', async (caseTest) => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-local-check-'));
      caseTest.after(() => fs.rmSync(parent, { recursive: true, force: true }));
      const source = path.join(parent, 'source');
      const journal = path.join(parent, 'journal');
      const npm = path.join(parent, 'npm');
      const cache = { store: path.join(parent, 'store'), metadata: path.join(parent, 'metadata') };
      for (const directory of [source, journal, npm, ...Object.values(cache)]) fs.mkdirSync(directory, { mode: 0o700 });
      fs.writeFileSync(path.join(npm, 'fixture'), '');
      git(source, 'init', '-q');
      const write = (file, bytes) => {
        fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
        fs.writeFileSync(path.join(source, file), bytes);
      };
      const commit = (message) => {
        git(source, '-c', 'core.safecrlf=false', 'add', '--all');
        git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
        return git(source, 'rev-parse', 'HEAD');
      };
      write('package.json', '{}\n');
      write('pnpm-workspace.yaml', 'packages: []\n');
      write('pnpm-lock.yaml', 'known exact lock bytes\n');
      write('.gitignore', '/node_modules/\n');
      if (transformed) write('.gitattributes', 'tests/new.test.cjs text eol=crlf\n');
      write('scripts/verify.mjs', `
        import assert from 'node:assert/strict';
        import {execFileSync, spawnSync} from 'node:child_process';
        const tracked = execFileSync('git', ['ls-files', '-z'], {encoding: 'utf8'}).split('\\0');
        const ordinary = tracked.filter(file => /^tests\\/[^/]+\\.test\\.cjs$/.test(file));
        assert.deepEqual(ordinary, ['tests/new.test.cjs']);
        assert(tracked.includes('tests/fixtures/intentional-failure.fixture.cjs'));
        const run = (...files) => spawnSync(process.execPath, ['--test', ...files], {encoding: 'utf8'});
        const positive = run();
        assert.equal(positive.status, 0, positive.stdout + positive.stderr);
        assert.match(positive.stdout, /new tracked test/);
        const negative = run('tests/fixtures/intentional-failure.fixture.cjs');
        assert.equal(negative.status, 1, negative.stdout + negative.stderr);
        assert.match(negative.stdout, /deliberate negative control/);
        console.log('tracked test passed and explicit negative probe failed as expected');
      `);
      const base = commit('Approve verification operation');
      write('tests/new.test.cjs', "require('node:test')('new tracked test', () => {});\n");
      write('tests/fixtures/intentional-failure.fixture.cjs',
        "require('node:test')('negative control', () => { throw Error('deliberate negative control'); });\n");
      const candidate = commit('Add candidate test and negative fixture');
      assert.equal(git(source, 'status', '--porcelain'), '');
      assert.equal(git(source, 'show', candidate + ':tests/new.test.cjs'),
        fs.readFileSync(path.join(source, 'tests/new.test.cjs'), 'utf8').trimEnd());

      const pnpm = path.join(parent, 'pnpm');
      fs.writeFileSync(pnpm, [
        '#!/bin/sh', 'set -eu', 'test "$1" = install', 'test "$2" = --offline', 'test "$3" = --frozen-lockfile',
        'test ! -e node_modules', 'mkdir node_modules', 'printf "{}\\n" > node_modules/.pnpm-workspace-state-v1.json',
      ].join('\n') + '\n', { mode: 0o700 });
      const tools = { node: fs.realpathSync(process.execPath), npm, pnpm };
      const projectVerification = { mode: 'public-pnpm-v1', localEntry: 'scripts/verify.mjs',
        toolchain: toolsIdentity(tools), store: hash(inventory(cache.store)), metadata: hash(inventory(cache.metadata)) };
      const spec = { source, journal, base, projectVerification, planningMode: 'local', phaseAudit: true,
        reviewMode: 'claude-structured-v1' };
      const tree = git(source, 'rev-parse', candidate + '^{tree}');
      const coordinates = { candidate, tree, planning: '3'.repeat(64) };
      const resultPath = path.join(journal, 'project-local-verification-result.json');
      const observationPath = path.join(journal, 'project-local-verification-observation.json');
      const run = () => settleProjectCheck(spec, coordinates, 'local', claim =>
        runProjectOperation(spec, { tools, cache }, 'local', claim));

      if (transformed) {
        const checkout = path.join(parent, 'clean-checkout');
        git(parent, 'clone', '--quiet', '--no-local', '--no-tags', '--single-branch', '--', source, checkout);
        assert.equal(git(checkout, 'status', '--porcelain'), '');
        assert.equal(git(checkout, 'rev-parse', 'HEAD'), candidate);
        assert.equal(git(checkout, 'rev-parse', 'HEAD^{tree}'), tree);
        assert.match(fs.readFileSync(path.join(checkout, 'tests/new.test.cjs'), 'utf8'), /\r\n$/);
        await assert.rejects(run, /Checkout bytes differ from the reviewed Git tree/);
        assert.equal(fs.existsSync(observationPath), false);
        assert.equal(fs.existsSync(resultPath), false);
        assert.equal(fs.existsSync(path.join(journal, 'project-local-verification-dispatch.json')), true);
      } else {
        assert.match((await run()).observation, /^[a-f0-9]{64}$/);
        assert.equal(fs.existsSync(resultPath), true);
        const outcome = readReceipt(observationPath);
        assert.match(outcome.stdout, /tracked test passed and explicit negative probe failed as expected/);
      }
    });
  }
});
