/**
 * ADR-269 acceptance (owner's terms, 2026-12-19): "after Claude updates to any version,
 * the owner can write in a member's conversation and the turn lands in that
 * conversation's transcript." No version string may refuse it.
 *
 * The installed CLI reports 9.9.9, a version no proof registry lists. The CLI is
 * emulated as in the ADR-173 acceptance tests: the real bridge runs as claude-sdk.js
 * calls it (no dependency overrides, so the bridge's own defaults decide), then the
 * turn is appended where the CLI writes on resume, then the post-turn link check runs.
 * A second CLI that writes by rename (replacing the writer's link) shows the runtime
 * guard: the stray file is kept, the link restored, the writer told.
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

const BASE = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'nassaj-any-cli-version-')));
process.env.WORKSPACES_ROOT = BASE;
(os as { homedir: () => string }).homedir = () => BASE;
delete process.env.PROJECT_MEMBERSHIP_ENFORCE; // 'all' mode (boot default)

const OWNER = 1;
const MEMBER = 2;
const SESSION_ID = 'shared-writer-any-version-1';
/** A version no committed proof registry lists. */
const UNREGISTERED_CLI = '9.9.9';

const roles = new Map<number, string>([[OWNER, 'owner'], [MEMBER, 'user']]);
const activeOwner = (userId: number | null) => userId === OWNER;

type SessionRow = { session_id: string; project_path: string; provider: string; jsonl_path: string | null };
let sessionRow: SessionRow | null = null;
let projectPath = '';
const audits: Array<{ event: string; metadata: Record<string, unknown> }> = [];

const projectAt = (candidate: string) => (candidate === projectPath
    ? { project_id: 'project-member', created_by: MEMBER } : null);
await mockProjectFolders(projectAt);
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...reviewEnvelopeDatabaseLinkStubs(),
    ...chatImageStoreDatabaseLinkStubs(),
    projectsDb: {
      getProjectPath: projectAt,
      isProjectVisibleToUser: () => true,
      isProjectWritableByUser: (_projectId: string, userId: number) => userId === MEMBER || activeOwner(userId),
    },
    projectMembersDb: { getRole: () => null },
    participantsDb: {
      isParticipant: () => false,
      getOwnersBySessionIds: () => [{ sessionId: SESSION_ID, avatarUrl: null, userId: MEMBER, username: 'member' }],
      hasSpawnConsent: () => false,
    },
    sessionsDb: { getSessionById: (id: string) => (sessionRow?.session_id === id ? sessionRow : null) },
    sessionWorkspaceModesDb: {
      readLegacyEligibility: () => ({ mode: 'legacy_shared' }),
      markOverlay: () => undefined,
      markShared: () => undefined,
    },
    sessionOutcomesDb: {},
    // The version-status service graph (installed CLI read) links these; never called here.
    localModelServersDb: {},
    canAccessProject: () => false,
    userIsActivePlatformOwner: activeOwner,
    userDb: {
      getUserById: (id: number) => (roles.has(id) ? { id, role: roles.get(id) } : undefined),
      getFirstUser: () => null,
    },
    auditLogDb: {
      record: (event: string, { metadata }: { metadata: Record<string, unknown> }) => { audits.push({ event, metadata }); },
    },
  },
});

// ADR-268 S6: version-status links the OpenCode 1 -> 2 crossing offer, whose adapter seam
// pulls the whole provider registry past this partial database mock. This Claude test never
// asks for an OpenCode status, so the offer is a fixed refusal.
mock.module('@/modules/providers/harness-update/opencode-crossing/crossing-deps.js', {
  namedExports: {
    openCodeCrossingOffer: () => ({ toVersion: 'unused', available: false, reason: 'not_installed' }),
  },
});
// So do its install layout and its release lookup, both for OpenCode alone.
mock.module('@/modules/providers/list/opencode/adapter/install-layout.js', {
  namedExports: { changesOpenCodeGeneration: () => false, isOpenCodeCrossed: () => false },
});
mock.module('@/modules/providers/harness-update/opencode-crossing/gen2-release.js', {
  namedExports: { OPENCODE_GEN2_PACKAGE: 'unused' },
});

// The installed Claude CLI reports the unregistered version (no real `--version` spawn).
// eslint-disable-next-line boundaries/dependencies -- the full providers barrel needs exports this DB mock omits.
const versionStatus = await import('@/modules/providers/harness-update/version-status.service.js');
versionStatus._setVersionStatusTestDeps({ runVersion: async () => UNREGISTERED_CLI });
versionStatus._resetLatestCache();

const service = await import('./chat-websocket.service.js');
// eslint-disable-next-line boundaries/dependencies -- the full providers barrel needs exports this DB mock omits.
const bridge = await import('../../providers/list/claude/claude-resume-bridge.js');
bridge.configureClaudeResumeBridge({ isSharedWriter: service.isSharedSessionWriter });
const dispatchProviderCommand = dispatchAuthorizedProviderCommand.bind(null, service.dispatchProviderCommand as never);

type Frame = Record<string, unknown>;
type CliWrite = (file: string, line: string) => void;
type Seen = { refusal?: string; check?: { state: string; strayPath?: string | null }; notices: Frame[] };

const encode = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/gu, '-');
const configDirOf = (userId: number) => path.join(BASE, '.nassaj-users', String(userId), '.claude');

/** Appends in place, as the proven CLI does. */
const appendInPlace: CliWrite = (file, line) => fs.appendFileSync(file, line);

/** Writes a new file and renames it over the transcript path (would replace a link). */
const renameOver: CliWrite = (file, line) => {
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''}${line}`);
  fs.renameSync(temp, file);
};

/** Emulated CLI turn: the bridge as claude-sdk.js calls it, the write, then the post-turn check. */
function emulatedClaude(userId: number, seen: Seen, write: CliWrite) {
  return async (_command: string, options: Frame, runtimeWriter: WebSocketWriter) => {
    let result;
    try {
      result = await bridge.ensureClaudeResumeReachable({
        sessionId: SESSION_ID, recordedJsonlPath: sessionRow?.jsonl_path ?? null, runCwd: String(options.cwd),
        configDir: configDirOf(userId), sharedResume: options.sharedResume === true, userId,
      });
    } catch (error) {
      seen.refusal = (error as { code?: string }).code;
      return;
    }
    const dir = path.join(configDirOf(userId), 'projects', encode(String(options.cwd)));
    fs.mkdirSync(dir, { recursive: true });
    write(path.join(dir, `${SESSION_ID}.jsonl`), `${JSON.stringify({ author: userId })}\n`);
    seen.check = bridge.checkClaudeResumeBridgeAfterTurn(result, {
      userId, sessionId: SESSION_ID, notify: (frame: Frame) => seen.notices.push(frame),
    });
    runtimeWriter.send({ kind: 'complete', success: true, sessionId: SESSION_ID });
  };
}

async function resume(userId: number, write: CliWrite): Promise<Seen> {
  const seen: Seen = { notices: [] };
  const writer = { send: () => undefined } as unknown as WebSocketWriter;
  const dependencies = {
    getSessionProvider: () => (sessionRow ? 'claude' : null),
    getActiveClaudeSDKSessions: () => [],
    queryClaudeSDK: emulatedClaude(userId, seen, write),
  } as never;
  await dispatchProviderCommand('claude-command', {
    command: 'continue', options: { cwd: projectPath, sessionId: SESSION_ID, resume: true, clientMsgId: `m-${userId}-${Date.now()}` },
  }, writer, dependencies, userId);
  return seen;
}

/** A legacy_shared Claude conversation the member spawned, recorded in the member's own tree. */
function withMemberConversation(run: (recorded: string) => Promise<void>) {
  return async () => {
    projectPath = fs.mkdtempSync(path.join(BASE, 'project-'));
    const recorded = path.join(configDirOf(MEMBER), 'projects', encode(projectPath), `${SESSION_ID}.jsonl`);
    fs.mkdirSync(path.dirname(recorded), { recursive: true });
    fs.writeFileSync(recorded, `{"author":${MEMBER}}\n`);
    fs.mkdirSync(path.join(configDirOf(OWNER), 'projects'), { recursive: true });
    sessionRow = { session_id: SESSION_ID, project_path: projectPath, provider: 'claude', jsonl_path: recorded };
    audits.length = 0;
    try {
      await run(recorded);
    } finally {
      sessionRow = null;
      fs.rmSync(path.join(BASE, '.nassaj-users'), { recursive: true, force: true });
      fs.rmSync(projectPath, { recursive: true, force: true });
    }
  };
}

test.after(() => {
  versionStatus._setVersionStatusTestDeps(null);
  fs.rmSync(BASE, { recursive: true, force: true });
});

test('ADR-269: on an unregistered Claude version the owner writes in a member\'s conversation and the turn lands',
  withMemberConversation(async (recorded) => {
    assert.equal(await versionStatus.readInstalledHarnessVersion('claude'), UNREGISTERED_CLI, 'installed CLI is 9.9.9');
    const inode = fs.statSync(recorded).ino;
    const seen = await resume(OWNER, appendInPlace);
    assert.equal(seen.refusal, undefined, `refused: ${seen.refusal}`);
    const lines = fs.readFileSync(recorded, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(JSON.parse(lines.at(-1) ?? '{}'), { author: OWNER }, 'the owner\'s turn is in the recorded transcript');
    assert.equal(fs.statSync(recorded).ino, inode, 'the recorded file kept its inode');
    assert.equal(seen.check?.state, 'intact');
    assert.deepEqual(seen.notices, [], 'nothing to tell the writer');
  }));

test('ADR-269: a CLI that replaces the writer\'s link keeps the stray turn, restores the link and tells the writer',
  withMemberConversation(async (recorded) => {
    const before = fs.readFileSync(recorded, 'utf8');
    const seen = await resume(OWNER, renameOver);
    assert.equal(seen.refusal, undefined, `refused: ${seen.refusal}`);
    assert.equal(seen.check?.state, 'replaced');
    assert.equal(fs.readFileSync(recorded, 'utf8'), before, 'the creator\'s file was not touched');
    const stray = String(seen.check?.strayPath);
    assert.match(fs.readFileSync(stray, 'utf8'), new RegExp(`"author":${OWNER}`, 'u'), 'the stray turn is preserved');
    const link = path.join(configDirOf(OWNER), 'projects', encode(projectPath), `${SESSION_ID}.jsonl`);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link is restored');
    assert.equal(fs.realpathSync(link), recorded);
    assert.deepEqual(audits.map((row) => row.event).filter((event) => event === 'shared_write_link_replaced'),
      ['shared_write_link_replaced']);
    assert.equal(seen.notices.length, 1);
    assert.equal(seen.notices[0]!.noticeCode, 'shared_write_link_replaced');
    assert.equal(seen.notices[0]!.audienceUserId, OWNER, 'only the writer is told');
  }));
