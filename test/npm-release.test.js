'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');
const packagePaths = ['package.json', ...manifest.files].sort();
const cli = path.join(root, manifest.bin['gsd-relay']);
const script = path.join(root, 'scripts/verify-npm-release.py');
const repo = 'netspan-ltd/gsd-relay';

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-npm-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('root CLI provides complete help and authoritative, side-effect-free version', (t) => {
  const directory = scratch(t);
  for (const command of ['claude', 'codex', 'git']) {
    fs.writeFileSync(path.join(directory, command), '#!/bin/sh\ntouch invoked\nexit 99\n', { mode: 0o755 });
  }
  const before = fs.readdirSync(directory);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: directory, env: { PATH: directory }, encoding: 'utf8',
  });
  for (const flag of ['--help', '-h']) {
    const result = run(flag);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    for (const command of ['init', 'status', 'run', 'resume', 'watchdog', 'review']) {
      assert.match(result.stdout, new RegExp('^  ' + command + '\\s+', 'm'));
    }
    assert.match(result.stdout, /--trust-project/);
    assert.match(result.stdout, /consum[e] provider allowance/);
  }
  assert.equal(run('--version').stdout, manifest.version + '\n');
  assert.equal(run('--version').status, 0);
  for (const args of [['run', '--version'], ['--version', '--selftest'], ['--bogus'], ['missing']]) {
    assert.equal(run(...args).status, 2);
  }
  assert.deepEqual(fs.readdirSync(directory), before);

  const copy = path.join(directory, 'mutable-package');
  for (const file of packagePaths) {
    const to = path.join(copy, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, file), to);
  }
  fs.writeFileSync(path.join(copy, 'package.json'), JSON.stringify({ ...manifest, version: '9.8.7' }));
  assert.equal(execFileSync(process.execPath, [path.join(copy, manifest.bin['gsd-relay']), '--version'],
    { cwd: directory, env: { PATH: directory }, encoding: 'utf8' }), '9.8.7\n');
});

test('workflow triggers keep read-only CI separate from the protected stage job', () => {
  const verify = fs.readFileSync(path.join(root, '.github/workflows/verify.yml'), 'utf8');
  const publish = fs.readFileSync(path.join(root, '.github/workflows/publish-npm.yml'), 'utf8');
  assert.match(verify, /on:\n  pull_request:\n    branches: \[main\]\n  push:\n    branches: \[main\]/);
  assert.match(verify, /name: Deterministic public checks/);
  assert.match(verify, /permissions:\n  contents: read/);
  assert.match(verify, /node-version: 26\.15\.1/);
  assert.match(verify, /persist-credentials: false/);
  assert.doesNotMatch(verify, /id-token|contents: write|secrets\.|npm stage publish/);
  assert.match(publish, /on:\n  workflow_dispatch:\n\npermissions: \{\}/);
  assert.match(publish, /environment: npm-release/);
  assert.match(publish, /    permissions:\n      contents: read\n      id-token: write/);
  assert.match(publish, /verify-npm-release\.py[\s\S]*npm stage publish/);
  assert.doesNotMatch(publish, /pull_request|npm publish|npm stage approve|NODE_AUTH_TOKEN|NPM_TOKEN/);
});

function makeRelease(t) {
  const directory = scratch(t);
  const source = path.join(directory, 'source');
  fs.mkdirSync(source);
  const cwd = { cwd: source, encoding: 'utf8' };
  const git = (...args) => execFileSync('git', args, cwd).trim();
  for (const file of packagePaths) {
    const to = path.join(source, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, file), to);
  }
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture release');
  const commit = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const tag = 'v' + manifest.version;
  const tagOid = 'b'.repeat(40);
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--offline', '--json'], cwd));
  const archive = fs.readFileSync(path.join(source, pack.filename));
  const digest = (data) => createHash('sha256').update(data).digest('hex');
  const archiveSha256 = digest(archive);
  const inventorySha256 = digest(packagePaths.map((file) => {
    const entry = path.join(source, file);
    return (fs.statSync(entry).mode & 0o777).toString(8).padStart(4, '0') + '\t' +
      digest(fs.readFileSync(entry)) + '\t' + file + '\n';
  }).join(''));
  const routes = 'repos/' + repo;
  const replies = {
    [routes + '/git/ref/tags/' + tag]: { object: { type: 'tag', sha: tagOid } },
    [routes + '/git/tags/' + tagOid]: { tag, object: { type: 'commit', sha: commit } },
    [routes + '/releases/tags/' + tag]: {
      tag_name: tag, draft: false, prerelease: false,
      assets: [{ id: 7, name: pack.filename, state: 'uploaded', size: archive.length }],
    },
  };
  const metadata = path.join(directory, 'metadata.json');
  const fake = path.join(directory, 'gh');
  fs.writeFileSync(fake, '#!/usr/bin/env python3\nimport json, os, sys\n'
    + 'target = sys.argv[-1]\nif target.endswith("/releases/assets/7"):\n'
    + '    sys.stdout.buffer.write(open(os.environ["FIXTURE_ASSET"], "rb").read())\n'
    + 'else:\n    print(json.dumps(json.load(open(os.environ["FIXTURE_METADATA"]))[target]))\n', { mode: 0o755 });
  const env = {
    PATH: directory + path.delimiter + process.env.PATH,
    FIXTURE_ASSET: path.join(source, pack.filename),
    FIXTURE_METADATA: metadata,
    GITHUB_REPOSITORY: repo,
    GITHUB_REPOSITORY_ID: '1517262752',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_PROTECTED: 'true',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/publish-npm.yml@refs/heads/main',
    GITHUB_SHA: commit,
  };
  const approval = { version: manifest.version, tagOid, commit, tree, assetId: '7', archiveSha256,
    inventorySha256, integrity: pack.integrity };
  return {
    approval, env, replies, archive, routes, tag, digest,
    run(approvalChange = {}, envChange = {}, response = replies) {
      fs.writeFileSync(metadata, JSON.stringify(response));
      const output = path.join(directory, 'selected.tgz');
      fs.rmSync(output, { force: true });
      const result = spawnSync('python3', [script, output], {
        ...cwd, env: { ...env, NPM_RELEASE_APPROVAL: JSON.stringify({ ...approval, ...approvalChange }), ...envChange },
      });
      return { ...result, bytes: fs.existsSync(output) ? fs.readFileSync(output) : null };
    },
  };
}

test('stage verifier selects only pristine approved bytes from the bound release', (t) => {
  const fixture = makeRelease(t);
  const valid = fixture.run();
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(valid.bytes, fixture.archive);
  function rejected(change, outputPattern, env = {}, response) {
    const result = fixture.run(change, env, response);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr.toString(), outputPattern);
    assert.equal(result.bytes, null);
  }

  rejected({}, /Unapproved workflow context/, { GITHUB_EVENT_NAME: 'pull_request' });
  rejected({}, /Unapproved workflow context/, { GITHUB_REF: 'refs/heads/feature' });
  rejected({}, /Unapproved workflow context/, { GITHUB_RUN_ATTEMPT: '2' });
  rejected({}, /Malformed release approval/, { NPM_RELEASE_APPROVAL: '{}' });
  rejected({ commit: 'd'.repeat(40) }, /Dispatch commit/);
  rejected({ tree: 'd'.repeat(40) }, /Checkout commit or tree/);
  rejected({ assetId: '8' }, /Release asset identity/);
  rejected({ tagOid: 'd'.repeat(40) }, /Release tag identity/);
  rejected({ integrity: 'sha512-' + 'a'.repeat(86) + '==' }, /npm integrity mismatch/);
  rejected({ inventorySha256: 'd'.repeat(64) }, /Approved inventory mismatch/);
  const otherVersion = '9.9.9';
  const otherTag = 'v' + otherVersion;
  const versionReplies = Object.fromEntries(Object.entries(fixture.replies).map(([key, value]) =>
    [key.replace(fixture.tag, otherTag), structuredClone(value)]));
  versionReplies[fixture.routes + '/git/tags/' + fixture.approval.tagOid].tag = otherTag;
  const release = versionReplies[fixture.routes + '/releases/tags/' + otherTag];
  release.tag_name = otherTag;
  release.assets[0].name = 'netspan-gsd-relay-' + otherVersion + '.tgz';
  rejected({ version: otherVersion }, /Unapproved package name or version/, {}, versionReplies);
  const substituted = Buffer.from(fixture.archive);
  substituted[substituted.length - 1] ^= 1;
  fs.writeFileSync(fixture.env.FIXTURE_ASSET, substituted);
  rejected({}, /Archive digest mismatch/);
});
