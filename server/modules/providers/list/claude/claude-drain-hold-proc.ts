/**
 * claude-drain-hold-proc.ts — B-1132 strict /proc reader (design 2.2b r3, C1 and H1).
 *
 * `procfsRunProcesses` (run-liveness-ledger) turns an unreadable file into "no children";
 * that is fine for a display but would prove a live task gone. Here EVERY failed read
 * (ENOENT, EACCES, ESRCH, anything), an empty thread list, or a thread that vanished
 * between `readdir` and its read answers `null`, and a `null` anywhere in a walk makes
 * the whole sample `proc-unknown`, which holds. No cmdline is ever read.
 *
 * The CLI is identified from this run's own ledger row only: same boot, recorded pid with
 * its recorded start ticks, the cage's bwrap chain walked with exactly one child per level
 * (at most MAX_WRAPPER_DEPTH), this run's tag in the final target's environ, and both
 * identities unchanged after the walk.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { RunLivenessRow } from '@/modules/database/index.js';
import { environHasExactPair } from '@/modules/execution-permissions/index.js';

import type { CliSample, ProcIdentity, ProcNode } from './claude-drain-hold-proof.js';

/** Env variable carrying the run tag (session-process-monitor PROCESS_TAG_ENV_VAR). */
const PROCESS_TAG_ENV = 'CCUI_PROCESS_TAG';
/** Same bound as the ledger's signal walk: deeper is not the cage. */
const MAX_WRAPPER_DEPTH = 3;
/** A walk larger than this is not a CLI's task tree; refuse instead of guessing. */
const MAX_DESCENDANTS = 4096;
const DEAD_STATES: ReadonlySet<string> = new Set(['Z', 'X', 'x']);

/** The file-system port (throws on any failure, like node:fs). */
export type ProcFs = {
  readdir(file: string): string[];
  readFile(file: string): Buffer;
  readlink(file: string): string;
};

const nodeProcFs: ProcFs = {
  readdir: (file) => fs.readdirSync(file),
  readFile: (file) => fs.readFileSync(file),
  readlink: (file) => fs.readlinkSync(file),
};

export type StrictProcReader = {
  children(pid: number): number[] | null;
  stat(pid: number): ProcNode | null;
  exe(pid: number): string | null;
  environ(pid: number): Buffer | null;
  bootId(): string | null;
};

const attempt = <T>(read: () => T): T | null => {
  try { return read(); } catch { return null; }
};

/** Parses `/proc/<pid>/stat` after the LAST `)` (comm may hold spaces and parens). */
function parseStat(pid: number, raw: string): ProcNode | null {
  const close = raw.lastIndexOf(')');
  if (close === -1) return null;
  const fields = raw.slice(close + 1).trim().split(/\s+/u);
  const ppid = Number(fields[1]);
  const startTicks = fields[19];
  if (!fields[0] || !Number.isSafeInteger(ppid) || !startTicks || !/^\d+$/u.test(startTicks)) return null;
  return { pid, ppid, state: fields[0], startTicks };
}

/** Builds the strict reader over a ProcFs (the real /proc by default). */
export function createStrictProcReader(procFs: ProcFs = nodeProcFs, root = '/proc'): StrictProcReader {
  const at = (...parts: Array<string | number>) => path.posix.join(root, ...parts.map(String));
  const readChildrenFile = (pid: number, tid: string): number[] | null => {
    const text = attempt(() => procFs.readFile(at(pid, 'task', tid, 'children')).toString('utf8'));
    if (text === null) return null;
    const tokens = text.trim().split(/\s+/u).filter(Boolean);
    return tokens.every((token) => /^\d+$/u.test(token)) ? tokens.map(Number) : null;
  };
  return {
    children(pid) {
      const tids = attempt(() => procFs.readdir(at(pid, 'task')));
      if (!tids || tids.length === 0) return null;
      const kids: number[] = [];
      for (const tid of tids) {
        const listed = readChildrenFile(pid, tid);
        if (listed === null) return null;
        kids.push(...listed);
      }
      return kids;
    },
    stat(pid) {
      const raw = attempt(() => procFs.readFile(at(pid, 'stat')).toString('utf8'));
      return raw === null ? null : parseStat(pid, raw);
    },
    exe: (pid) => attempt(() => procFs.readlink(at(pid, 'exe'))),
    environ: (pid) => attempt(() => procFs.readFile(at(pid, 'environ'))),
    bootId() {
      const raw = attempt(() => procFs.readFile(at('sys', 'kernel', 'random', 'boot_id')).toString('utf8').trim());
      return raw || null;
    },
  };
}

type Resolved = { ok: true; target: number; cliTicks: string; targetTicks: string }
  | { ok: false; why: 'proc-unknown' | 'identity-mismatch' };
const unknown = { ok: false, why: 'proc-unknown' } as const;
const mismatch = { ok: false, why: 'identity-mismatch' } as const;

/** Walks the cage wrappers from the recorded pid to the single CLI process. */
function walkWrappers(reader: StrictProcReader, cliPid: number): number | typeof unknown | typeof mismatch {
  let target = cliPid;
  for (let depth = 0; ; depth += 1) {
    const exe = reader.exe(target);
    if (exe === null) return unknown;
    if (path.basename(exe) !== 'bwrap') return target;
    if (depth >= MAX_WRAPPER_DEPTH) return mismatch;
    const kids = reader.children(target);
    if (kids === null) return unknown;
    if (kids.length !== 1) return mismatch;
    target = kids[0];
  }
}

/** Resolves this run's CLI from its ledger row (H1). */
function resolveCli(reader: StrictProcReader, row: RunLivenessRow, runTag: string): Resolved {
  if (!runTag || row.runTag !== runTag) return mismatch;
  const boot = reader.bootId();
  if (boot === null) return unknown;
  if (boot !== row.bootId) return mismatch;
  const cli = reader.stat(row.cliPid);
  if (!cli) return unknown;
  if (cli.startTicks !== row.cliStartTicks || DEAD_STATES.has(cli.state)) return mismatch;
  const target = walkWrappers(reader, row.cliPid);
  if (typeof target !== 'number') return target;
  const environ = reader.environ(target);
  if (!environ) return unknown;
  if (!environHasExactPair(environ, PROCESS_TAG_ENV, runTag)) return mismatch;
  const targetStat = reader.stat(target);
  if (!targetStat) return unknown;
  return { ok: true, target, cliTicks: cli.startTicks, targetTicks: targetStat.startTicks };
}

/** Every descendant of `target`, or null when any read in the walk fails. */
function readDescendants(reader: StrictProcReader, target: number): ProcNode[] | null {
  const out: ProcNode[] = [];
  const queue = [target];
  while (queue.length > 0) {
    const kids = reader.children(queue.shift() as number);
    if (kids === null) return null;
    for (const kid of kids) {
      const node = reader.stat(kid);
      if (!node || out.length >= MAX_DESCENDANTS) return null;
      out.push(node);
      if (!DEAD_STATES.has(node.state)) queue.push(kid);
    }
  }
  return out;
}

/** True when the CLI and its target still have the identities read before the walk. */
function identityUnchanged(reader: StrictProcReader, row: RunLivenessRow, resolved: { target: number;
  cliTicks: string; targetTicks: string }): boolean | null {
  const cli = reader.stat(row.cliPid);
  const target = reader.stat(resolved.target);
  if (!cli || !target) return null;
  return cli.startTicks === resolved.cliTicks && target.startTicks === resolved.targetTicks;
}

/** One tick's view of the CLI: its pid and every descendant, or why it cannot be proven. */
export function sampleCliTree(reader: StrictProcReader, row: RunLivenessRow, runTag: string): CliSample {
  const resolved = resolveCli(reader, row, runTag);
  if (!resolved.ok) return resolved;
  const descendants = readDescendants(reader, resolved.target);
  if (descendants === null) return unknown;
  const unchanged = identityUnchanged(reader, row, resolved);
  if (unchanged === null) return unknown;
  return unchanged ? { ok: true, target: resolved.target, descendants } : mismatch;
}

/**
 * The CLI's direct children (MCP servers, helpers) as identities, taken when the run's
 * ledger row is first written; null when anything is unreadable (= empty baseline).
 */
export function captureCliBaseline(reader: StrictProcReader, row: RunLivenessRow,
  runTag: string): ProcIdentity[] | null {
  const resolved = resolveCli(reader, row, runTag);
  if (!resolved.ok) return null;
  const kids = reader.children(resolved.target);
  if (kids === null) return null;
  const identities: ProcIdentity[] = [];
  for (const kid of kids) {
    const node = reader.stat(kid);
    if (!node) return null;
    identities.push({ pid: kid, startTicks: Number(node.startTicks) });
  }
  return identityUnchanged(reader, row, resolved) === true ? identities : null;
}
