'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { GSD_VERSION, RUNTIMES, validateOrchestratorConfig } = require('../orchestrator-config.js');
const config = require('../orchestrator.json');

test('the committed configuration supplies one immutable GSD pin to both runtimes', () => {
  assert.equal(GSD_VERSION, '1.21.0');
  assert.deepEqual(RUNTIMES, ['claude', 'codex']);
  assert.equal(Object.isFrozen(RUNTIMES), true);
  assert.equal(Object.isFrozen(config), false);
  assert.deepEqual(validateOrchestratorConfig(config), {
    gsdVersion: '1.21.0',
    runtimes: ['claude', 'codex'],
  });
});

test('configuration validation rejects pin drift and schema tampering', () => {
  const valid = { schema_version: 1, gsd_version: '1.21.0', runtimes: ['claude', 'codex'] };
  const invalid = [
    {},
    { ...valid, schema_version: 2 },
    { ...valid, gsd_version: '1.21' },
    { ...valid, runtimes: ['claude'] },
    { ...valid, runtimes: ['codex', 'claude'] },
    { ...valid, runtimes: ['claude', 'claude'] },
    { ...valid, runtimes: ['claude', 'other'] },
    { ...valid, gsdVersion: '1.21.0' },
    { ...valid, runtime_versions: { claude: '1.21.0' } },
    { ...valid, runtimes: [{ name: 'claude', gsd_version: '1.21.0' }, 'codex'] },
  ];
  for (const value of invalid) {
    assert.throws(() => validateOrchestratorConfig(value));
  }
});

test('every production GSD version consumer imports the shared pin', () => {
  for (const filename of ['gsd.js', 'selftest.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', filename), 'utf8');
    assert.match(source, /require\('\.\/orchestrator-config\.js'\)/, filename);
    assert.doesNotMatch(source, /['"]1\.21\.0['"]/, filename);
  }
});
