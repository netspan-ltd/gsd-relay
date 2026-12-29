'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const packageJson = require('../package.json');
const rawConfig = require('../orchestrator.json');
const { GSD_VERSION, RUNTIMES, validateOrchestratorConfig } = require('../orchestrator-config.js');
const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

test('v1.0.0 release candidate aligns the private package, shared pin, and operating guide', () => {
  const forbiddenManifestKeys = [
    'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
    'bundledDependencies', 'scripts', 'publishConfig',
  ];
  assert.equal(packageJson.version, '1.0.0');
  assert.equal(packageJson.private, true);
  assert.deepEqual(packageJson.bin, { 'gsd-relay': 'bin/gsd-relay.js' });
  for (const key of forbiddenManifestKeys) assert.equal(Object.hasOwn(packageJson, key), false, key);

  assert.deepEqual(rawConfig, {
    schema_version: 1,
    gsd_version: '1.21.0',
    runtimes: ['claude', 'codex'],
  });
  assert.equal(GSD_VERSION, '1.21.0');
  assert.deepEqual(RUNTIMES, ['claude', 'codex']);
  assert.deepEqual(validateOrchestratorConfig(rawConfig), {
    gsdVersion: GSD_VERSION,
    runtimes: RUNTIMES,
  });

  assert.match(readme, /npx @opengsd\/gsd-core@1\.21\.0 --claude --global/);
  assert.match(readme, /npx @opengsd\/gsd-core@1\.21\.0 --codex --global/);
  assert.match(readme, /existing.*\.planning\/ROADMAP\.md/is);
  assert.ok(readme.includes('node "$RELAY_DIR/bin/gsd-relay.js" init'));
  assert.match(readme, /\| `run` \| Continue/);
  assert.match(readme, /\| `run --once` \|/);
  assert.match(readme, /\| `run --verify-only` \|/);
  assert.doesNotMatch(readme, /@opengsd\/gsd-core@(?!1\.21\.0\b)/);
  assert.doesNotMatch(readme, /API key|pay-as-you-go|API fallback/i);
});
