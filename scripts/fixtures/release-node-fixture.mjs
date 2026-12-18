/**
 * Test-only: the release Node a phase context carries (ADR-265 A1.1). Phases run it by absolute path;
 * tests hand them the Node running the test. Production code never imports this module.
 */
import fs from 'node:fs';

export const TEST_RELEASE_NODE = Object.freeze({ path: fs.realpathSync(process.execPath), sha256: '0'.repeat(64) });
