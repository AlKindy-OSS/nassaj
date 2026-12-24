/**
 * B-1902 acceptance (owner's terms): "I am the owner and should be owner over ALL
 * projects." In 'all' mode the ACTIVE platform owner continues a Claude conversation
 * another user spawned, in a project he neither created nor belongs to: he is a
 * shared session writer, so the launch is a shared resume through the transcript
 * bridge and his turn reaches the one recorded file (no conversation_not_found).
 * Owner only: a disabled owner, an admin (ADR-089: admin gains nothing) and a plain
 * non-member stay refused.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import type { WebSocketWriter } from '@/modules/websocket/services/websocket-writer.service.js';

import { reviewEnvelopeDatabaseLinkStubs } from '../../../../tests/helpers/review-envelope-link-stubs.js';
import { chatImageStoreDatabaseLinkStubs } from '../../../../tests/helpers/chat-image-store-link-stubs.js';

import { mockProjectFolders } from './__tests__/mock-project-folders.js';
import { dispatchAuthorizedProviderCommand } from './chat-websocket.permission-test-helper.js';

const BASE = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'nassaj-shared-owner-')));
process.env.WORKSPACES_ROOT = BASE;
(os as { homedir: () => string }).homedir = () => BASE;
delete process.env.PROJECT_MEMBERSHIP_ENFORCE; // 'all' mode (boot default)

const OWNER = 1;
const CREATOR = 2;
const ADMIN = 3;
const PLAIN = 4;
const DISABLED_OWNER = 5;
const SESSION_ID = 'shared-writer-owner-1';

const roles = new Map<number, string>([
  [OWNER, 'owner'], [CREATOR, 'user'], [ADMIN, 'admin'], [PLAIN, 'user'], [DISABLED_OWNER, 'owner'],
]);
const activeOwner = (userId: number | null) => userId === OWNER;

type SessionRow = { session_id: string; project_path: string; provider: string; jsonl_path: string | null };
let sessionRow: SessionRow | null = null;
let projectPath = '';

const projectAt = (candidate: string) => (candidate === projectPath
    ? { project_id: 'project-odoo', created_by: CREATOR } : null);
await mockProjectFolders(projectAt);
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: {
      getProjectPath: projectAt,
      isProjectVisibleToUser: () => true,
      // Mirrors the real mode-'all' rule: creator, the active platform owner (B-1902), and an
      // unadded admin for launching only (ADR-282 §3).
      isProjectWritableByUser: (_projectId: string, userId: number, act?: string) => userId === CREATOR
        || activeOwner(userId) || (act === 'launch' && userId === ADMIN),
    },
    projectMembersDb: { getRole: () => null },
    participantsDb: {
      resolveStrictSpawnOwnerUserId: () => CREATOR,
      isParticipant: () => false,
      getOwnersBySessionIds: () => [{ sessionId: SESSION_ID, avatarUrl: null, userId: CREATOR, username: 'creator' }],
      hasSpawnConsent: () => false,
    },
    sessionsDb: { getSessionById: (id: string) => (sessionRow?.session_id === id ? sessionRow : null) },
    sessionWorkspaceModesDb: {
      readLegacyEligibility: () => ({ mode: 'legacy_shared' }),
      markOverlay: () => undefined,
      markShared: () => undefined,
    },
    sessionOutcomesDb: {},
    canAccessProject: () => false,
    userIsActivePlatformOwner: activeOwner,
    userDb: {
      getUserById: (id: number) => (roles.has(id) ? { id, role: roles.get(id) } : undefined),
      getFirstUser: () => null,
    },
  },
});

const service = await import('./chat-websocket.service.js');
// eslint-disable-next-line boundaries/dependencies -- the full providers barrel needs exports this DB mock omits.
const bridge = await import('../../providers/list/claude/claude-resume-bridge.js');
bridge.configureClaudeResumeBridge({ isSharedWriter: service.isSharedSessionWriter });
const dispatchProviderCommand = dispatchAuthorizedProviderCommand.bind(null, service.dispatchProviderCommand as never);

type Frame = Record<string, unknown>;
type Seen = { options?: Frame; refusal?: string; wrote?: boolean };

const encode = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/gu, '-');
const configDirOf = (userId: number) => path.join(BASE, '.nassaj-users', String(userId), '.claude');

/** Emulated CLI turn: the real bridge as claude-sdk.js calls it, then an append where the CLI writes. */
function emulatedClaude(userId: number, seen: Seen) {
  return async (_command: string, options: Frame, runtimeWriter: WebSocketWriter) => {
    seen.options = options;
    try {
      await bridge.ensureClaudeResumeReachable({
        sessionId: SESSION_ID, recordedJsonlPath: sessionRow?.jsonl_path ?? null, runCwd: String(options.cwd),
        configDir: configDirOf(userId), sharedResume: options.sharedResume === true, userId,
      });
    } catch (error) {
      seen.refusal = (error as { code?: string }).code;
      return;
    }
    const dir = path.join(configDirOf(userId), 'projects', encode(String(options.cwd)));
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${SESSION_ID}.jsonl`), `${JSON.stringify({ author: userId })}\n`);
    seen.wrote = true;
    runtimeWriter.send({ kind: 'complete', success: true, sessionId: SESSION_ID });
  };
}

async function resume(userId: number): Promise<Seen> {
  const seen: Seen = {};
  const writer = { send: () => undefined } as unknown as WebSocketWriter;
  const dependencies = {
    getSessionProvider: () => (sessionRow ? 'claude' : null),
    getActiveClaudeSDKSessions: () => [],
    queryClaudeSDK: emulatedClaude(userId, seen),
  } as never;
  await dispatchProviderCommand('claude-command', {
    command: 'continue', options: { cwd: projectPath, sessionId: SESSION_ID, resume: true, clientMsgId: `m-${userId}-${Date.now()}` },
  }, writer, dependencies, userId);
  return seen;
}

/** A legacy_shared Claude conversation spawned by CREATOR, recorded in his own tree. */
function withCreatorConversation(run: (recorded: string) => Promise<void>) {
  return async () => {
    projectPath = fs.mkdtempSync(path.join(BASE, 'project-'));
    const recorded = path.join(configDirOf(CREATOR), 'projects', encode(projectPath), `${SESSION_ID}.jsonl`);
    fs.mkdirSync(path.dirname(recorded), { recursive: true });
    fs.writeFileSync(recorded, `{"author":${CREATOR}}\n`);
    for (const userId of [OWNER, ADMIN, PLAIN, DISABLED_OWNER]) {
      fs.mkdirSync(path.join(configDirOf(userId), 'projects'), { recursive: true });
    }
    sessionRow = { session_id: SESSION_ID, project_path: projectPath, provider: 'claude', jsonl_path: recorded };
    try {
      await run(recorded);
    } finally {
      sessionRow = null;
      fs.rmSync(path.join(BASE, '.nassaj-users'), { recursive: true, force: true });
      fs.rmSync(projectPath, { recursive: true, force: true });
    }
  };
}

test.after(() => fs.rmSync(BASE, { recursive: true, force: true }));

test('B-1902: the active owner continues another user\'s conversation as a shared writer (all mode)',
  withCreatorConversation(async (recorded) => {
    assert.equal(service.isSharedSessionWriter(SESSION_ID, OWNER), true);
    const seen = await resume(OWNER);
    assert.equal(seen.refusal, undefined, `refused: ${seen.refusal}`);
    assert.equal(seen.options?.sharedResume, true, 'server-computed shared resume');
    assert.equal(seen.wrote, true);
    assert.match(fs.readFileSync(recorded, 'utf8'), new RegExp(`"author":${OWNER}`, 'u'),
      'the owner\'s turn reached the one recorded file');
  }));

test('B-1902: disabled owner, admin and a plain non-member are not shared writers (all mode)',
  withCreatorConversation(async () => {
    assert.equal(service.isSharedSessionWriter(SESSION_ID, DISABLED_OWNER), false, 'disabled owner');
    assert.equal(service.isSharedSessionWriter(SESSION_ID, ADMIN), false, 'admin gains nothing (ADR-089)');
    assert.equal(service.isSharedSessionWriter(SESSION_ID, PLAIN), false, 'plain non-member');
    for (const userId of [ADMIN, PLAIN]) {
      const seen = await resume(userId);
      assert.notEqual(seen.options?.sharedResume, true, `user ${userId} is never a shared resume`);
    }
  }));

test('ADR-272: the platform owner continues Codex under own identity; admin role and supervision confer no grant',
  withCreatorConversation(async recorded => {
    sessionRow!.provider = 'codex';
    const calls: Frame[] = [];
    const send = async (id: number, supervised: boolean) => {
      const frames: Frame[] = [];
      await dispatchProviderCommand('codex-command', {
        command: 'continue', options: { cwd: projectPath, sessionId: SESSION_ID, resume: true, clientMsgId: 'resume-' + id },
      }, { send: (frame: Frame) => frames.push(frame) } as unknown as WebSocketWriter, {
        getSessionProvider: () => 'codex',
        cliTurnSupervisor: { supports: () => supervised, enabledCell: () => supervised },
        queryCodex: async (_: string, options: Frame) => { calls.push(options); },
      }, id);
      return frames.find(frame => frame.success === false);
    };
    assert.equal((await send(ADMIN, false))?.code, 'shared_writing_unsupported');
    for (const id of [PLAIN, DISABLED_OWNER]) assert.equal((await send(id, false))?.code, 'project_write_required');
    assert.equal((await send(OWNER, true))?.canFork, true);
    assert.equal(await send(OWNER, false), undefined);
    assert.equal(calls.length, 1);
    const check = calls[0].authorizeCodexSharedResume as () => Frame;
    assert.deepEqual(check(), { ownerId: CREATOR, userId: OWNER, sessionId: SESSION_ID, projectPath, jsonlPath: recorded });
  }));
