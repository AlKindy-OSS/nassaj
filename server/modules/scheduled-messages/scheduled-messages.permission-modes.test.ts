/**
 * B-2043 / B-1709 (owner decision 2026-12-17: «الرسائل المجدولة تأخذ نفس أوضاع
 * الهارنس، مثل شريط المؤلف»): a scheduled message carries exactly the permission
 * modes the composer bar offers for its harness, validated at save AND at fire
 * time, and a stored mode the harness lacks is never run as another mode.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { HARNESS_CAPABILITIES } from '../../../shared/harness-capabilities.contract.js';
import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../shared/harness-availability.contract.js';
import { createScheduledTurnDispatcher } from './scheduled-messages.dispatch.js';
import {
  ScheduledMessageError,
  UNSUPPORTED_PERMISSION_MODE,
  createScheduledMessagesService,
  scheduledTurnOptions,
} from './scheduled-messages.service.js';

const ALL_MODES = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'] as const;

function refusalCode(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    assert.ok(error instanceof ScheduledMessageError, String(error));
    return `${error.code}:${error.statusCode}`;
  }
}

test('the scheduled validator accepts exactly the composer modes of each harness', () => {
  const mismatches: string[] = [];
  for (const harness of OWNER_TOGGLEABLE_HARNESS_IDS) {
    const offered = HARNESS_CAPABILITIES[harness].permissionModes;
    for (const mode of ALL_MODES) {
      const refused = refusalCode(() => scheduledTurnOptions(harness, { permissionMode: mode }));
      const expected = offered.includes(mode) ? null : `${UNSUPPORTED_PERMISSION_MODE}:400`;
      if (refused !== expected) mismatches.push(`${harness}:${mode}: got ${refused}, want ${expected}`);
    }
  }
  assert.deepEqual(mismatches, []);
});

test('Codex plan is refused with the named code; auto and bypass reach a Claude schedule', () => {
  assert.equal(UNSUPPORTED_PERMISSION_MODE, 'unsupported_permission_mode');
  assert.equal(refusalCode(() => scheduledTurnOptions('codex', { permissionMode: 'plan' })), 'unsupported_permission_mode:400');
  assert.equal(scheduledTurnOptions('codex', { permissionMode: 'bypassPermissions' }).runtime.permissionMode, 'bypassPermissions');
  for (const mode of ['auto', 'bypassPermissions', 'plan']) {
    assert.equal(scheduledTurnOptions('claude', { permissionMode: mode }).runtime.permissionMode, mode);
  }
});

test('an unknown mode string is still malformed, not a repairable choice', () => {
  assert.equal(refusalCode(() => scheduledTurnOptions('claude', { permissionMode: 'yolo' })), 'invalid_permissionMode:400');
});

type Row = Record<string, unknown> & { id: string; options: Record<string, unknown> };

function serviceWith(stored: Row, provider: string) {
  const rows = new Map([[stored.id, stored]]);
  const audits: string[] = [];
  const service = createScheduledMessagesService({
    repository: {
      getOwned: (id: string) => rows.get(id) ?? null,
      listAccessibleOwned: () => ({ messages: [...rows.values()], total: rows.size }),
      updateOwned: (id: string, _userId: number, input: { content: string; options: object; scheduledFor: string }) => {
        const next = { ...rows.get(id)!, ...input, status: 'pending' } as Row;
        rows.set(id, next);
        return next;
      },
    } as never,
    getActiveUser: () => ({ id: 1, role: 'user', authorization_generation: 1 }),
    sessionExists: () => true,
    getSessionProvider: () => provider,
    canWriteSession: () => true,
    dispatch: () => assert.fail('no delivery in this test'),
    audit: (action: string) => { audits.push(action); },
    now: () => Date.parse('2026-12-17T09:00:00.000Z'),
  });
  return { service, rows, audits };
}

const SAVED_CODEX_PLAN: Row = {
  id: 'scheduled-plan', userId: 1, sessionId: 'session-1', provider: 'codex', content: 'run the plan',
  options: { permissionMode: 'plan', mode: 'agent' }, scheduledFor: '2026-12-17T10:00:00.000Z',
  availableAt: '2026-12-17T10:00:00.000Z', status: 'failed', attempts: 1, maxAttempts: 3,
  leaseToken: null, leaseExpiresAt: null, lastErrorCode: 'unsupported_permission_mode', sentAt: null,
  createdAt: '2026-12-17T08:00:00.000Z', updatedAt: '2026-12-17T08:00:00.000Z',
};

test('a saved Codex plan schedule is listed for correction, not hidden as unreadable', () => {
  const { service } = serviceWith(structuredClone(SAVED_CODEX_PLAN), 'codex');
  const [listed] = service.list(1, {}).messages;
  assert.equal(listed.invalidOptions, undefined);
  assert.deepEqual(listed.options, { permissionMode: 'plan', mode: 'agent' });
  assert.equal(listed.provider, 'codex');
});

test('retry and edit stay blocked until the user picks a mode Codex offers', () => {
  const { service, rows, audits } = serviceWith(structuredClone(SAVED_CODEX_PLAN), 'codex');
  assert.equal(refusalCode(() => service.update(1, SAVED_CODEX_PLAN.id, {})), 'unsupported_permission_mode:400');
  assert.equal(refusalCode(() => service.update(1, SAVED_CODEX_PLAN.id, { content: 'edited' })), 'unsupported_permission_mode:400');
  assert.deepEqual(rows.get(SAVED_CODEX_PLAN.id)!.options, SAVED_CODEX_PLAN.options);
  assert.deepEqual(audits, []);
  const repaired = service.update(1, SAVED_CODEX_PLAN.id, { options: { permissionMode: 'acceptEdits', mode: 'agent' } });
  assert.deepEqual(repaired.options, { permissionMode: 'acceptEdits', mode: 'agent' });
});

test('at fire time a stored Codex plan is refused before any provider command (never runs as default)', async () => {
  const calls: unknown[] = [];
  const dispatch = createScheduledTurnDispatcher({
    getSession: () => ({ project_path: '/p', provider: 'codex' }),
    createWriter: () => ({ send() {} }),
    dispatchProviderCommand: async (...args: unknown[]) => { calls.push(args); },
    isAcceptanceFrame: () => true,
    acquireWriterLease: async () => ({ release() {} }),
    logger: { error() {} },
  } as never);
  const verdict = await dispatch(structuredClone(SAVED_CODEX_PLAN) as never, { id: 1, role: 'user', authorization_generation: 1 });
  assert.deepEqual({ ...verdict, completion: undefined }, {
    success: false, retryable: false, errorCode: 'unsupported_permission_mode', completion: undefined,
  });
  assert.deepEqual(calls, []);
});
