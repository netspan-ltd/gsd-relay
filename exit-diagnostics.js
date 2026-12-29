'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');

const excerptLimit = 1200;
const reasonLimit = 4096;

function cleanText(value) {
  return typeof value === 'string'
    ? stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim()
    : '';
}

function auditReason(value) {
  return cleanText(value).slice(0, reasonLimit).trimEnd();
}

function runtimeDiagnostic(evidence) {
  const sources = [evidence?.result?.error, evidence?.finalMessageTail ?? evidence?.result?.result, evidence?.stderr];
  for (const source of sources) {
    const line = cleanText(source).replace(/\s+/g, ' ');
    if (line) return line.length > excerptLimit ? `…${line.slice(1 - excerptLimit)}` : line;
  }
  if (evidence?.timedOut) return 'The command timed out.';
  if (evidence?.spawnError?.code) return `Command error (${evidence.spawnError.code}).`;
  if (evidence?.signal) return `The command ended on signal ${evidence.signal}.`;
  if (Number.isInteger(evidence?.exitCode) && evidence.exitCode !== 0) {
    return `The command exited with code ${evidence.exitCode}.`;
  }
  return '';
}

function planningStopReason(repoRoot) {
  try {
    const planning = path.join(repoRoot, '.planning');
    const statePath = path.join(planning, 'STATE.md');
    if (!fs.lstatSync(planning).isDirectory() || !fs.lstatSync(statePath).isFile()) return '';
    const fd = fs.openSync(statePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
    let state;
    try {
      const buffer = Buffer.alloc(64 * 1024);
      state = buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    } finally {
      fs.closeSync(fd);
    }
    const frontMatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(state)?.[1] ?? '';
    for (const field of ['blocked_on', 'stopped_at']) {
      const scalar = new RegExp(`^${field}:[ \\t]*([^\\r\\n]*)`, 'm').exec(frontMatter)?.[1]?.trim();
      if (!scalar || /^(?:null|~|[>|][+-]?|\[\]|\{\})$/i.test(scalar)) continue;
      let reason = scalar;
      if (scalar.startsWith('"') && scalar.endsWith('"')) {
        try {
          reason = JSON.parse(scalar);
        } catch {
          reason = scalar.slice(1, -1);
        }
      } else if (scalar.startsWith("'") && scalar.endsWith("'")) {
        reason = scalar.slice(1, -1).replace(/''/g, "'");
      }
      const line = cleanText(reason).replace(/\s+/g, ' ').slice(0, excerptLimit);
      if (line) return line;
    }
  } catch {
    // Planning diagnostics are optional even when the file is missing or unreadable.
  }
  return '';
}

module.exports = { auditReason, planningStopReason, runtimeDiagnostic };
