import fsp from 'node:fs/promises';
import path from 'node:path';

import { openFileNoFollow, PinnedOpenError, type PinnedHandle, type PinnedRefusal } from '../../shared/pinned-fd.js';

import { AGY_BRAIN_UNDER_HOME, AGY_TRANSCRIPT_FILES, agyLogFile, agySubagentsDir } from './agy-brain-layout.js';
import { completeAgyRecords } from './agy-full-transcript.js';
import { AGY_BRAIN_ID_PATTERN } from './agy-session-ids.js';

/** The end of agy's transcript in which the last reply is looked for. */
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const RECORD_SUFFIX = '.json';
const MAX_SUBAGENT_RECORDS = 5000;

type HookPayload = { conversationId: string; transcriptPath?: string };
type Refusal = PinnedRefusal | 'not_this_run' | 'too_many_subagents' | 'name_mismatch' | 'outside_tree';

/** Names in the folder where agy records a conversation's sub-agents: one `<id>.json` each, written before it stops (1.6.3). */
async function* subagentRecords(brains: string, conversation: string): AsyncGenerator<string> {
  const folder = await fsp.opendir(agySubagentsDir(brains, conversation)).catch(() => null);
  if (folder) for await (const { name } of folder) yield name;
}

/**
 * Why `id` is not taken for the run's conversation or a sub-agent below it, at any depth and from any
 * turn; null when it is. The agent's commands can write records too, so only so many are looked at.
 */
async function refusalOf(brains: string, runConversation: string | null, id: string): Promise<Refusal | null> {
  if (runConversation === null) return 'not_this_run';
  const known = new Set([runConversation]);
  let looked = 0;
  for (const parent of known) {
    if (known.has(id)) return null;
    for await (const name of subagentRecords(brains, parent)) {
      looked += 1;
      if (looked > MAX_SUBAGENT_RECORDS) return 'too_many_subagents';
      const child = path.basename(name, RECORD_SUFFIX);
      if (name.endsWith(RECORD_SUFFIX) && AGY_BRAIN_ID_PATTERN.test(child)) known.add(child);
    }
  }
  return known.has(id) ? null : 'not_this_run';
}

/**
 * Opens the transcript a payload names, pinned (ADR-201). The path comes from the payload and the file
 * lies where the agent's own commands write, so only agy's own transcript of a conversation of this run
 * is accepted. The caller closes the handle.
 */
async function openHookTranscript(
  brains: string, runConversation: string | null, { conversationId, transcriptPath }: HookPayload,
): Promise<PinnedHandle | { reason: Refusal }> {
  const name = path.basename(String(transcriptPath));
  if (!AGY_TRANSCRIPT_FILES.includes(name)) return { reason: 'name_mismatch' };
  const reason = await refusalOf(brains, runConversation, conversationId);
  if (reason) return { reason };
  const opened = await openFileNoFollow(String(transcriptPath), { pathCheckedFallback: true });
  if (opened.realpath === agyLogFile(brains, conversationId, name)) return opened;
  await opened.handle.close();
  return { reason: 'outside_tree' };
}

/** The last reply step in the end of the file, or null. */
async function lastReplyStep({ handle, stat }: PinnedHandle): Promise<Record<string, unknown> | null> {
  const size = Number(stat.size);
  const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
  for (const line of buffer.toString('utf8', 0, bytesRead).split('\n').reverse()) {
    if (!line.includes('PLANNER_RESPONSE')) continue;
    try {
      const step = JSON.parse(line);
      if (step.type === 'PLANNER_RESPONSE') return step;
    } catch { /* cut or half-written line */ }
  }
  return null;
}

/**
 * The text of the last reply of the conversation an agy Stop hook names, whole where agy cut it.
 * '' when there is none or the transcript is refused; a refusal logs one line with its reason alone.
 * @param home the HOME agy runs with
 * @param runConversation the conversation Nassaj runs, or null while it is not known
 */
export async function readAgyHookReply(home: string, runConversation: string | null, payload: HookPayload): Promise<string> {
  let handle: PinnedHandle['handle'] | undefined;
  try {
    const brains = await fsp.realpath(path.join(home, AGY_BRAIN_UNDER_HOME));
    const opened = await openHookTranscript(brains, runConversation, payload);
    if ('reason' in opened) return refused(opened.reason);
    handle = opened.handle;
    const step = await lastReplyStep(opened);
    if (!step) return '';
    const [{ content }] = await completeAgyRecords([step], { root: brains, cutPath: opened.realpath });
    return typeof content === 'string' ? content : '';
  } catch (error) {
    return refused(error instanceof PinnedOpenError ? error.reason : 'io_error');
  } finally { await handle?.close().catch(() => undefined); }
}

/** No path, text or id in the line: whoever reads the log must not learn whose chat it was. */
function refused(reason: Refusal): '' {
  console.warn('[Antigravity] hook transcript refused', { reason });
  return '';
}
