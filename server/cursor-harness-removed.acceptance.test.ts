/**
 * cursor-harness-removed.acceptance.test.ts — ADR-229 amendment (owner, 2026-12-22:
 * «احذف البقايا»). The dormant Cursor harness code is deleted, server and client.
 *
 *   (a) no Cursor body code remains: neither its modules nor any harness-shaped
 *       reference outside the listed, reasoned exceptions;
 *   (b) a request that still starts a Cursor run gets `provider_removed`;
 *   (c) an old `cursor` session row breaks no list and no read, and is not deleted.
 *
 * The bare word "cursor" (pagination, database, text, mouse) is out of scope: the
 * pattern names only harness-shaped references.
 *
 * Runner:
 *   TMPDIR=/var/tmp bash scripts/run-without-core.sh \
 *     node scripts/run-isolated-node-tests.mjs server server/cursor-harness-removed.acceptance.test.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  participantsDb,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { getProjectSessionsPage } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { dispatchProviderCommand } from '@/modules/websocket/services/chat-websocket.service.js';

import { HARNESS_CAPABILITIES } from '../shared/harness-capabilities.contract.js';
import { HIDDEN_HISTORY_PROVIDER_IDS, PROVIDER_REMOVED_CODE } from '../shared/retiredProviders.js';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCANNED_ROOTS = ['server', 'shared', 'src', 'scripts'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.artifacts', 'coverage', 'design-tools']);

/**
 * Launcher-, module-, route- and path-shaped references only. A `cursor:` key or a quoted
 * 'cursor' is NOT scanned: it is also a pagination, SQL, text or mouse cursor, or an old-row
 * id. The capability matrix, the one table that must not keep such a key, is asserted below.
 */
const HARNESS_PATTERN = new RegExp([
  'cursor-agent', 'cursor-cli', 'cursorCli', 'Cursor CLI', 'spawnCursor', 'cursorSessionId',
  'Cursor(?:Sessions?(?:Active)?|Provider|Routes)\\b', 'CURSOR_PATH', 'CURSOR_FALLBACK',
  'cursor-(?:command|resume|abort|output)', '(?<![\\w)\\]])\\.cursor(?=[\'"`/])',
].join('|'));

const REDACTION = 'secret redaction or inherited-credential strip: old text and environments may still hold Cursor keys';
const REFUSAL = 'maps or sends a stale client frame that must get the typed provider_removed refusal';
const OLD_DATA = 'handles files an earlier version left behind (old transcript or old MCP entry): removal only, never a write or a run';
const HOME_GUARD = 'names ~/.cursor only to protect it or to keep it out of scans; never used to run anything';

/** Relative path → why it keeps a harness-shaped reference. A stale entry fails too. */
const ALLOWLIST: Readonly<Record<string, string>> = Object.freeze({
  'server/cursor-harness-removed.acceptance.test.ts': 'this guard',
  'scripts/fixtures/provider-leak-parent-env.mjs': REDACTION,
  'server/modules/projects/services/codebase-stats.service.ts': HOME_GUARD,
  'server/modules/projects/tests/project-delete.transcript-confinement.test.ts': OLD_DATA,
  'server/modules/providers/services/__tests__/adr259-fixture.ts': OLD_DATA,
  'server/modules/providers/services/cost/cost-ledger.claude-keys.test.ts': OLD_DATA,
  'server/modules/providers/services/mcp-placement.policy.ts': OLD_DATA,
  'server/modules/providers/services/mcp.service.ts': OLD_DATA,
  'server/modules/providers/shared/session-transcript-specs.ts': OLD_DATA,
  'server/modules/providers/tests/mcp.test.ts': OLD_DATA,
  'server/modules/websocket/services/chat-websocket.cli-turn-supervisor.integration.test.ts': REFUSAL,
  'server/modules/websocket/services/chat-websocket.codex-receipt.integration.test.ts': REFUSAL,
  'server/modules/websocket/services/chat-websocket.disabled-providers.test.ts': REFUSAL,
  'server/modules/websocket/services/chat-websocket.person-note-guard.test.ts': REFUSAL,
  'server/modules/websocket/services/chat-websocket.service.ts': REFUSAL,
  'server/modules/websocket/services/chat-websocket.shadow.test.ts': REFUSAL,
  'server/modules/websocket/services/dispatch-client-msg-id.test.ts': REFUSAL,
  'server/modules/websocket/services/shell-websocket.pty-isolation.test.ts': REFUSAL,
  'server/shared/__tests__/real-credential-guard.test.ts': HOME_GUARD,
  'server/shared/__tests__/real-credential-guard.ts': HOME_GUARD,
  'server/shared/secret-path-guard.ts': HOME_GUARD,
  'shared/retiredProviders.ts': REFUSAL,
});

const GONE = [
  'server/cursor-cli.js',
  'server/modules/providers/list/cursor',
];

function* walk(relative: string): Generator<string> {
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, relative), { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) yield* walk(child);
    else if (entry.isFile()) yield child;
  }
}

describe('(a) no Cursor body code remains', () => {
  it('its launcher and provider module are deleted, and the registry does not resolve it', () => {
    for (const relative of GONE) assert.equal(fs.existsSync(path.join(REPO_ROOT, relative)), false, `${relative} still exists`);
    assert.equal(providerRegistry.listProviders().some((provider) => provider.id === 'cursor'), false);
    assert.throws(() => providerRegistry.resolveProvider('cursor'), { code: 'UNSUPPORTED_PROVIDER' });
  });

  it('the capability matrix has no cell for a harness whose history is hidden', () => {
    assert.deepEqual(Object.keys(HARNESS_CAPABILITIES).filter((id) => HIDDEN_HISTORY_PROVIDER_IDS.has(id)), []);
  });

  it('no file keeps a harness-shaped reference outside the reasoned list, and no entry is stale', () => {
    const matching = SCANNED_ROOTS.flatMap((root) => [...walk(root)])
      .filter((relative) => HARNESS_PATTERN.test(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8')));
    assert.deepEqual(matching.filter((relative) => !Object.hasOwn(ALLOWLIST, relative)).sort(), [], 'unlisted leftovers');
    assert.deepEqual(Object.keys(ALLOWLIST).filter((relative) => !matching.includes(relative)).sort(), [], 'stale entries');
  });
});

describe('(b) a Cursor run request is refused with provider_removed', () => {
  for (const type of ['cursor-command', 'cursor-resume']) {
    it(type, async () => {
      const sent: Array<Record<string, unknown>> = [];
      const writer = { send: (payload: Record<string, unknown>) => { sent.push(payload); } };
      const dependencies = { getSessionProvider: () => null };
      await dispatchProviderCommand(type, { type, command: 'hi' } as never, writer as never, dependencies as never, null, null, { fence: null });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].code, PROVIDER_REMOVED_CODE);
      assert.equal(sent[0].success, false);
    });
  }
});

describe('(c) an old cursor row breaks no read', () => {
  const CURSOR_SESSION = '00000229-0000-4000-8000-0000000000c1';
  const CLAUDE_SESSION = '00000229-0000-4000-8000-0000000000a1';
  const projectPath = path.join(os.homedir(), 'cursor-removed-project');
  let userId = 0;
  let projectId = '';

  before(async () => {
    closeConnection();
    await initializeDatabase();
    userId = userDb.createUser('cursor-removed-owner', 'hash', 'owner').id;
    fs.mkdirSync(projectPath, { recursive: true });
    const project = projectsDb.createProjectPath(projectPath, null, userId).project;
    assert.ok(project);
    projectId = project.project_id;
    for (const [id, provider] of [[CURSOR_SESSION, 'cursor'], [CLAUDE_SESSION, 'claude']] as const) {
      sessionsDb.createSession(id, provider, projectPath, provider, '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z');
      participantsDb.recordSpawn(id, userId);
    }
  });

  after(() => {
    closeConnection();
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  it('the session list answers and keeps the other conversations', async () => {
    const page = await getProjectSessionsPage(projectId, { currentUserId: userId });
    const payload = JSON.stringify(page);
    assert.ok(payload.includes(CLAUDE_SESSION));
    assert.equal(payload.includes(CURSOR_SESSION), false, 'hidden like the other removed harnesses');
  });

  it('opening it answers provider_removed instead of throwing', async () => {
    const history = await sessionsService.fetchHistory(CURSOR_SESSION, userId);
    assert.equal((history as { unavailableReason?: string }).unavailableReason, PROVIDER_REMOVED_CODE);
  });

  it('the row is still in the database', () => {
    assert.equal(sessionsDb.getSessionById(CURSOR_SESSION)?.provider, 'cursor');
  });
});
