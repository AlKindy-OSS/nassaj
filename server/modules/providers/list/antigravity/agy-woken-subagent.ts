/**
 * agy-woken-subagent (B-2165): do the run's checks reach a sub-agent of an earlier turn?
 *
 * Measured on agy 1.6.3: such a sub-agent, woken by a message or opened as a chat, loads hooks only from
 * the workspace folders it was created with. One created without Nassaj's hooks folder (in an unguarded
 * chat, by `agy -p` or an older Nassaj) has none. agy still asks the client about its commands and writes
 * and reports them over ACP, but not its web searches or the sub-agents it starts: those ran although
 * Claude's rules deny them, and nothing told Nassaj to stop. So it is neither woken nor opened. agy
 * records every sub-agent and its folders under the conversation that created it.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readRegularTextSync } from '@/services/isolation/read-regular-file-sync.js';
import { holdsAgyHooks } from '@/services/permission-parity/agy-policy-files.js';

import { AGY_BRAIN_UNDER_HOME, agySubagentsDir } from './agy-brain-layout.js';
import { AGY_BRAIN_ID_PATTERN } from './agy-session-ids.js';

/** What the model reads when it messages such a sub-agent. */
export const UNCHECKED_SUBAGENT = 'Nassaj: this sub-agent was started without the permission checks, so it cannot continue. '
  + 'Start a new sub-agent with invoke_subagent and give it the task and what is already known.';

/** The workspace folders in one record of agy's, null when there is no record here. @throws when it is unreadable */
function recordedFolders(file: string): string[] | null {
  try {
    const { workspaceUris } = JSON.parse(readRegularTextSync(file)) as { workspaceUris: string[] };
    return workspaceUris.filter((uri) => uri.startsWith('file:')).map((uri) => fileURLToPath(uri));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

/** The folders in every record of sub-agent `id`, one entry per record. @throws when one is unreadable */
async function recordsOf(home: string, id: string): Promise<string[][]> {
  const brains = path.join(home, AGY_BRAIN_UNDER_HOME);
  return (await fsp.readdir(brains)).map((parent) => recordedFolders(path.join(agySubagentsDir(brains, parent), `${id}.json`)))
    .filter((folders) => folders !== null);
}

const areChecked = (home: string, records: string[][]) => records.every((folders) => folders.some((folder) => holdsAgyHooks(home, folder)));

/**
 * Whether `conversation`, about to be opened as a chat, is a sub-agent the run's hooks do not reach. A
 * conversation without a record is a chat of its own: agy gives it the folders of this launch.
 */
export async function isUncheckedAgySubagent(home: string, conversation: string): Promise<boolean> {
  try { return !areChecked(home, await recordsOf(home, conversation)); } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * Whether the run's hooks reach the agent a message goes to: the run's own conversation, or a sub-agent
 * whose every record names a folder that holds them. Anything unknown or unreadable is not.
 * @param home the HOME agy runs with
 * @param runConversation the conversation Nassaj runs
 */
export async function isCheckedAgyRecipient(home: string, runConversation: string, recipient: unknown): Promise<boolean> {
  if (typeof recipient !== 'string' || !AGY_BRAIN_ID_PATTERN.test(recipient)) return false;
  if (recipient === runConversation) return true;
  try {
    const records = await recordsOf(home, recipient);
    return records.length > 0 && areChecked(home, records);
  } catch { return false; }
}
