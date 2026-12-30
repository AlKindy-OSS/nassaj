/**
 * B-2038 Stage 1, guard G1: the shape of the harness capability matrix.
 *
 * KNOWN_GAPS is a ratchet (reviewer I-3): the suite asserts that EXACTLY these
 * violations exist today. A new violation fails, and so does a listed one that
 * disappears without being removed from the list, so a fix must also shrink it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BODY_AXIS_IDS } from './bodyEngineMatrix.js';
import { RUN_PROVIDER_TO_HARNESS } from './harness-availability.contract.js';
import {
  HARNESS_CAPABILITIES,
  RUN_ID_CAPABILITY_OVERLAYS,
  accountTraitsOf,
  declaredCapabilitiesOf,
  harnessCapabilitiesOf,
  matrixShapeViolations,
  sharedWritingOf,
  usesCodexDeviceAuth,
} from './harness-capabilities.contract.js';
import { RETIRED_PROVIDER_IDS } from './retiredProviders.js';

/** Today's violations, each fixed by a later B-2038 stage (remove the line in the same change). */
const KNOWN_GAPS: readonly string[] = [
  // GLM sessions run on the OpenCode carrier, which refuses a non-creator; the glm id is not refused.
  'G1:overlay-widens:glm:sharedWriting',
];

describe('G1 harness capability matrix', () => {
  it('binds the pending model to the confirmed session id only for Claude', () => {
    const providers = [...BODY_AXIS_IDS, ...Object.keys(RUN_ID_CAPABILITY_OVERLAYS), 'agy', 'constructor', null];
    assert.deepEqual(providers.filter(id => declaredCapabilitiesOf(id)?.pendingModelStamp === 'confirmed_session'), ['claude']);
  });

  it('requires a Codex transcript grant only for the declared Codex provider', () => {
    const providers = [...BODY_AXIS_IDS, ...Object.keys(RUN_ID_CAPABILITY_OVERLAYS), 'agy', 'constructor', null];
    assert.deepEqual(providers.filter(id => declaredCapabilitiesOf(id)?.sharedResumeGrant === 'codex_transcript'), ['codex']);
  });

  it('only Claude and OpenCode are verified on Windows (ADR-276, T-2255)', () => {
    const providers = [...BODY_AXIS_IDS, ...Object.keys(RUN_ID_CAPABILITY_OVERLAYS), 'agy', 'constructor', null];
    assert.deepEqual(providers.filter(id => declaredCapabilitiesOf(id)?.windows === 'verified'), ['claude', 'opencode']);
  });

  it('T-2260: only Codex accepts named subscriptions via device login', () => {
    const ids = new Set([...BODY_AXIS_IDS, ...Object.keys(RUN_ID_CAPABILITY_OVERLAYS),
      ...Object.keys(RUN_PROVIDER_TO_HARNESS), ...RETIRED_PROVIDER_IDS,
      'vendor:anthropic', 'constructor', '__proto__', 'CODEX', ' codex ', null, undefined, ['codex']]);
    assert.deepEqual([...ids].filter(usesCodexDeviceAuth), ['codex']);
    assert.equal(accountTraitsOf('codex')?.namedSubscriptionLogin, 'codex_device_auth');
  });

  it('account traits (ADR-273): who follows an engine, spends another provider, or offers no choice', () => {
    const having = (trait: 'provider' | 'followsEngine' | 'startedChatsOnly' | 'usageRoute' | 'ownDirGrants') =>
      BODY_AXIS_IDS.filter(id => accountTraitsOf(id)?.[trait]);
    assert.deepEqual(BODY_AXIS_IDS.filter(id => accountTraitsOf(id) === null), ['antigravity']);
    assert.deepEqual(having('followsEngine'), ['claude']);
    assert.deepEqual(having('usageRoute'), ['claude']);
    assert.deepEqual(having('ownDirGrants'), ['claude']);
    assert.deepEqual(having('startedChatsOnly'), ['dsh']);
    assert.equal(accountTraitsOf('dsh')?.provider, 'deepseek');
    for (const id of ['agy', 'vendor:anthropic', ...RETIRED_PROVIDER_IDS, null]) assert.equal(accountTraitsOf(id), null, String(id));
  });

  it('has exactly one cell per body-axis harness, in axis order', () => {
    assert.deepEqual(Object.keys(HARNESS_CAPABILITIES), [...BODY_AXIS_IDS]);
  });

  it('has no separate scheduled mode set: a schedule offers the harness\'s own modes (owner 2026-12-17)', () => {
    const cells = [...Object.entries(HARNESS_CAPABILITIES),
      ...Object.entries(RUN_ID_CAPABILITY_OVERLAYS).map(([id, overlay]) => [id, overlay.cell] as const)];
    for (const [id, value] of cells) {
      assert.ok(!Object.prototype.hasOwnProperty.call(value, 'scheduledPermissionModes'), `${id} keeps its own scheduled modes`);
    }
  });

  it('reports exactly the known gaps (ratchet)', () => {
    assert.deepEqual([...matrixShapeViolations()].sort(), [...KNOWN_GAPS].sort());
  });

  it('no retired harness keeps a cell', () => {
    assert.deepEqual(Object.keys(HARNESS_CAPABILITIES).filter(id => RETIRED_PROVIDER_IDS.has(id)), []);
  });

  it('overlays exist only for run ids outside the axis, each with a body ceiling', () => {
    for (const [id, overlay] of Object.entries(RUN_ID_CAPABILITY_OVERLAYS)) {
      assert.ok(!BODY_AXIS_IDS.some(body => body === id), `${id} is a body; it may not have an overlay`);
      assert.ok(BODY_AXIS_IDS.some(body => body === overlay.narrows), `${id} narrows ${overlay.narrows}`);
    }
  });

  it('a run id with a harness resolves through RUN_PROVIDER_TO_HARNESS unless an overlay narrows it', () => {
    assert.equal(harnessCapabilitiesOf('agy'), HARNESS_CAPABILITIES.antigravity);
    assert.equal(harnessCapabilitiesOf('glm'), RUN_ID_CAPABILITY_OVERLAYS.glm.cell);
    for (const runId of Object.keys(RUN_PROVIDER_TO_HARNESS)) {
      assert.notEqual(harnessCapabilitiesOf(runId), null, runId);
    }
  });

  it('an alias has no declared cell of its own', () => {
    assert.equal(declaredCapabilitiesOf('agy'), null);
    assert.equal(declaredCapabilitiesOf('codex'), HARNESS_CAPABILITIES.codex);
  });

  it('an unknown or inherited-property id resolves to nothing', () => {
    for (const id of ['future-body', 'toString', '__proto__', '', null, undefined, 42]) {
      assert.equal(harnessCapabilitiesOf(id), null, String(id));
      assert.equal(declaredCapabilitiesOf(id), null, String(id));
      assert.equal(sharedWritingOf(id), 'unknown', String(id));
    }
  });

  it('shared writing keeps the three states the server used before the matrix', () => {
    assert.equal(sharedWritingOf('claude'), 'supported');
    assert.equal(sharedWritingOf('codex'), 'supported');
    for (const id of ['antigravity', 'opencode', 'dsh']) assert.equal(sharedWritingOf(id), 'creator_only', id);
    for (const id of ['cursor', 'glm', 'deepseek', 'sakana', 'agy']) assert.equal(sharedWritingOf(id), 'unknown', id);
  });

  it('claude and codex steer mid-turn; codex only on the App Server transport (B-2038)', () => {
    const native = BODY_AXIS_IDS.filter(id => HARNESS_CAPABILITIES[id].steer.midTurn === 'native');
    assert.deepEqual(native, ['claude', 'codex']);
    assert.equal(HARNESS_CAPABILITIES.codex.steer.requires, 'codex_transport_app_server');
    assert.equal(HARNESS_CAPABILITIES.claude.steer.requires, undefined);
  });
});
