/**
 * B-2131: nothing Nassaj injects into an agy prompt may show up as the member's
 * own words. Prompts are composed by the real shared builders in the order
 * server/agy-cli.js uses and read back through the provider's transcript path.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { AGY_BRAIN_UNDER_HOME } from '@/modules/providers/list/antigravity/agy-brain-layout.js';
import { AntigravitySessionSynchronizer } from '@/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';

import { COORDINATION_LEVELS } from '../../../../../../shared/coordinationDirectives.js';
import { withRuntimeInstructions } from '../../../../../../shared/documentSharingInstructions.js';

const SESSION_ID = '22222222-3333-4444-5555-666666666666';
const PLACE = { publisherPath: '/opt/nassaj/publish.mjs', contentRoot: '/srv/pages', origin: 'https://n.example' };
const OPTIONS = { designSkillDir: '/opt/nassaj/design-tools/impeccable' };
const ASK = 'صمّم صفحة الهبوط';

/** agy-cli.js order: project instructions, then the runtime prefix and directive around them. */
function agyPrompt(userText: string, projectRules = 'Project rules.', level = 'delegate'): string {
  const command = projectRules ? `<instructions>\n${projectRules}\n</instructions>\n\n${userText}` : userText;
  return withRuntimeInstructions(command, level, PLACE, OPTIONS);
}

const wrap = (prompt: string): string => `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`;

/** agy's transcript.jsonl keeps only the head and the tail of a long USER_INPUT. */
function truncateLikeAgy(content: string, keep = 2000): string {
  assert.ok(content.length > keep * 2, 'fixture must be long enough to truncate');
  return `${content.slice(0, keep)}\n<truncated ${content.length - keep * 2} bytes>\n${content.slice(-keep)}`;
}

/** Cut inside the design block, as in the messages behind this bug. */
function keepUpToDesignBlock(content: string): number {
  return content.indexOf('<nassaj_design_skill>') + 100;
}

/** A real cut step names the cut field; `cut: false` is a text that only looks cut. */
const isCut = (content: string): boolean => /\n<truncated \d+ bytes>\n/.test(content);

async function withTranscript(
  content: string, run: (transcriptPath: string) => Promise<void>, cut = isCut(content),
): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(tmpdir(), 'agy-tags-'));
  const brainDir = path.join(homedir(), AGY_BRAIN_UNDER_HOME, SESSION_ID);
  const logs = path.join(brainDir, '.system_generated', 'logs');
  const transcriptPath = path.join(logs, 'transcript.jsonl');
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  try {
    await initializeDatabase();
    await mkdir(logs, { recursive: true });
    const line = { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2026-12-23T00:00:00Z', content, ...(cut ? { truncated_fields: ['content'] } : {}) };
    await writeFile(transcriptPath, `${JSON.stringify(line)}\n`, 'utf8');
    await run(transcriptPath);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
    await rm(brainDir, { recursive: true, force: true });
  }
}

async function bubble(content: string, cut = isCut(content)): Promise<string | undefined> {
  let shown: string | undefined;
  await withTranscript(content, async (transcriptPath) => {
    sessionsDb.createSession(SESSION_ID, 'antigravity', '/__antigravity__', undefined, undefined, undefined,
      transcriptPath);
    const history = await new AntigravitySessionsProvider().fetchHistory(SESSION_ID);
    shown = history.messages.find((message) => message.role === 'user')?.content;
  }, cut);
  return shown;
}

for (const level of COORDINATION_LEVELS) {
  test(`B-2131: a full agy prompt (${level}) shows only what the member typed`, async () => {
    assert.equal(await bubble(wrap(agyPrompt(ASK, 'Project rules.', level))), ASK);
  });
}

test('B-2131: agy truncation inside the design block leaves no injected text', async () => {
  const content = wrap(agyPrompt(ASK, 'Keep the rules.\n'.repeat(600)));
  const keep = keepUpToDesignBlock(content);
  assert.equal(await bubble(truncateLikeAgy(content, keep)), ASK);
});

test('B-2131: truncation ending inside a long message keeps its visible tail only', async () => {
  const content = wrap(agyPrompt(`${'سطر من رسالة طويلة. '.repeat(400)}النهاية`, ''));
  const shown = await bubble(truncateLikeAgy(content, keepUpToDesignBlock(content)));
  assert.ok(shown?.endsWith('النهاية'));
  assert.doesNotMatch(shown ?? '', /nassaj_|Nassaj design skill|<truncated/);
});

test('B-2131: truncation wholly inside the member message is left as agy wrote it', async () => {
  const long = `البداية ${'x'.repeat(30000)} النهاية`;
  const shown = await bubble(truncateLikeAgy(wrap(agyPrompt(long, '')), 9000));
  assert.match(shown ?? '', /^البداية x+\n<truncated \d+ bytes>\nx+ النهاية$/);
});

test('B-2131: a truncation line the member typed is their text, wherever it stands', async () => {
  for (const typed of ['<truncated 50 bytes>\nQuestion?', 'before\n<truncated 50 bytes>\n\n</instructions>\n\nafter']) {
    assert.equal(await bubble(wrap(agyPrompt(typed)), false), typed);
  }
});

test('B-2131: a kept tail that starts inside a closing tag shows only the member text', async () => {
  const content = wrap(agyPrompt(ASK, 'Keep the rules.\n'.repeat(600)));
  const closer = content.lastIndexOf('</instructions>');
  const head = content.slice(0, keepUpToDesignBlock(content));
  for (const offset of [0, 1, 3, '</instructions>'.length - 1]) {
    const tail = content.slice(closer + offset);
    assert.equal(await bubble(`${head}\n<truncated 9000 bytes>\n${tail}`), ASK, `offset ${offset}`);
  }
});

test('B-2131: tag names written in ordinary prose are kept', async () => {
  const prose = 'ما معنى <nassaj_design_skill> و</instructions> و<coordination> في السجل؟';
  assert.equal(await bubble(wrap(agyPrompt(prose))), prose);
});

test('B-2131: a truncated first prompt still titles the conversation with the member text', async () => {
  const content = wrap(agyPrompt(ASK, 'Keep the rules.\n'.repeat(600)));
  await withTranscript(truncateLikeAgy(content, keepUpToDesignBlock(content)), async (transcriptPath) => {
    await new AntigravitySessionSynchronizer().synchronizeFile(transcriptPath);
    assert.equal(sessionsDb.getSessionById(SESSION_ID)?.custom_name, ASK);
  });
});

test('B-2131 guard: every Nassaj tag declared or composed in shared/ is stripped', async () => {
  const sharedDir = new URL('../../../../../../shared/', import.meta.url);
  /** Not part of the prompt: wraps hook output and has its own stripper (hookContext.ts). */
  const exempt = new Set(['nassaj_hook_context']);
  const declared = new Set<string>();
  for (const file of await readdir(sharedDir)) {
    if (!/\.(ts|js)$/.test(file) || file.includes('.test.')) continue;
    const source = await readFile(new URL(file, sharedDir), 'utf8');
    for (const match of source.matchAll(/(?:<|TAG\s*=\s*['"`])(nassaj_[a-z_]+)/g)) declared.add(match[1]);
  }
  for (const level of COORDINATION_LEVELS) {
    for (const match of agyPrompt(ASK, '', level).matchAll(/^<([A-Za-z_-]+)>$/gm)) declared.add(match[1]);
  }
  for (const tag of declared) {
    if (exempt.has(tag)) continue;
    assert.equal(await bubble(wrap(`<${tag}>\ninjected\n</${tag}>\n\n${ASK}`)), ASK, `<${tag}> reaches the bubble`);
  }
});
