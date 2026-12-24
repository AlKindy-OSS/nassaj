import {
  isTranscriptHandle, openRunTranscript, type SessionTranscriptResult, type TranscriptRefusal,
} from '@/modules/providers/shared/session-transcript-reader.js';

import { AGY_TRANSCRIPT_FILE, agyLogFile } from './agy-brain-layout.js';

/** Opens the transcript; one that changed at that moment is tried once more. */
async function openTranscript(brains: string, conversation: string): Promise<SessionTranscriptResult> {
  const open = () => openRunTranscript({
    provider: 'antigravity', sessionId: conversation, root: brains, purpose: 'turn-metrics',
    candidate: agyLogFile(brains, conversation, AGY_TRANSCRIPT_FILE),
  });
  const opened = await open();
  return !isTranscriptHandle(opened) && opened.reason === 'changed_during_open' ? open() : opened;
}

/**
 * The transcript.jsonl text of the conversation a turn runs in, or why there is none: `missing`, else a
 * refusal. Pinned and confined to the member's brain folder (ADR-201): the file lies where the agent's
 * own commands write, so a link to another conversation or a FIFO is never read. Never throws.
 * @param brains the brain folder agy uses for this member; it may be a link itself (shared brain)
 */
export async function readAgyRunTranscript(
  brains: string, conversation: string,
): Promise<{ text: string } | { reason: TranscriptRefusal }> {
  const opened = await openTranscript(brains, conversation);
  if (!isTranscriptHandle(opened)) return opened;
  try {
    return { text: await opened.fd.readFile('utf8') };
  } catch {
    return { reason: 'io_error' };
  } finally {
    await opened.fd.close().catch(() => undefined);
  }
}
