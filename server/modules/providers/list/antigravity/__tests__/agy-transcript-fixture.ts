/**
 * Synthetic agy transcript pairs in the shape agy writes: `transcript.jsonl`
 * cuts the middle of long strings and turns tool arguments into JSON text;
 * `transcript_full.jsonl` keeps every string whole and its arguments native.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type AgyRecord = Record<string, unknown> & { step_index: number; type: string };

const LONG_FIELDS = ['content', 'thinking'];
const BASE_TIME = Date.parse('2026-12-23T00:00:00Z');

/** One uncut step with agy's usual source and a per-step time. */
export function agyStep(stepIndex: number, type: string, fields: Record<string, unknown>): AgyRecord {
  const source = type === 'USER_INPUT' ? 'USER_EXPLICIT' : type === 'SYSTEM_MESSAGE' ? 'SYSTEM' : 'MODEL';
  return {
    step_index: stepIndex, source, type, status: 'DONE',
    created_at: new Date(BASE_TIME + stepIndex * 1000).toISOString(), ...fields,
  };
}

/** The middle of `text` replaced the way agy does it. */
export function cutText(text: string, head: number, tail: number): string {
  return `${text.slice(0, head)}\n<truncated ${text.length - head - tail} bytes>\n${text.slice(text.length - tail)}`;
}

/** The `transcript.jsonl` form of a full step. */
export function cutStep(full: AgyRecord, head = 200, tail = 200): AgyRecord {
  const cut: AgyRecord = { ...full };
  const names: string[] = [];
  for (const field of LONG_FIELDS) {
    const value = full[field];
    if (typeof value !== 'string' || value.length <= head + tail) continue;
    cut[field] = cutText(value, head, tail);
    names.push(field);
  }
  if (Array.isArray(full.tool_calls)) {
    cut.tool_calls = full.tool_calls.map((call) => ({
      ...call,
      args: Object.fromEntries(Object.entries(call.args as object)
        .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])),
    }));
  }
  if (names.length > 0) cut.truncated_fields = names;
  return cut;
}

export const toJsonl = (records: readonly unknown[]): string =>
  records.map((record) => `${JSON.stringify(record)}\n`).join('');

export const wrapRequest = (prompt: string): string => `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`;

export type BrainFiles = { cutPath: string; fullPath: string };

/** Writes a brain's log files; a file given as null is not written. */
export async function writeBrain(
  brainRoot: string, brainId: string, cut: string | null, full: string | null,
): Promise<BrainFiles> {
  const logs = path.join(brainRoot, brainId, '.system_generated', 'logs');
  const files = { cutPath: path.join(logs, 'transcript.jsonl'), fullPath: path.join(logs, 'transcript_full.jsonl') };
  await mkdir(logs, { recursive: true });
  if (cut !== null) await writeFile(files.cutPath, cut, 'utf8');
  if (full !== null) await writeFile(files.fullPath, full, 'utf8');
  return files;
}
