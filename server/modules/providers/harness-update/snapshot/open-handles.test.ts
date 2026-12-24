import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import type { AppError } from '@/shared/utils.js';

import { hasErrorCode } from './errors.js';
import {
  assertNoStoreHolders,
  NAMED_PROCESS_CAP,
  procFsReader,
  scanOpenHandles,
  storeHoldersOf,
  type ProcReader,
} from './open-handles.js';
import { makeFixtureRoot, removeFixture, writeFixtureFile } from './__tests__/fixtures.js';

const root = makeFixtureRoot();
after(() => removeFixture(root));
const code = (c: Parameters<typeof hasErrorCode>[1]) => (e: unknown) => hasErrorCode(e, c);
const SELF = process.getuid!();

function eacces(): Error {
  return Object.assign(new Error('denied'), { code: 'EACCES' });
}

type FakePid = { uid: number; fds: Record<string, string> | 'denied'; comm?: string };

/** Fake /proc: pid → {uid, fds | 'denied', comm}. */
function fakeProc(table: Record<string, FakePid>): ProcReader {
  return {
    listPids: () => Object.keys(table),
    ownerUid: (pid) => table[pid].uid,
    listFds: (pid) => {
      const fds = table[pid].fds;
      if (fds === 'denied') throw eacces();
      return Object.keys(fds);
    },
    readFdLink: (pid, fd) => (table[pid].fds as Record<string, string>)[fd],
    readComm: (pid) => table[pid].comm ?? 'proc',
  };
}

test('real /proc: this process holding a fixture store is found (pid and comm only)', () => {
  const db = path.join(root, 'held.sqlite');
  writeFixtureFile(db, 'x', 0o600);
  const fd = fs.openSync(db, 'r');
  try {
    const scan = scanOpenHandles([db]);
    const me = scan.holders.find((h) => h.pid === process.pid);
    assert.ok(me);
    assert.deepEqual(Object.keys(me).sort(), ['comm', 'pid']);
    assert.throws(() => assertNoStoreHolders([db], { selfUid: SELF }), code('STORE_IN_USE'));
  } finally {
    fs.closeSync(fd);
  }
});

test('fixture proc root via procFsReader: fd link match incl. "(deleted)" suffix', () => {
  const proc = path.join(root, 'proc');
  fs.mkdirSync(path.join(proc, '42/fd'), { recursive: true });
  fs.writeFileSync(path.join(proc, '42/comm'), 'codex\n');
  fs.symlinkSync('/store/a.sqlite-wal (deleted)', path.join(proc, '42/fd/7'));
  fs.mkdirSync(path.join(proc, 'self'));
  const scan = scanOpenHandles(['/store/a.sqlite-wal'], { reader: procFsReader(proc), selfUid: SELF });
  assert.deepEqual(scan.holders, [{ pid: 42, comm: 'codex' }]);
});

test('the scanner never reads cmdline (source contains no cmdline access)', () => {
  const src = fs.readFileSync(new URL('./open-handles.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.equal(src.includes('cmdline'), false);
});

test('ADR-275 C1: a process that cannot be checked is logged by pid and comm and never blocks', (t) => {
  const log = t.mock.method(console, 'info', () => undefined);
  const reader = fakeProc({
    1: { uid: 0, fds: 'denied', comm: 'root-daemon' },
    21: { uid: SELF, fds: 'denied', comm: 'node' },
  });
  assertNoStoreHolders(['/s/a.db'], { reader, selfUid: SELF });
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls[0].arguments[1], { sameUser: [{ pid: 21, comm: 'node' }], sameUserCount: 1, otherUsersCount: 1 });
});

test('nothing unchecked: nothing logged', (t) => {
  const log = t.mock.method(console, 'info', () => undefined);
  assertNoStoreHolders(['/s/a.db'], { reader: fakeProc({ 14: { uid: SELF, fds: { 3: '/other' } } }), selfUid: SELF });
  assert.equal(log.mock.callCount(), 0);
});

test('ADR-275 C1: a visible holder is named beside unreadable neighbours; an unreadable comm reads "?"', () => {
  const base = fakeProc({
    21: { uid: SELF, fds: 'denied', comm: 'node' },
    30: { uid: SELF, fds: { 5: '/s/a.db' }, comm: 'opencode' },
    31: { uid: 0, fds: { 5: '/s/a.db' } },
  });
  const reader: ProcReader = { ...base, readComm: (pid) => { if (pid === '31') throw eacces(); return base.readComm(pid); } };
  assert.throws(() => assertNoStoreHolders(['/s/a.db'], { reader, selfUid: SELF }), (e: unknown) => {
    assert.ok(hasErrorCode(e, 'STORE_IN_USE'));
    assert.deepEqual((e as AppError).details, { storeHolders: [{ pid: 30, comm: 'opencode' }, { pid: 31, comm: '?' }] });
    return true;
  });
});

test('the named list is capped, and only pid and comm ever reach the wire', () => {
  const table = Object.fromEntries(Array.from({ length: NAMED_PROCESS_CAP + 5 }, (_, i) => [String(100 + i), { uid: SELF, fds: { 3: '/s/a.db' } }]));
  assert.throws(() => assertNoStoreHolders(['/s/a.db'], { reader: fakeProc(table), selfUid: SELF }),
    (e: unknown) => storeHoldersOf((e as AppError).details).length === NAMED_PROCESS_CAP);
  assert.deepEqual(storeHoldersOf({ storeHolders: [{ pid: 7, comm: 'x', cmdline: '--secret' }] }), [{ pid: 7, comm: 'x' }]);
  assert.deepEqual(storeHoldersOf(undefined), []);
  assert.deepEqual(storeHoldersOf({ storeHolders: 'no' }), []);
});

test('vanished pids and closed fds are skipped; unexpected errors propagate', () => {
  const gone = Object.assign(new Error('gone'), { code: 'ENOENT' });
  const reader: ProcReader = {
    listPids: () => ['1', '2', '3'],
    ownerUid: (pid) => { if (pid === '1') throw gone; return SELF; },
    listFds: (pid) => { if (pid === '2') throw gone; return ['0']; },
    readFdLink: () => { throw gone; },
    readComm: () => { throw gone; },
  };
  assert.deepEqual(scanOpenHandles(['/x'], { reader, selfUid: SELF }), { holders: [], unreadableSameUid: [], unreadableOtherUid: 0 });
  const broken: ProcReader = { ...reader, listFds: () => { throw Object.assign(new Error('io'), { code: 'EIO' }); } };
  assert.throws(() => scanOpenHandles(['/x'], { reader: broken, selfUid: SELF }));
});
