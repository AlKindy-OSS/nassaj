/**
 * B-2183: which conversation one `agy -p` process runs.
 *
 * agy prints no id in text mode, and a new folder in its brain store may belong to a sub-agent or to
 * another process of the same home. The log of the process itself names the conversation it created
 * and sends the prompt to, before the first model call, and never a sub-agent (the same two lines on
 * every version seen from 1.2.2 to 1.6.3). So Nassaj gives a new chat its own log file and reads the id there.
 */
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { openAnchoredFile } from '@/modules/providers/shared/session-transcript-reader.js';

/** The lines are among the first of the log; a longer start is not searched. */
const LOG_HEAD_BYTES = 1024 * 1024;
/** From the start of the line on: other log lines quote folder and server names, which can hold the same words. */
const CONVERSATION_LINE = new RegExp('^(?:ERROR: logging before google\\.Init: )?[IWEF]\\d{4} [\\d:.]+ +\\d+ (?:server|session|printmode)\\.go:\\d+\\] '
  + '(?:Created conversation |Print mode: conversation=)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\\b', 'gm');

/**
 * A log file for one new `agy -p` run, in agy's own log folder and named like agy's own
 * (`cli-<local time>.log`), so whatever reads or clears that folder still finds it.
 * @param brains the brain folder agy uses for this member
 */
export function agyRunLogFile(brains: string): string {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
  const stamp = local.slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  return path.join(path.dirname(brains), 'log', `cli-${stamp}-${randomUUID().slice(0, 8)}.log`);
}

/**
 * The conversations the log of a run names, each once; none while it names none (or cannot be read:
 * the file lies where the agent's own commands write). A name with a line break can forge a whole
 * line, so more than one id means that the log does not tell. Never throws.
 */
export async function readAgyRunConversations(logFile: string): Promise<string[]> {
  const folder = await fsp.realpath(path.dirname(logFile)).catch(() => null);
  if (!folder) return [];
  const opened = await openAnchoredFile(folder, path.join(folder, path.basename(logFile)));
  if ('reason' in opened) return [];
  try {
    const { buffer, bytesRead } = await opened.handle.read(Buffer.alloc(LOG_HEAD_BYTES), 0, LOG_HEAD_BYTES, 0);
    return [...new Set(Array.from(buffer.toString('utf8', 0, bytesRead).matchAll(CONVERSATION_LINE), (match) => match[1]))];
  } catch {
    return [];
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

/**
 * Asks `identify` every half second, for half a minute at most, until it answers true or the run ends:
 * agy prints nothing before its whole answer, while its log names the conversation about 0.4 s after the start.
 */
export async function askWhileSilent(identify: () => Promise<boolean>, ended: AbortSignal, { everyMs = 500, times = 60 } = {}): Promise<void> {
  try {
    for (let i = 0; i < times; i += 1) {
      await sleep(everyMs, undefined, { signal: ended, ref: false });
      if (await identify()) return;
    }
  } catch (error) {
    if (!ended.aborted) throw error;
  }
}

/** The notice of a new chat that could not be matched with its conversation. The client has its own text per code. */
export const AGY_CONVERSATION_UNIDENTIFIED = Object.freeze({
  noticeCode: 'agy_conversation_unidentified',
  noticeLevel: 'warning',
  content: 'تعذّر تحديد محادثة Antigravity التي أجابت هنا، فلا يمكن متابعة هذه المحادثة. الردّ نفسه سليم. أرسل رسالتك التالية في محادثة جديدة، وهي لا تتذكّر ما سبق.'
    + ' / The Antigravity conversation that answered here could not be identified, so this chat cannot be continued.'
    + ' The answer itself is fine. Send your next message in a new chat, which will not remember this one.',
});
