/**
 * Open-handle scan over harness data stores (T-1871 stage 3, ADR-275 C1).
 *
 * Runs only where data is copied or put back: the OpenCode 2 crossing and a rollback with data.
 * Walks `/proc/<pid>/fd/*`, readlinks each fd and matches the store files. It reports pid and
 * `comm` only and NEVER reads `cmdline` (a command line can carry secrets).
 *   - a process SEEN holding a store file → STORE_IN_USE naming it, so the owner can close it;
 *   - a process whose fd dir is unreadable (another user, a container, a non-dumpable agent)
 *     proves nothing: it is logged and never blocks.
 * A writer the scan could not see loses nothing: the copy is a consistent SQLite backup, later
 * writes stay in the live store, and a restore keeps the files it replaces aside.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { HarnessStoreHolder } from '../../../../../shared/harness-update.contract.js';

import { snapshotError } from './errors.js';

/** Scan outcome; `unreadableSameUid` is for the log, other users' processes are counted only. */
export interface OpenHandleScan {
  holders: HarnessStoreHolder[];
  unreadableSameUid: HarnessStoreHolder[];
  unreadableOtherUid: number;
}

/** Minimal /proc access, injectable for fixture trees. */
export interface ProcReader {
  listPids(): string[];
  ownerUid(pid: string): number;
  listFds(pid: string): string[];
  readFdLink(pid: string, fd: string): string;
  readComm(pid: string): string;
}

/** Options shared by the scan and the assertion. */
export interface OpenHandleOptions {
  reader?: ProcReader;
  selfUid?: number;
}

const DELETED_SUFFIX = ' (deleted)';

/** Most processes named in one refusal or log line. */
export const NAMED_PROCESS_CAP = 20;

/** ProcReader over a real (or fixture) proc root. Reads only `fd/*` links and `comm`. */
export function procFsReader(procRoot = '/proc'): ProcReader {
  return {
    listPids: () => fs.readdirSync(procRoot).filter((n) => /^\d+$/.test(n)),
    ownerUid: (pid) => fs.statSync(path.join(procRoot, pid)).uid,
    listFds: (pid) => fs.readdirSync(path.join(procRoot, pid, 'fd')),
    readFdLink: (pid, fd) => fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)),
    readComm: (pid) => fs.readFileSync(path.join(procRoot, pid, 'comm'), 'utf8').trim(),
  };
}

function errCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

const isGone = (error: unknown): boolean => errCode(error) === 'ENOENT' || errCode(error) === 'ESRCH';

/** Resolved + realpath forms of every scanned path. */
function matchSet(paths: string[]): Set<string> {
  const set = new Set<string>();
  for (const p of paths) {
    set.add(path.resolve(p));
    try {
      set.add(fs.realpathSync(p));
    } catch {
      /* absent path: resolved form only */
    }
  }
  return set;
}

function pidHolds(reader: ProcReader, pid: string, targets: Set<string>): boolean {
  for (const fd of reader.listFds(pid)) {
    let link: string;
    try {
      link = reader.readFdLink(pid, fd);
    } catch (error) {
      if (errCode(error) === 'ENOENT') continue;
      throw error;
    }
    const clean = link.endsWith(DELETED_SUFFIX) ? link.slice(0, -DELETED_SUFFIX.length) : link;
    if (targets.has(clean)) return true;
  }
  return false;
}

/** Outcome for one pid: held, clear, gone, or its fd dir unreadable. */
function probePid(reader: ProcReader, pid: string, targets: Set<string>): 'held' | 'clear' | 'gone' | 'unreadable' {
  try {
    return pidHolds(reader, pid, targets) ? 'held' : 'clear';
  } catch (error) {
    if (isGone(error)) return 'gone';
    if (errCode(error) === 'EACCES' || errCode(error) === 'EPERM') return 'unreadable';
    throw error;
  }
}

function ownerOrNull(reader: ProcReader, pid: string): number | null {
  try {
    return reader.ownerUid(pid);
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

function named(reader: ProcReader, pid: string): HarnessStoreHolder {
  try {
    return { pid: Number(pid), comm: reader.readComm(pid) };
  } catch {
    return { pid: Number(pid), comm: '?' };
  }
}

/** Scans every process for an fd pointing at one of `paths` (never reads cmdline). */
export function scanOpenHandles(paths: string[], opts: OpenHandleOptions = {}): OpenHandleScan {
  const reader = opts.reader ?? procFsReader();
  const selfUid = opts.selfUid ?? process.getuid?.() ?? -1;
  const targets = matchSet(paths);
  const result: OpenHandleScan = { holders: [], unreadableSameUid: [], unreadableOtherUid: 0 };
  for (const pid of reader.listPids()) {
    const uid = ownerOrNull(reader, pid);
    if (uid === null) continue;
    const outcome = probePid(reader, pid, targets);
    if (outcome === 'held') result.holders.push(named(reader, pid));
    else if (outcome === 'unreadable' && uid === selfUid) result.unreadableSameUid.push(named(reader, pid));
    else if (outcome === 'unreadable') result.unreadableOtherUid += 1;
  }
  return result;
}

/** The named holders of a STORE_IN_USE error's details as `{ pid, comm }` only; [] for any other shape. */
export function storeHoldersOf(details: unknown): HarnessStoreHolder[] {
  const raw = (details as { storeHolders?: unknown } | null | undefined)?.storeHolders;
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, NAMED_PROCESS_CAP).map(({ pid, comm }: HarnessStoreHolder) => ({ pid, comm }));
}

/** Throws STORE_IN_USE, naming the programs, when a process is seen holding one of `paths`. */
export function assertNoStoreHolders(paths: string[], opts: OpenHandleOptions = {}): void {
  const scan = scanOpenHandles(paths, opts);
  if (scan.holders.length > 0) throw snapshotError('STORE_IN_USE', { storeHolders: scan.holders.slice(0, NAMED_PROCESS_CAP) });
  if (scan.unreadableSameUid.length === 0 && scan.unreadableOtherUid === 0) return;
  console.info('[harness-store-scan] some processes could not be checked; not blocking', {
    sameUser: scan.unreadableSameUid.slice(0, NAMED_PROCESS_CAP),
    sameUserCount: scan.unreadableSameUid.length,
    otherUsersCount: scan.unreadableOtherUid,
  });
}
