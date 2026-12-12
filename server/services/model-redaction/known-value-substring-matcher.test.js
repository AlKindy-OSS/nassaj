/**
 * known-value-substring-matcher (T-1801 M2, review gap I6): the in-server raw
 * multi-pattern search that finds known values the tokenizer misses.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import { createSubstringMatcher } from './known-value-substring-matcher.js';

const secret = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const spans = (matcher, text) => matcher.findAll(text).map(({ start, end }) => text.slice(start, end));
const ranges = (matcher, text) => matcher.findAll(text).map(({ start, end }) => [start, end]);
/** A char that is not `ch`, so a glued neighbour can never extend a genuine match (B-1950). */
const differentFrom = (ch) => (ch === 'X' ? 'Y' : 'X');

test('finds values glued without a separator and values with symbols outside the token class', () => {
  const glued = secret(24);
  const symbolic = `${secret(12)}!#%${secret(12)}`;
  const m = createSubstringMatcher([glued, symbolic]);
  assert.deepEqual(spans(m, `mysql -p${glued} -e x`), [glued]);
  assert.deepEqual(spans(m, `backup_${glued}.tar`), [glued]);
  assert.deepEqual(spans(m, `pw="${symbolic}"`), [symbolic]);
});

test('finds URL-encoded and base64 copies', () => {
  const value = `${secret(16)}/+&=${secret(8)}`;
  const m = createSubstringMatcher([value]);
  const encoded = encodeURIComponent(value);
  const b64 = Buffer.from(value).toString('base64');
  assert.ok(spans(m, `?q=${encoded}&x=1`).includes(encoded));
  // base64url is a prefix of padded base64 here, so both spans are reported; callers merge.
  assert.ok(spans(m, `data: ${b64}`).includes(b64));
});

test('reports every occurrence and overlapping values; nothing on clean text', () => {
  const a = secret(24);
  const b = `${a}${secret(6)}`;
  const m = createSubstringMatcher([a, b]);
  const found = spans(m, `${a} and ${b}`);
  assert.equal(found.filter((s) => s === a).length, 2, 'a, and a inside b');
  assert.equal(found.filter((s) => s === b).length, 1);
  assert.deepEqual(m.findAll('nothing here at all, just words'), []);
});

test('ineligible values are ignored; an empty matcher is cheap and returns []', () => {
  const m = createSubstringMatcher(['short', 'a'.repeat(40), null, 7]);
  assert.equal(m.size, 0);
  assert.deepEqual(m.findAll(`x${'a'.repeat(80)}`), []);
  assert.throws(() => m.findAll(42), TypeError);
});

test('linear scan: a 2 MiB text with 200 patterns finishes quickly', () => {
  const values = Array.from({ length: 200 }, () => secret(24));
  const m = createSubstringMatcher(values);
  const text = `${'x'.repeat(2 * 1024 * 1024)}${values[123]}`;
  const started = process.hrtime.bigint();
  assert.deepEqual(spans(m, text), [values[123]]);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
});

test('bounded memory (M2-1): 200 members of realistic values build in well under 32 MiB and 300 ms', () => {
  const values = [];
  for (let m = 0; m < 200; m += 1) {
    values.push(secret(81), secret(81), secret(675), secret(675), secret(675));
    values.push(crypto.randomBytes(48).toString('hex'), crypto.randomBytes(48).toString('hex'));
  }
  globalThis.gc?.();
  const before = process.memoryUsage().heapUsed;
  const started = performance.now();
  const m = createSubstringMatcher(values);
  const buildMs = performance.now() - started;
  globalThis.gc?.();
  const heapMiB = (process.memoryUsage().heapUsed - before) / 1048576;
  assert.ok(heapMiB < 32, `heap grew ${heapMiB.toFixed(1)} MiB`);
  assert.ok(buildMs < 300, `build took ${buildMs.toFixed(0)} ms`);
  const text = `${'y'.repeat(2 * 1024 * 1024)}${values[700]}z`;
  assert.deepEqual(spans(m, text), [values[700]]);
  assert.ok(m.size > 0 && m.size <= values.length * 4);
});

test('hash collisions never report a false match: every hit is verified', () => {
  const value = secret(24);
  const m = createSubstringMatcher([value]);
  const near = `${value.slice(0, -1)}${value.at(-1) === 'A' ? 'B' : 'A'}`;
  assert.deepEqual(m.findAll(`${near} ${value.slice(1)}`), []);
});

// ── M2-6: adversarial inputs must scale linearly ───────────────────────────
// Operation counts, not wall time (round-2 item 16): `measure` reports the work
// units of a scan (index probes plus compared characters).

/** Work per input character at 1 MiB and 4 MiB. */
function scaling(matcher, make) {
  const per = (size) => matcher.measure(make(size)).work / size;
  return { w1: per(1024 * 1024), w4: per(4 * 1024 * 1024) };
}

function assertLinear(name, { w1, w4 }) {
  assert.ok(w4 <= 48, `${name}: ${w4.toFixed(1)} work units per char at 4 MiB`);
  assert.ok(w4 <= w1 * 1.5 + 1, `${name}: per-char work grew ${w1.toFixed(1)} → ${w4.toFixed(1)}`);
}

const fill = (unit, size) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

test('M2-6 adversarial: 200 tokens sharing a JWT-like header, text repeating that header', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'shared-kid' })).toString('base64url');
  const values = Array.from({ length: 200 }, () => `${header}.${secret(60)}.${secret(32)}`);
  const m = createSubstringMatcher(values);
  assertLinear('shared header', scaling(m, (size) => fill(`${header}.`, size)));
  assert.equal(spans(m, `x ${values[7]} y`).at(-1), values[7]);
});

test('M2-6 adversarial: a long periodic pattern (period 16) against periodic text', () => {
  const block = secret(12).slice(0, 16);
  for (const length of [8192, 65536]) {
    const m = createSubstringMatcher([fill(block, length)]);
    assertLinear(`periodic ${length}`, scaling(m, (size) => fill(block, size)));
  }
});

test('M2-6 adversarial: 1000 patterns sharing one anchor (same last 20 chars)', () => {
  const tail = secret(15).slice(0, 20);
  const values = Array.from({ length: 1000 }, (_, i) => `${secret(18)}${'x'.repeat(i % 40)}${tail}`);
  const m = createSubstringMatcher(values);
  assertLinear('shared anchor', scaling(m, (size) => fill(`${secret(6)}${tail}`, size)));
});

test('M2-6: a value whose period is below 16 is not indexed raw (fingerprints still cover it)', () => {
  // 63 chars = 7 periods and a whole number of base64 groups, so every encoding is periodic too.
  const m = createSubstringMatcher([fill('aB3dE5gH9', 63)]);
  assert.equal(m.size, 0);
});

test('M2-6: a long value is caught whole through its indexed window', () => {
  const value = secret(1500);
  const m = createSubstringMatcher([value]);
  const text = `token="${value}" next`;
  const found = m.findAll(text);
  assert.ok(found.some(({ start, end }) => start === 7 && end === 7 + value.length), 'span covers the whole value');
});

test('round 2 (7): 16 planted rotations of a period-16 block stay linear', () => {
  const block = secret(12).slice(0, 16);
  const rotations = Array.from({ length: 16 }, (_, r) => fill(block.slice(r) + block.slice(0, r), 512));
  const m = createSubstringMatcher(rotations);
  assertLinear('rotations', scaling(m, (size) => fill(block, size)));
  for (const length of [8192, 65536]) {
    const long = Array.from({ length: 16 }, (_, r) => fill(block.slice(r) + block.slice(0, r), length));
    assertLinear(`rotations ${length}`, scaling(createSubstringMatcher(long), (size) => fill(block, size)));
  }
});

test('round 2 (8): only the last 512 chars present → exactly those are redacted, nothing before', () => {
  const value = secret(1050);
  // The char glued before the tail must differ from value.at(-513), or a genuine 513-char match
  // starts one earlier and is rightly redacted (pinned by the next test).
  const unrelated = `${secret(675).slice(0, -1)}${differentFrom(value.at(-513))}`;
  const m = createSubstringMatcher([value]);
  const text = `${unrelated}${value.slice(-512)} tail`;
  assert.deepEqual(ranges(m, text), [[unrelated.length, unrelated.length + 512]]);
});

test('round 2 (8): a glued char equal to the value\'s 513th-from-last is redacted too', () => {
  const value = secret(1050);
  // Exactly one shared char: the one before it differs, so the match stops at 899.
  const unrelated = `${secret(675).slice(0, -2)}${differentFrom(value.at(-514))}${value.at(-513)}`;
  const m = createSubstringMatcher([value]);
  const text = `${unrelated}${value.slice(-512)} tail`;
  assert.equal(unrelated.length, 900);
  assert.deepEqual(ranges(m, text), [[899, 1412]]);
});

test('round 2 (8): a long value with spaces is redacted whole, start included', () => {
  const words = Array.from({ length: 40 }, () => secret(12).slice(0, 15));
  const value = words.join(' ').slice(0, 779);
  const m = createSubstringMatcher([value]);
  const text = `pw: ${value}\n`;
  assert.ok(m.findAll(text).some(({ start, end }) => start === 4 && end === 4 + value.length));
});

test('round 2 (8): a partial prefix is matched char by char, never past the first difference', () => {
  const value = secret(900);
  const m = createSubstringMatcher([value]);
  const keep = value.length - 600;
  const text = `${differentFrom(value[keep - 1])}${value.slice(keep)}`;
  assert.deepEqual(ranges(m, text), [[1, text.length]]);
});

test('round 2 (9): base64 of a file holding the value at byte offsets 0, 1 and 2 is caught', () => {
  const value = secret(30);
  const m = createSubstringMatcher([value]);
  for (const prefix of ['K=', 'KY=', 'KEY=']) {
    const encoded = Buffer.from(`${prefix}${value}\nNEXT=1\n`).toString('base64');
    const covered = m.findAll(encoded).reduce((sum, { start, end }) => sum + (end - start), 0);
    assert.ok(covered >= Math.floor((value.length * 4) / 3) - 8, `offset ${prefix.length % 3}: ${covered} chars covered`);
  }
});

test('round 2 (12): windows are flat copies; a 60 KiB value does not stay retained', async () => {
  const v8 = await import('node:v8');
  const vm = await import('node:vm');
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  gc();
  const before = process.memoryUsage().heapUsed;
  const m = (() => createSubstringMatcher(Array.from({ length: 200 }, () => secret(45_000))))();
  gc();
  const heldMiB = (process.memoryUsage().heapUsed - before) / 1048576;
  assert.ok(heldMiB < 4, `held ${heldMiB.toFixed(1)} MiB for 200 × 60 KiB values`);
  assert.ok(m.size > 0);
});

test('round 2 (12): dropped patterns are counted', () => {
  const tail = secret(15).slice(0, 20);
  const values = Array.from({ length: 60 }, (_, i) => `${secret(18)}${'x'.repeat(i)}${tail}`);
  const m = createSubstringMatcher(values);
  assert.ok(m.dropped > 0);
});
