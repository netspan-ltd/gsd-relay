'use strict';

const { readGsdState } = require('./gsd.js');
const { EXIT_CODES } = require('./orchestrator.js');

async function watchQuotaStops({ repoRoot, readState = readGsdState, stderr = process.stderr }) {
  try {
    const state = await readState(repoRoot);
    if (state?.workRemaining === false) return EXIT_CODES.COMPLETE;
    if (state?.workRemaining !== true) throw new Error('Invalid work state');
    stderr.write('Watchdog: automatic quota restart is disabled. Use status and resume to inspect recovery.\n');
    return EXIT_CODES.NEEDS_HUMAN;
  } catch {
    stderr.write('Watchdog: public GSD work state could not be verified.\n');
    return EXIT_CODES.FAIL_SAFE;
  }
}

module.exports = { watchQuotaStops };
