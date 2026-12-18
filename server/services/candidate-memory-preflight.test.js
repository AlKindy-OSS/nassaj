import assert from 'node:assert/strict';
import test from 'node:test';

import { VITE_HEAP_LIMIT_MB, VITE_NON_HEAP_OVERHEAD_MB } from '../../scripts/lib/vite-build-memory.mjs';

import {
    CANDIDATE_BUILD_MEMORY_NEED_BYTES, assertCandidateBuildMemory, readMemAvailableBytes,
    resolveCandidateBuildMemoryNeedBytes,
} from './candidate-memory-preflight.js';

const MIB = 1024 * 1024;
const NEED = CANDIDATE_BUILD_MEMORY_NEED_BYTES;
const meminfo = (kb) => () => `MemTotal:       8000000 kB\nMemFree:  100 kB\nMemAvailable:   ${kb} kB\n`;

test('the need is the Vite heap limit plus its non-heap overhead, not a magic number', () => {
    assert.equal(NEED, (VITE_HEAP_LIMIT_MB + VITE_NON_HEAP_OVERHEAD_MB) * MIB);
});

test('the reader parses MemAvailable in kB into bytes', () => {
    assert.equal(readMemAvailableBytes(meminfo(2_752_512)), 2_752_512 * 1024);
});

test('the reader returns null for a missing file, a missing field or a garbled value', () => {
    assert.equal(readMemAvailableBytes(() => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); }), null);
    assert.equal(readMemAvailableBytes(() => 'MemTotal: 8000000 kB\n'), null);
    assert.equal(readMemAvailableBytes(() => 'MemAvailable: lots kB\n'), null);
});

test('exactly the need passes; one byte under it refuses (boundary)', () => {
    assert.deepEqual(assertCandidateBuildMemory(() => NEED), { checked: true, availableBytes: NEED, requiredBytes: NEED });
    assert.throws(() => assertCandidateBuildMemory(() => NEED - 1), (error) => error.code === 'candidate_memory_insufficient');
});

test('the refusal names free and needed memory in MiB and tells the user what to do', () => {
    assert.throws(() => assertCandidateBuildMemory(() => 1000 * MIB), (error) => {
        assert.equal(error.code, 'candidate_memory_insufficient');
        assert.equal(error.status, 507);
        assert.match(error.message, /1000 MiB free/);
        assert.match(error.message, new RegExp(`${VITE_HEAP_LIMIT_MB + VITE_NON_HEAP_OVERHEAD_MB} MiB needed`));
        assert.match(error.message, /[Ff]ree memory .*retry later/);
        assert.doesNotMatch(error.message, /\//, 'no slash: the job-message sanitizer folds paths');
        assert.deepEqual(error.details, { availableBytes: 1000 * MIB, requiredBytes: NEED });
        return true;
    });
});

test('an unmeasurable host fails open: the build proceeds and the skip is reported', () => {
    const lines = [];
    const result = assertCandidateBuildMemory(() => null, (line) => lines.push(line));
    assert.deepEqual(result, { checked: false, availableBytes: null, requiredBytes: NEED });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /memory pre-flight skipped/);
});

test('a throwing reader is treated as unmeasurable, not as zero memory', () => {
    const result = assertCandidateBuildMemory(() => { throw new Error('boom'); });
    assert.equal(result.checked, false);
});

test('normal pass-through with ample memory reports the figures and logs nothing', () => {
    const lines = [];
    const result = assertCandidateBuildMemory(() => 16 * 1024 * MIB, (line) => lines.push(line));
    assert.equal(result.checked, true);
    assert.deepEqual(lines, []);
});

test('ACCEPTANCE B-1949: an operator can relax the threshold with NASSAJ_UPDATE_BUILD_MIN_MEM_MB', () => {
    const env = { NASSAJ_UPDATE_BUILD_MIN_MEM_MB: '1024' };
    assert.equal(resolveCandidateBuildMemoryNeedBytes(env), 1024 * MIB);
    assert.deepEqual(assertCandidateBuildMemory(() => 1024 * MIB, undefined, undefined, env),
        { checked: true, availableBytes: 1024 * MIB, requiredBytes: 1024 * MIB });
    assert.throws(() => assertCandidateBuildMemory(() => 1023 * MIB, undefined, undefined, env),
        (error) => error.code === 'candidate_memory_insufficient' && /1024 MiB needed/.test(error.message));
});

test('an unset or empty override keeps the computed default', () => {
    assert.equal(resolveCandidateBuildMemoryNeedBytes({}), NEED);
    assert.equal(resolveCandidateBuildMemoryNeedBytes({ NASSAJ_UPDATE_BUILD_MIN_MEM_MB: '' }), NEED);
});

test('an invalid override is ignored (default kept) and reported, never silently loosening the check', () => {
    for (const bad of ['0', '-5', '1.5', 'abc', '12abc', ' 1e3', '99999999999999999999']) {
        const lines = [];
        const env = { NASSAJ_UPDATE_BUILD_MIN_MEM_MB: bad };
        assert.equal(resolveCandidateBuildMemoryNeedBytes(env, (line) => lines.push(line)), NEED, bad);
        assert.equal(lines.length, 1, bad);
        assert.match(lines[0], /NASSAJ_UPDATE_BUILD_MIN_MEM_MB/);
    }
});
