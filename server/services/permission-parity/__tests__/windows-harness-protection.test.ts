/**
 * T-2255 (ADR-276 W4): secrets stay hidden from OpenCode's model on Windows, or OpenCode does not start. The
 * server only believes that it runs on Windows here.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { MARKER_RE } from '@/services/model-redaction/model-write-guard.js';
import { createToolOutputRedactor, REDACTION_WARNINGS } from '@/services/permission-parity/tool-output-redaction.js';
import {
  assertHarnessHidesSecrets, assertNoDecidingHooks, harnessRedactionProblems, windowsRedaction,
} from '@/services/permission-parity/windows-harness-protection.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const token = `ghp_${randomBytes(18).toString('hex')}`;
/** A known value that JSON writes in another way. */
const known = `pa"ss\\wo\nrd-${randomBytes(12).toString('hex')}`;
const ready = { enabled: true, provisioned: true, stale: false, updatedAt: 1, generation: 1 };

function redactor(status: object = ready) {
  const { redactTexts } = createToolOutputRedactor({ known: { status: () => status, matcher: { has: () => false },
    substrings: { findAll: (text: string) => {
      const start = text.indexOf(known);
      return start < 0 ? [] : [{ start, end: start + known.length }];
    } } } } as never);
  return windowsRedaction(redactTexts as never);
}

describe('T-2255 redaction for OpenCode on Windows', () => {
  before(() => { Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }); });
  after(() => { Object.defineProperty(process, 'platform', platform); });

  it('a secret is found under JSON escapes, once and twice, and other texts stay as they are', async () => {
    const once = JSON.stringify({ value: known, more: 1 });
    const twice = JSON.stringify({ text: once });
    const plain = 'C:\\new\\folder "quoted\\"';
    const { texts, withheld } = await redactor()([once, twice, plain, `x ${token}`], { tool: 'mcp_x', args: {} });
    assert.equal(withheld, null);
    const [first, second, third, fourth] = texts as string[];
    for (const text of [first, second, fourth]) assert.match(text, MARKER_RE);
    for (const text of [first, second]) assert.ok(!text.includes(known.slice(-24)), text);
    assert.equal(third, plain);
    assert.ok(!fourth.includes(token));
  });


  it('withholds escaped JSON when the known set disappears on a later pass', async () => {
    let passes = 0;
    const check = windowsRedaction(async (texts) => ({
      texts, withheld: null, warning: ++passes === 2 ? REDACTION_WARNINGS.unprovisioned : null,
    }) as never);
    const result = await check([JSON.stringify(known)], {});
    assert.equal(passes, 2);
    assert.deepEqual([result.texts, result.withheld], [null, 'known_set_unavailable']);
  });

  it('without a set of known values the result is withheld, and with the switch off it passes', async () => {
    const missing = await redactor({ ...ready, provisioned: false })(['x'], {});
    assert.deepEqual([missing.texts, missing.withheld], [null, 'known_set_unavailable']);
    assert.deepEqual((await redactor({ ...ready, enabled: false })([token], {})).texts, [token]);
  });

  it('starts when a made-up token comes back masked, or when the owner switched redaction off', async () => {
    assert.deepEqual(await harnessRedactionProblems({ redact: redactor(), status: () => ready as never }), []);
    assert.deepEqual(await harnessRedactionProblems({ redact: async () => { throw new Error('not asked'); }, status: () => ({ ...ready, enabled: false }) as never }), []);
  });

  it('refuses in plain words when the check does not mask, has no set, or breaks', async () => {
    const raw = async (texts: string[]) => ({ texts, withheld: null });
    for (const [options, problem] of [
      [{ redact: raw, status: () => ready }, /self_test:masking/],
      [{ redact: redactor({ ...ready, updatedAt: null }), status: () => ({ ...ready, updatedAt: null }) }, /known_set_unavailable/],
      [{ redact: redactor({ ...ready, provisioned: false }), status: () => ({ ...ready, provisioned: false }) }, /known_set_unavailable/],
      [{ redact: redactor(), status: () => { throw new Error('no set'); } }, /self_test:failed/],
    ] as const) {
      await assert.rejects(assertHarnessHidesSecrets({ userId: null }, options as never), (error: Error & { code: string }) => {
        assert.equal(error.code, 'opencode_redaction_unavailable');
        assert.match(error.message, problem);
        assert.match(error.message, /لم يبدأ OpenCode/);
        return true;
      });
    }
  });

  it('a deadline is tried once more, and not a third time', async () => {
    for (const [misses, problems] of [[1, []], [2, ['self_test:masking']]] as const) {
      let calls = 0;
      const works = redactor();
      const redact = async (texts: string[], call: object) => ((calls += 1) <= misses ? { texts: null, withheld: 'deadline' } : works(texts, call));
      assert.deepEqual(await harnessRedactionProblems({ redact: redact as never, status: () => ready as never }), problems);
    }
  });

  it('refuses a member whose own hooks could stop something; other hooks do not matter', () => {
    const watching = (...events: string[]) => ({ watches: (event: string) => events.includes(event) });
    assert.throws(() => assertNoDecidingHooks(watching('PreToolUse', 'PermissionRequest', 'SessionEnd')),
      { code: 'opencode_member_hooks_unsupported', events: ['PreToolUse', 'PermissionRequest'] });
    assert.doesNotThrow(() => assertNoDecidingHooks(watching('SessionEnd')));
    Object.defineProperty(process, 'platform', platform);
    assert.doesNotThrow(() => assertNoDecidingHooks(watching('PreToolUse')));
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });
});
