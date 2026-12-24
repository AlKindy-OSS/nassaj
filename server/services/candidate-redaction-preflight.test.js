/** T-2273: what happens to the throwaway folder of the update's secret-hiding check. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { assertCandidateRedaction } from './candidate-redaction-preflight.js';

const createError = (code, message, status, details) => Object.assign(new Error(message), { code, status, details });
const PASSED = { code: 0, stdout: '{"problems":[],"outcome":"masked"}\n' };
const FAILED = { code: 0, stdout: '{"problems":["self_test:unmasked"],"outcome":"unmasked"}\n' };

describe('the throwaway folder of the update check', () => {
    let candidateRoot;
    let log;
    const check = (answer) => assertCandidateRedaction({
        policy: async () => ({ enabled: true, armed: true }), candidateRoot, createError,
        run: async () => answer, onOutput: (line) => log.push(line),
    });
    const failCleanup = () => mock.method(fs, 'rmSync', () => {
        throw Object.assign(new Error('directory not empty'), { code: 'ENOTEMPTY' });
    });

    beforeEach(() => {
        candidateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-redaction-'));
        log = [];
    });
    afterEach(() => {
        mock.restoreAll();
        fs.rmSync(candidateRoot, { recursive: true, force: true });
    });

    it('is removed after the check', async () => {
        await check(PASSED);
        assert.deepEqual(fs.readdirSync(candidateRoot), []);
    });

    it('a cleanup that fails is logged and does not fail a version that passed', async () => {
        const remove = failCleanup();
        await check(PASSED);
        assert.ok(remove.mock.calls[0].arguments[1].maxRetries > 0, 'a busy folder is tried again');
        assert.match(log.join(''), /could not be removed \(ENOTEMPTY\)/);
        assert.match(log.join(''), /the new version passed/);
    });

    it('a cleanup that fails does not hide the refusal of a version that failed', async () => {
        failCleanup();
        await assert.rejects(check(FAILED), { code: 'candidate_redaction_failed', details: { problems: ['self_test:unmasked'] } });
    });
});
