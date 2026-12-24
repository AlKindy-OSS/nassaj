/** T-2255: Claude does not start on Windows when the write check lets a write to its own folder pass. */
import '../shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

mock.module('./windows-write-check.js', { namedExports: { judgeWindowsWrite: () => null } });
const { MIN_WINDOWS_CLAUDE, windowsRedactionProblems } = await import('./windows-redaction.js');
const { getKnownValueService, startModelRedactionBundle } = await import('../services/model-redaction/known-value-runtime.js');
const { initializeDatabase } = await import('../modules/database/index.js');

test('without the Windows half of the write check the self-test finds the backslash path open', async () => {
    await initializeDatabase();
    startModelRedactionBundle();
    getKnownValueService().refresh('test');
    const problems = await windowsRedactionProblems({ redactionOn: true, claudeVersion: async () => MIN_WINDOWS_CLAUDE,
        // Far above the 4 seconds of production: next to other tests a new process can need longer.
        killAfterMs: 60_000 });
    assert.deepEqual(problems, ['self_test:write_check']);
});
