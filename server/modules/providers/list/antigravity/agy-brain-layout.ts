import path from 'node:path';

/** Where agy files its brain store relative to the HOME it runs under (`~/.gemini/antigravity-cli/brain`). */
export const AGY_BRAIN_UNDER_HOME = path.join('.gemini', 'antigravity-cli', 'brain');

/** agy's uncut copy of a conversation, beside its transcript.jsonl (B-2131). */
export const AGY_FULL_TRANSCRIPT_FILE = 'transcript_full.jsonl';

/** What agy calls a conversation's transcript: the short one Nassaj records, and its uncut copy. */
export const AGY_TRANSCRIPT_FILE = 'transcript.jsonl';
export const AGY_TRANSCRIPT_FILES: readonly string[] = [AGY_TRANSCRIPT_FILE, AGY_FULL_TRANSCRIPT_FILE];

/** A log file of conversation `id` in the brain folder `brains`. */
export const agyLogFile = (brains: string, id: string, name: string): string => path.join(brains, id, '.system_generated', 'logs', name);

/** Where agy records the sub-agents a conversation started. */
export const agySubagentsDir = (brains: string, id: string): string => path.join(brains, id, '.system_generated', 'subagents');
