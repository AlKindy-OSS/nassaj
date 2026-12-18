/**
 * B-213 Stage 1 — the orphan run joins the display predicate at the REST egress and in
 * the history liveness overlay (the third consumer, review L3), and nowhere else.
 *
 * `isSessionProcessing = inMemoryProbe || isOrphanRunAlive`, computed only after the
 * visibility gate and only for a non-empty id; the in-memory probe alone stays the
 * answer of `isSessionRunningInMemory` (the watcher's H2 guard). Fixture rows copy the
 * shapes of session-activity.test.ts (live-derived ids and paths).
 */

import assert from 'node:assert/strict';
import test, { beforeEach, mock } from 'node:test';

const PUBLIC_PATH = '/home/dev/workspace/nassaj';
const PRIVATE_PATH = '/home/dev/Project/SampleOne';
const PUBLIC_PROJECT_ID = '00000004-0000-4000-8000-000000000004';
const PRIVATE_PROJECT_ID = '00000005-0000-4000-8000-000000000005';
const MEMBER = 1;
const OUTSIDER = 2;
const CLAUDE_SID = '00000001-0000-4000-8000-000000000001';
const PRIVATE_SID = '00000003-0000-4000-8000-000000000003';

const SESSION_ROWS: Record<string, { session_id: string; provider: string; project_path: string }> = {
  [CLAUDE_SID]: { session_id: CLAUDE_SID, provider: 'claude', project_path: PUBLIC_PATH },
  [PRIVATE_SID]: { session_id: PRIVATE_SID, provider: 'claude', project_path: PRIVATE_PATH },
};

const databaseExports = await import('@/modules/database/index.js');
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...databaseExports,
    sessionsDb: { getSessionById: (id: string) => SESSION_ROWS[id] ?? null },
    projectsDb: {
      getProjectPath: (p: string) => (p === PUBLIC_PATH ? { project_id: PUBLIC_PROJECT_ID } : p === PRIVATE_PATH ? { project_id: PRIVATE_PROJECT_ID } : null),
      isProjectVisibleToUser: (projectId: string, userId: number | null) =>
        projectId === PUBLIC_PROJECT_ID || (projectId === PRIVATE_PROJECT_ID && userId === MEMBER),
      getVisibleProjectPaths: () => [],
      isProjectWritableByUser: () => false,
    },
    participantsDb: { isParticipant: () => false, getSessionIdsForUser: () => [] },
    userDb: { getUserById: () => null, getFirstUser: () => null },
    appConfigDb: { getConfigValue: () => null, setConfigValue: () => undefined },
    auditLogDb: { record: () => undefined, append: () => undefined },
  },
});

let orphanAlive = new Set<string>();
let orphanCalls: string[] = [];
mock.module('../services/run-liveness-ledger.service.js', {
  namedExports: {
    isOrphanRunAlive: (sessionId: string) => {
      orphanCalls.push(sessionId);
      return orphanAlive.has(sessionId);
    },
  },
});

const { readSessionActivity, probeSessionLiveness, isSessionRunningInMemory, setSessionLivenessProbes } = await import(
  '../services/session-activity.service.js'
);

let inMemory = new Set<string>();
beforeEach(() => {
  orphanAlive = new Set();
  orphanCalls = [];
  inMemory = new Set();
  setSessionLivenessProbes({ claude: (id: string) => inMemory.has(id) });
});

test('REST: a reply that outlived the restart reads as processing', () => {
  orphanAlive.add(CLAUDE_SID);
  assert.deepEqual(readSessionActivity(CLAUDE_SID, MEMBER), { isProcessing: true });
  assert.equal(JSON.stringify(readSessionActivity(CLAUDE_SID, MEMBER)), '{"isProcessing":true}', 'contract unchanged');
});

test('REST: the in-memory run alone still answers as before; neither → false', () => {
  inMemory.add(CLAUDE_SID);
  assert.deepEqual(readSessionActivity(CLAUDE_SID, MEMBER), { isProcessing: true });
  inMemory.clear();
  assert.deepEqual(readSessionActivity(CLAUDE_SID, MEMBER), { isProcessing: false });
});

test('REST: an invisible session is refused before any ledger read', () => {
  orphanAlive.add(PRIVATE_SID);
  assert.deepEqual(readSessionActivity(PRIVATE_SID, OUTSIDER), { isProcessing: false });
  assert.deepEqual(readSessionActivity('', MEMBER), { isProcessing: false });
  assert.deepEqual(orphanCalls, [], 'no ledger lookup for a refused caller or an empty id');
  assert.deepEqual(readSessionActivity(PRIVATE_SID, MEMBER), { isProcessing: true }, 'the member sees it');
});

test('L3: the history liveness overlay counts the orphan as alive', () => {
  assert.equal(probeSessionLiveness(CLAUDE_SID, 'claude'), false);
  orphanAlive.add(CLAUDE_SID);
  assert.equal(probeSessionLiveness(CLAUDE_SID, 'claude'), true);
  assert.equal(probeSessionLiveness(CLAUDE_SID, 'cursor'), true, 'an unwired provider with an orphan is alive');
  orphanAlive.clear();
  assert.equal(probeSessionLiveness(CLAUDE_SID, 'cursor'), null, 'unwired and no orphan: still unknown');
});

test('H2: isSessionRunningInMemory is the in-memory probe only', () => {
  orphanAlive.add(CLAUDE_SID);
  assert.equal(isSessionRunningInMemory(CLAUDE_SID, 'claude'), false);
  inMemory.add(CLAUDE_SID);
  assert.equal(isSessionRunningInMemory(CLAUDE_SID, 'claude'), true);
  assert.equal(isSessionRunningInMemory(CLAUDE_SID, 'nope'), false);
});
