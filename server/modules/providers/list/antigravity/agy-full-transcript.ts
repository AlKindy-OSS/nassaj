import path from 'node:path';
import readline from 'node:readline';

import { openAnchoredFile } from '@/modules/providers/shared/session-transcript-reader.js';
import { readObjectRecord } from '@/shared/utils.js';

import { AGY_FULL_TRANSCRIPT_FILE } from './agy-brain-layout.js';

type PinnedFile = Exclude<Awaited<ReturnType<typeof openAnchoredFile>>, { reason: unknown }>;
type AgyRecord = Record<string, unknown>;
type FullTexts = Map<number, AgyRecord | null>;

const MAX_FULL_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const COMPLETED_TYPES = new Set(['USER_INPUT', 'PLANNER_RESPONSE', 'SYSTEM_MESSAGE']);
const COMPLETED_FIELDS = ['content', 'thinking'];

const loggedRefusals = new Set<string>();
const LOGGED_REFUSALS_MAX = 2048;

/**
 * One line per file and reason, since history reads the same file again and again. It carries the reason
 * alone, and nothing is said of a file that is not there: older agy versions write none.
 */
function logRefusal(cutPath: string, reason: string): void {
  const key = `${cutPath}\0${reason}`;
  if (reason === 'missing' || loggedRefusals.has(key)) return;
  if (loggedRefusals.size >= LOGGED_REFUSALS_MAX) loggedRefusals.clear();
  loggedRefusals.add(key);
  console.warn('[Antigravity] full transcript refused', { reason });
}

/** Text fields of a transcript.jsonl step that agy cut and that Nassaj shows. */
function cutFieldsOf(record: AgyRecord): string[] {
  const names = record.truncated_fields;
  if (!Array.isArray(names) || !COMPLETED_TYPES.has(record.type as string)) return [];
  return COMPLETED_FIELDS.filter((field) => names.includes(field));
}

/** Cut steps by index; an index used twice identifies no step. */
function cutStepsByIndex(records: readonly AgyRecord[]): Map<number, AgyRecord> {
  const wanted = new Map<number, AgyRecord>();
  const seen = new Set<unknown>();
  for (const record of records) {
    const index = record.step_index;
    if (seen.has(index)) wanted.delete(index as number);
    else if (Number.isSafeInteger(index) && cutFieldsOf(record).length > 0) wanted.set(index as number, record);
    seen.add(index);
  }
  return wanted;
}

function parseRecord(line: string): AgyRecord | null {
  try {
    return readObjectRecord(JSON.parse(line)) ?? null;
  } catch {
    return null; // A line agy is still writing, or a damaged one.
  }
}

/** Whole texts of the wanted steps; null marks an index the full file repeats. */
async function readFullTexts(file: PinnedFile, wanted: ReadonlyMap<number, AgyRecord>): Promise<FullTexts> {
  const texts: FullTexts = new Map();
  const size = Number(file.stat.size);
  if (size === 0) return texts;
  const input = file.handle.createReadStream({ start: 0, end: size - 1, autoClose: false });
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    const full = parseRecord(line);
    const index = full?.step_index as number;
    const cut = wanted.get(index);
    if (!full || !cut) continue;
    if (texts.has(index)) {
      texts.set(index, null);
      continue;
    }
    const sameStep = full.type === cut.type && full.created_at === cut.created_at;
    const fields = sameStep ? cutFieldsOf(cut).filter((field) => typeof full[field] === 'string') : [];
    texts.set(index, Object.fromEntries(fields.map((field) => [field, full[field]])));
  }
  return texts;
}

/** The step with its whole texts; `truncated_fields` keeps only what stayed cut. */
function withFullTexts(record: AgyRecord, texts: AgyRecord): AgyRecord {
  const remaining = (record.truncated_fields as unknown[]).filter((field) => !Object.hasOwn(texts, String(field)));
  return { ...record, ...texts, truncated_fields: remaining };
}

/**
 * Replaces the texts agy cut in transcript.jsonl with the whole ones from
 * transcript_full.jsonl beside it (B-2131, B-2132). Only texts are taken: the
 * rest of a full step has another shape (native tool arguments). Whatever
 * cannot be completed is returned as given; never throws.
 *
 * @param records parsed transcript.jsonl steps
 * @param source.root realpath of the brain root that must hold the full file
 * @param source.cutPath path of the transcript.jsonl the steps came from
 */
export async function completeAgyRecords<T extends object>(
  records: readonly T[], source: { root: string; cutPath: string },
): Promise<T[]> {
  const steps = records as readonly AgyRecord[];
  const wanted = cutStepsByIndex(steps);
  if (wanted.size === 0) return [...records];
  let file: PinnedFile | null = null;
  try {
    const opened = await openAnchoredFile(source.root, path.join(path.dirname(source.cutPath), AGY_FULL_TRANSCRIPT_FILE));
    if ('reason' in opened) {
      logRefusal(source.cutPath, opened.reason);
      return [...records];
    }
    file = opened;
    if (file.stat.size > BigInt(MAX_FULL_TRANSCRIPT_BYTES)) {
      logRefusal(source.cutPath, 'over_size_limit');
      return [...records];
    }
    const texts = await readFullTexts(file, wanted);
    return steps.map((record) => {
      const full = wanted.get(record.step_index as number) === record ? texts.get(record.step_index as number) : null;
      return full ? withFullTexts(record, full) : record;
    }) as T[];
  } catch {
    return [...records];
  } finally {
    await file?.handle.close().catch(() => undefined);
  }
}
