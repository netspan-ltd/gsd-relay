'use strict';

const config = require('./orchestrator.json');

const EXPECTED_KEYS = ['gsd_version', 'runtimes', 'schema_version'];
const EXPECTED_RUNTIMES = ['claude', 'codex'];
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function configError(message) {
  return new TypeError(`Invalid orchestrator configuration: ${message}`);
}

function validateOrchestratorConfig(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw configError('expected an object');
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== EXPECTED_KEYS.length || keys.some((key, index) => key !== EXPECTED_KEYS[index])) {
    throw configError('expected only schema_version, gsd_version, and runtimes');
  }
  if (value.schema_version !== 1) throw configError('expected schema_version 1');
  if (typeof value.gsd_version !== 'string' || !SEMVER.test(value.gsd_version)) {
    throw configError('expected a canonical gsd_version');
  }
  if (!Array.isArray(value.runtimes) || value.runtimes.length !== EXPECTED_RUNTIMES.length ||
      value.runtimes.some((runtime, index) => runtime !== EXPECTED_RUNTIMES[index])) {
    throw configError('expected the Claude and Codex runtimes exactly once');
  }
  return Object.freeze({
    gsdVersion: value.gsd_version,
    runtimes: Object.freeze([...value.runtimes]),
  });
}

const validated = validateOrchestratorConfig(config);
const GSD_VERSION = validated.gsdVersion;
const RUNTIMES = validated.runtimes;

module.exports = Object.freeze({ GSD_VERSION, RUNTIMES, validateOrchestratorConfig });
