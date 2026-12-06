/**
 * known-value-substring-matcher (T-1801 M2, review gap I6): a multi-pattern
 * search over the RAW known values, for the in-server path only (OpenCode, dsh),
 * which holds the values in memory anyway. It finds what the tokenizer cannot:
 * values with symbols outside the token class, values glued to other text
 * (`-p<value>`, `backup_<value>.tar`) and their base64 / URL-encoded copies.
 * Callers run it in addition to redactForModel and merge the spans.
 *
 * Structure (M2-1, M2-6, round 2): linear in the text length whatever the
 * patterns are, members' planted values included.
 *  - Each pattern is indexed by its LAST ANCHOR code units. A pattern longer than
 *    WINDOW is indexed by its last WINDOW units; a verified hit then extends
 *    backwards by comparing the text char by char with the stored rest of the
 *    value (values up to FULL_FORM_MAX), never below the previous span.
 *  - The scan keeps two independent rolling prefix hashes (random bases, two
 *    moduli) in ring buffers of WINDOW+1 entries, so any candidate ending here is
 *    checked in O(1); patterns of one anchor are grouped by length (at most
 *    MAX_LENGTHS_PER_ANCHOR lengths, the rest are counted in `dropped` and left to
 *    fingerprints), longest first, at most one reported span per end position.
 *  - Exact character comparison runs under a per-scan budget (BUDGET_PER_CHAR per
 *    text char); once it is spent a double-hash match is trusted, which can only
 *    over-redact (collision odds about 2^-60 per check).
 *  - Windows with a period below MIN_PERIOD are not indexed raw.
 *  - Besides the value and its whole encodings, the base64 "cores" of the value at
 *    byte offsets 0, 1 and 2 are indexed (first and last partial group dropped), so
 *    `base64 .env` is caught wherever the value sits in the file.
 *  - Windows and rests are flat copies, so a long value's full string is not
 *    retained through a V8 sliced string.
 * Out-of-process hooks keep HMAC fingerprints; raw values never leave the server
 * process. Node built-ins only.
 */
import crypto from 'node:crypto';

import { MIN_VALUE_LENGTH, encodedVariants, isFingerprintEligible } from './host-fingerprint-set.js';

const ANCHOR = MIN_VALUE_LENGTH;
/** Longest indexed window; longer values match on their last WINDOW units, then extend. */
export const WINDOW = 512;
/** A window with a smaller period is not indexed raw. */
export const MIN_PERIOD = 16;
const MAX_LENGTHS_PER_ANCHOR = 32;
/** Values up to this length keep their rest for the backward comparison; longer ones match on the window only. */
const FULL_FORM_MAX = 8192;
const BUDGET_PER_CHAR = 8;
const BUDGET_BASE = 65536;
const MODS = [2147483647, 2147483629];

/** (a * b) mod m for a, b < 2^31 without leaving the safe-integer range. */
function mulMod(a, b, m) {
  return ((((a * (b >>> 16)) % m) * 65536) + a * (b & 0xffff)) % m;
}

function hashOf(text, base, mod) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * base + text.charCodeAt(i)) % mod;
  return hash;
}

/** A flat copy of `text` (no reference to a larger parent string). */
function flat(text) {
  return Buffer.from(text, 'utf16le').toString('utf16le');
}

/** Smallest period of `text` (KMP border). */
export function smallestPeriod(text) {
  const border = new Int32Array(text.length);
  for (let i = 1, k = 0; i < text.length; i += 1) {
    while (k > 0 && text[i] !== text[k]) k = border[k - 1];
    if (text[i] === text[k]) k += 1;
    border[i] = k;
  }
  return text.length - (text.length ? border[text.length - 1] : 0);
}

/**
 * Base64 (standard and url) of `value` as it appears inside a longer encoded
 * buffer at byte offsets 0, 1 and 2: only the groups made of value bytes alone.
 */
export function base64Cores(value) {
  const bytes = Buffer.from(value, 'utf8');
  const cores = [];
  for (let offset = 0; offset < 3; offset += 1) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    const core = encoded.slice(offset > 0 ? 4 : 0, Math.floor((offset + bytes.length) / 3) * 4);
    cores.push(core, core.replaceAll('+', '-').replaceAll('/', '_'));
  }
  return cores;
}

/** Indexable entries {window, rest, fullLength} of the eligible values, encodings and base64 cores. */
function collectEntries(values) {
  const entries = new Map();
  for (const value of values) {
    if (!isFingerprintEligible(value)) continue;
    for (const form of new Set([...encodedVariants(value), ...base64Cores(value)])) {
      if (!isFingerprintEligible(form)) continue;
      const window = form.slice(-WINDOW);
      if (entries.has(window) || smallestPeriod(window) < MIN_PERIOD) continue;
      const keepRest = form.length > WINDOW && form.length <= FULL_FORM_MAX;
      entries.set(window, {
        window: flat(window),
        rest: keepRest ? flat(form.slice(0, -WINDOW)) : '',
      });
    }
  }
  return [...entries.values()];
}

/** anchor hash → [{length, byHash: Map(h1 → entries)}] sorted longest first; extras are dropped. */
function buildIndex(entries, bases) {
  const index = new Map();
  let dropped = 0;
  for (const entry of entries) {
    const anchor = hashOf(entry.window.slice(-ANCHOR), bases[0], MODS[0]);
    const groups = index.get(anchor) ?? [];
    let group = groups.find((g) => g.length === entry.window.length);
    if (!group && groups.length >= MAX_LENGTHS_PER_ANCHOR) {
      dropped += 1;
      continue;
    }
    if (!group) {
      group = { length: entry.window.length, byHash: new Map() };
      groups.push(group);
      groups.sort((a, b) => b.length - a.length);
    }
    entry.h2 = hashOf(entry.window, bases[1], MODS[1]);
    const h1 = hashOf(entry.window, bases[0], MODS[0]);
    group.byHash.set(h1, [...(group.byHash.get(h1) ?? []), entry]);
    index.set(anchor, groups);
  }
  return { index, dropped };
}

function powers(base, mod) {
  const pow = new Float64Array(WINDOW + 1);
  pow[0] = 1;
  for (let i = 1; i <= WINDOW; i += 1) pow[i] = (pow[i - 1] * base) % mod;
  return pow;
}

/**
 * A matcher over the eligible values, their encoded forms and base64 cores.
 * @param {Iterable<unknown>} values raw known values; non-strings and ineligible values are ignored
 * @returns {{size: number, dropped: number, findAll(text: string): Array<{start: number, end: number}>,
 *   measure(text: string): {hits: Array<{start: number, end: number}>, work: number}}}
 */
export function createSubstringMatcher(values) {
  const entries = collectEntries(values);
  const bases = MODS.map(() => 65536 + crypto.randomInt(0, 2 ** 20 - 65536));
  const { index, dropped } = buildIndex(entries, bases);
  const ctx = { index, bases, pows: bases.map((base, i) => powers(base, MODS[i])) };
  const measure = (text) => {
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    return entries.length === 0 || text.length < ANCHOR ? { hits: [], work: 0 } : scan(text, ctx);
  };
  return Object.freeze({ size: entries.length - dropped, dropped, measure, findAll: (text) => measure(text).hits });
}

/** Rolling double prefix hash over the last WINDOW+1 positions. */
function createRolling({ bases, pows }) {
  const size = WINDOW + 1;
  const rings = [new Float64Array(size), new Float64Array(size)];
  return {
    push(end, code) {
      for (let i = 0; i < 2; i += 1) rings[i][end % size] = (rings[i][(end - 1) % size] * bases[i] + code) % MODS[i];
    },
    back(i, end, length) {
      const m = MODS[i];
      return (rings[i][end % size] - mulMod(rings[i][(end - length) % size], pows[i][length], m) + m) % m;
    },
  };
}

/** The verified entry ending at `end`, longest group first, or null. Spends budget on exact checks. */
function matchAt(text, end, groups, rolling, cost) {
  for (const group of groups) {
    if (group.length > end) continue;
    cost.work += 1;
    const list = group.byHash.get(rolling.back(0, end, group.length));
    if (!list) continue;
    const h2 = rolling.back(1, end, group.length);
    const entry = list.find((candidate) => candidate.h2 === h2);
    if (!entry) continue;
    if (cost.budget >= group.length) {
      cost.budget -= group.length;
      cost.work += group.length;
      if (!text.startsWith(entry.window, end - group.length)) continue;
    }
    return entry;
  }
  return null;
}

/** Span start: the window, extended backwards while the text equals the stored rest (down to `floor`). */
function extendStart(text, end, entry, floor, cost) {
  let start = end - entry.window.length;
  let k = entry.rest.length - 1;
  while (k >= 0 && start > floor) {
    if (cost.budget <= 0) return Math.max(floor, start - (k + 1));
    cost.budget -= 1;
    cost.work += 1;
    if (text.charCodeAt(start - 1) !== entry.rest.charCodeAt(k)) break;
    start -= 1;
    k -= 1;
  }
  return start;
}

/** One pass; at each end position at most one (the longest verified) span is reported. */
function scan(text, ctx) {
  const rolling = createRolling(ctx);
  const cost = { work: 0, budget: BUDGET_PER_CHAR * text.length + BUDGET_BASE };
  const hits = [];
  let floor = 0;
  for (let end = 1; end <= text.length; end += 1) {
    rolling.push(end, text.charCodeAt(end - 1));
    cost.work += 1;
    if (end < ANCHOR) continue;
    const groups = ctx.index.get(rolling.back(0, end, ANCHOR));
    if (!groups) continue;
    const entry = matchAt(text, end, groups, rolling, cost);
    if (!entry) continue;
    hits.push({ start: extendStart(text, end, entry, floor, cost), end });
    floor = end;
  }
  return { hits, work: cost.work };
}
