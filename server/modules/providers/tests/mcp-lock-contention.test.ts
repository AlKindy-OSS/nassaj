/**
 * B-2182: a process that meets another process's ordinary MCP lock release, or its
 * atomic config replacement, must wait its turn instead of failing as if attacked.
 *
 * Each case performs the other owner's step exactly between two file system calls of
 * the waiting process, which is where one loaded CPU places it by chance.
 *
 * Runner: node scripts/run-isolated-node-tests.mjs server <this file>
 */
import '@/shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  legacyCleanupLockName,
  removeLegacyMcpEntry,
  withCanonicalMcpWriterLock,
} from '@/modules/providers/services/legacy-mcp-cleanup.js';
import { AppError } from '@/shared/utils.js';

const CONFIG = 'mcp.json';
const LOCK = legacyCleanupLockName(CONFIG);

/** Runs `step` once, right after the first `method` call on a file named `name` returns. */
function afterFirstCall(
  t: TestContext, method: 'lstat' | 'open', name: string, step: () => Promise<void>,
): void {
  const original = fs[method] as (...args: unknown[]) => Promise<unknown>;
  let pending = true;
  t.mock.method(fs, method, async (...args: unknown[]) => {
    const matches = pending && path.basename(String(args[0])) === name;
    if (matches) pending = false;
    const result = await original(...args);
    if (matches) await step();
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

async function fixture(t: TestContext): Promise<{ rootDir: string; finalPath: string }> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-lock-contention-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const finalPath = path.join(rootDir, CONFIG);
  await fs.writeFile(finalPath, JSON.stringify({ mcpServers: { remove: {}, retained: {} } }));
  return { rootDir, finalPath };
}

/** Takes the writer lock and keeps it until `release` is called. */
async function holdLock(finalPath: string): Promise<{ release: () => Promise<void> }> {
  let open = () => {};
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let entered = () => {};
  const held = new Promise<void>((resolve) => { entered = resolve; });
  const done = withCanonicalMcpWriterLock(finalPath, async () => { entered(); await gate; });
  await Promise.race([held, done]);
  return { release: async () => { open(); await done; } };
}

const removeEntry = (rootDir: string) => removeLegacyMcpEntry({
  rootDir, relativePath: CONFIG, format: 'json', mapKey: 'mcpServers', name: 'remove',
});

test('a waiter whose owner releases while the lock is being opened takes its turn', async (t) => {
  const { rootDir, finalPath } = await fixture(t);
  const owner = await holdLock(finalPath);
  afterFirstCall(t, 'open', LOCK, owner.release);
  assert.deepEqual(await removeEntry(rootDir), { removed: true, residueAbsent: true });
  assert.deepEqual(await fs.readdir(rootDir), [CONFIG]);
});

test('a waiter that meets the next owner while opening the lock waits for that owner too', async (t) => {
  const { rootDir, finalPath } = await fixture(t);
  const owner = await holdLock(finalPath);
  let successorDone: Promise<void> | undefined;
  afterFirstCall(t, 'lstat', LOCK, async () => {
    // The acquire loop's own existence probe; the identity read is the next lstat.
    afterFirstCall(t, 'lstat', LOCK, async () => {
      // Keeps the released inode alive, so the successor's lock cannot reuse its number.
      const released = await fs.open(path.join(rootDir, LOCK), 'r');
      t.after(() => released.close());
      await owner.release();
      const successor = await holdLock(finalPath);
      successorDone = new Promise((resolve) => { setTimeout(resolve, 30); }).then(successor.release);
    });
  });
  assert.deepEqual(await removeEntry(rootDir), { removed: true, residueAbsent: true });
  await successorDone;
  assert.deepEqual(await fs.readdir(rootDir), [CONFIG]);
});

test('a writer that starts while another writer replaces the config keeps both changes', async (t) => {
  const { finalPath } = await fixture(t);
  const add = (name: string) => withCanonicalMcpWriterLock(finalPath, async (transaction) => {
    const config = JSON.parse(transaction.snapshotContent ?? '{}');
    config.mcpServers[name] = {};
    const staged = path.join(path.dirname(transaction.targetPath), `staged-${name}`);
    await fs.writeFile(staged, JSON.stringify(config));
    await fs.rename(staged, transaction.targetPath);
  });
  afterFirstCall(t, 'lstat', CONFIG, () => add('first'));
  await add('second');
  assert.deepEqual(
    Object.keys(JSON.parse(await fs.readFile(finalPath, 'utf8')).mcpServers).sort(),
    ['first', 'remove', 'retained', 'second'],
  );
});

test('a hardlinked config is still refused before any lock is created', async (t) => {
  const { rootDir, finalPath } = await fixture(t);
  await fs.link(finalPath, path.join(rootDir, 'other-name'));
  let lockOpened = false;
  afterFirstCall(t, 'lstat', LOCK, async () => { lockOpened = true; });
  await assert.rejects(withCanonicalMcpWriterLock(finalPath, async () => {}),
    (error: unknown) => error instanceof AppError && error.code === 'MCP_CONFIG_UNSAFE_DIRECTORY');
  assert.equal(lockOpened, false);
});
