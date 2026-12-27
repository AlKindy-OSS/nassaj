/**
 * standalone-terminal-registry.test.ts — T-938 (ADR-063) acceptance tests for
 * the standalone-terminal registry.
 *
 * Proves, against the REAL registry module (node-pty, the isolation seams and
 * the database barrel module-mocked, exactly like
 * shell-websocket.pty-isolation.test.ts):
 *
 *   1. Per-user ownership: a foreign user never sees, renames or deletes
 *      another user's terminal (miss ⇒ 404 shape), and the wire object NEVER
 *      carries userId.
 *   2. MAX_RUNNING_PER_USER: the 6th running terminal is refused (409) and
 *      deleting one reopens the slot; exited terminals do not count.
 *   3. Spawn env passes through the three seams: resolveProviderEnv(userId,
 *      'claude', ...) → prioritizeUserNpmGlobalBin(isolatedEnv, cwd) (REAL
 *      implementation) → resolveCagedLaunch (cmd/args pass-through proven).
 *   4. Buffer/replay: ordered replay on attach; >2MiB ⇒ head-dropped chunks +
 *      truncated:true; detach NEVER kills the PTY (no timer, still running).
 *   5. Newest-attach-wins: the second socket displaces the first and receives
 *      the live stream.
 *   6. Exit: the record (and buffer) survives, an attached viewer gets the
 *      exited frame, input on an exited terminal reports (never throws), and
 *      exited records are trimmed oldest-first beyond MAX_EXITED_PER_USER.
 *   7. cwd fail-indistinguishability: a nonexistent path and a KNOWN private
 *      project invisible to the caller return the IDENTICAL failure object.
 *
 * Runner: node:test via tsx with --experimental-test-module-mocks (project
 * `test` script). No Jest/Vitest.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

// The fake PTY never executes this binary. A real inert executable keeps the
// managed-launcher preflight deterministic on clean CI runners.
process.env.CLAUDE_CLI_PATH = process.execPath;

// --- Module mocks (must be registered before importing the registry) ---------

type FakePty = {
  onDataCb: ((chunk: string) => void) | null;
  onExitCb: ((e: { exitCode: number; signal?: number }) => void) | null;
  writes: string[];
  resizes: { cols: number; rows: number }[];
  killed: number;
  onData(cb: (chunk: string) => void): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  emitData(chunk: string): void;
  emitExit(e: { exitCode: number; signal?: number }): void;
};

function makeFakePty(): FakePty {
  return {
    onDataCb: null,
    onExitCb: null,
    writes: [],
    resizes: [],
    killed: 0,
    onData(cb) {
      this.onDataCb = cb;
    },
    onExit(cb) {
      this.onExitCb = cb;
    },
    write(data) {
      this.writes.push(data);
    },
    resize(cols, rows) {
      this.resizes.push({ cols, rows });
    },
    kill() {
      this.killed += 1;
    },
    emitData(chunk) {
      this.onDataCb?.(chunk);
    },
    emitExit(e) {
      this.onExitCb?.(e);
    },
  };
}

const spawnCalls: {
  cmd: string;
  args: string[];
  opts: {
    env: Record<string, string | undefined>;
    cwd: string;
    cols: number;
    rows: number;
    encoding?: string;
  };
  fake: FakePty;
}[] = [];

mock.module('node-pty', {
  defaultExport: {
    spawn: (
      cmd: string,
      args: string[],
      opts: {
        env: Record<string, string | undefined>;
        cwd: string;
        cols: number;
        rows: number;
        encoding?: string;
      }
    ) => {
      const fake = makeFakePty();
      spawnCalls.push({ cmd, args, opts, fake });
      return fake;
    },
  },
});

// Isolation seam: stamp per-user markers; optional per-user isolated HOME so
// the REAL prioritizeUserNpmGlobalBin resolves candidates from the isolated
// env (mirrors the B-90 tests in shell-websocket.pty-isolation.test.ts).
const resolveCalls: { userId: unknown; provider: string }[] = [];
const isolatedHomeByUser = new Map<string, string>();
mock.module('@/services/isolation/resolve-provider-env.js', {
  namedExports: {
    resolveProviderEnv: (userId: unknown, provider: string, baseEnv: Record<string, string>) => {
      resolveCalls.push({ userId, provider });
      const isolatedHome = isolatedHomeByUser.get(String(userId));
      return {
        ...baseEnv,
        ...(isolatedHome ? { HOME: isolatedHome } : {}),
        __ISOLATED_FOR__: String(userId),
        __ISOLATION_PROVIDER__: provider,
      };
    },
  },
});

// Cage seam: record the spec and WRAP cmd/args so the test can prove the
// spawn used resolveCagedLaunch's output (pass-through), not the raw command.
let cageRefusal: Error | null = null;
const cageCalls: { userId: unknown; provider: string; cmd: string; args: string[]; cwd?: string | null }[] = [];
mock.module('@/services/isolation/provider-cage-wiring.js', {
  namedExports: {
    buildCagedSdkSpawn: () => { throw new Error('unexpected SDK spawn in a terminal'); },
    resolveCagedLaunch: (spec: {
      userId: unknown;
      provider: string;
      cmd: string;
      args?: string[];
      cwd?: string | null;
    }) => {
      cageCalls.push({
        userId: spec.userId,
        provider: spec.provider,
        cmd: spec.cmd,
        args: spec.args ?? [],
        cwd: spec.cwd,
      });
      if (cageRefusal) throw cageRefusal;
      return { cmd: `/cage/${spec.cmd}`, args: ['--cage', ...(spec.args ?? [])] };
    },
  },
});

// Database barrel: controls the cwd visibility gate. presence.service.ts (in
// the import graph via shell-websocket → chat-websocket) named-imports userDb,
// so it must be stubbed too (same set as chat-websocket.visibility.test.ts).
const writeCalls: { projectId: string; userId: number | null }[] = [];
let writableResult = true;
const databaseExports = await import('@/modules/database/index.js');
// The launch gate looks for the project holding the folder (ADR-282): give it an empty database.
const databaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'term-db-'));
process.env.DATABASE_PATH = path.join(databaseDir, 'auth.db');
await databaseExports.initializeDatabase();
after(() => {
  databaseExports.closeConnection();
  fs.rmSync(databaseDir, { recursive: true, force: true });
});
mock.module('@/modules/database/index.js', {
  namedExports: {
    ...databaseExports,
    projectsDb: {
      isProjectWritableByUser: (projectId: string, userId: number | null) => {
        writeCalls.push({ projectId, userId });
        return writableResult;
      },
      getVisibleProjectPaths: () => [],
    },
    userDb: {
      getUserById: () => null,
      getFirstUser: () => null,
    },
    sessionOutcomesDb: {
      getOutcomeForBroadcast: () => null,
    },
  },
});

const registry = await import('./standalone-terminal-registry.js');
const { onSimulatedWindows } = await import('@/platform/__tests__/simulated-windows.js');
const { isClaudeHomeInUse } = await import('@/services/isolation/claude-homes-in-use.js');

const testWriterLease = Object.freeze({ release() {} });
const createTerminal = (input: Omit<Parameters<typeof registry.createStandaloneTerminal>[0], 'writerLease'>) =>
  registry.createStandaloneTerminal({ ...input, writerLease: testWriterLease });

// --- Test doubles -------------------------------------------------------------

const WS_OPEN_STATE = 1;

function makeFakeWs() {
  const sent: Record<string, unknown>[] = [];
  const closes: { code?: number; reason?: string }[] = [];
  return {
    readyState: WS_OPEN_STATE,
    sent,
    closes,
    send(data: string) {
      sent.push(JSON.parse(data));
    },
    close(code?: number, reason?: string) {
      closes.push({ code, reason });
    },
  };
}

/** A real temp dir usable as a valid cwd. */
function makeTempCwd(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function resetAll(): void {
  registry.resetStandaloneTerminalsForTest();
  spawnCalls.length = 0;
  resolveCalls.length = 0;
  cageCalls.length = 0;
  writeCalls.length = 0;
  writableResult = true;
}

const WIRE_KEYS = [
  'attached',
  'createdAt',
  'cwd',
  'exitCode',
  'hasInitialCommand',
  'id',
  'lastActivityAt',
  'signal',
  'status',
  'title',
].sort();

// --- 1 + wire shape: ownership and serialization ------------------------------

test('ownership: foreign user cannot list/rename/delete; wire carries NO userId', () => {
  resetAll();
  const cwd = makeTempCwd('term-own-');
  try {
    const created = createTerminal({ userId: 1, cwd });
    assert.equal(created.ok, true);
    const terminal = (created as { ok: true; terminal: Record<string, unknown> }).terminal;
    assert.deepEqual(Object.keys(terminal).sort(), WIRE_KEYS, 'wire shape is exact — no userId');
    assert.equal(terminal.status, 'running');

    // POST then GET for the same user shows the running record.
    const mine = registry.listStandaloneTerminals(1);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].id, terminal.id);

    // Another user's GET does not show it.
    assert.deepEqual(registry.listStandaloneTerminals(2), [], 'foreign list is empty');

    // Foreign rename/delete answer the 404 shape / false — same as nonexistent.
    const foreignRename = registry.renameStandaloneTerminal(2, terminal.id as string, 'x');
    assert.equal(foreignRename.ok, false);
    assert.equal((foreignRename as { status: number }).status, 404);
    assert.equal((foreignRename as { code: string }).code, 'not_found');
    const missingRename = registry.renameStandaloneTerminal(2, 'term_none', 'x');
    assert.deepEqual(foreignRename, missingRename, 'foreign and nonexistent are identical');
    assert.equal(registry.deleteStandaloneTerminal(2, terminal.id as string), false);
    assert.equal(registry.listStandaloneTerminals(1).length, 1, 'record untouched by foreigner');

    // Owner rename + delete work; delete kills the live PTY.
    const renamed = registry.renameStandaloneTerminal(1, terminal.id as string, '  New name  ');
    assert.equal(renamed.ok, true);
    assert.equal((renamed as { terminal: { title: string } }).terminal.title, 'New name');
    assert.equal(registry.deleteStandaloneTerminal(1, terminal.id as string), true);
    assert.equal(spawnCalls[0].fake.killed, 1, 'delete killed the live PTY');
    assert.deepEqual(registry.listStandaloneTerminals(1), []);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('B-2243: on Windows an open terminal keeps the Claude folder of its member in use until it ended', async () => {
  resetAll();
  const cwd = makeTempCwd('term-home-');
  const home = '/member-one/.claude';
  const savedHome = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home; // The resolver of this file passes it on.
  try {
    await onSimulatedWindows(() => {
      const created = createTerminal({ userId: 1, cwd }) as { ok: true; terminal: { id: string } };
      assert.equal(created.ok, true);
      assert.equal(isClaudeHomeInUse(home), true);
      registry.deleteStandaloneTerminal(1, created.terminal.id);
      assert.equal(isClaudeHomeInUse(home), true, 'its PowerShell still runs');
      spawnCalls[0].fake.emitExit({ exitCode: 0 });
      assert.equal(isClaudeHomeInUse(home), false);
    });
    createTerminal({ userId: 1, cwd });
    assert.equal(isClaudeHomeInUse(home), false, 'Linux asks the process table');
  } finally {
    if (savedHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedHome;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('B-1327: terminateStandaloneTerminalsForUser ends only that user\'s terminals', () => {
  resetAll();
  const cwd = makeTempCwd('term-revoke-');
  try {
    const mine = createTerminal({ userId: 7, cwd }) as { ok: true; terminal: { id: string } };
    createTerminal({ userId: 7, cwd });
    createTerminal({ userId: 8, cwd });
    const ws = makeFakeWs();
    registry.attachStandaloneTerminalSocket(7, mine.terminal.id, ws as never);
    assert.equal(registry.terminateStandaloneTerminalsForUser(7), 2);
    assert.deepEqual(registry.listStandaloneTerminals(7), []);
    assert.equal(spawnCalls[0].fake.killed, 1);
    assert.equal(spawnCalls[1].fake.killed, 1);
    assert.equal(spawnCalls[2].fake.killed, 0, 'another user keeps their terminal');
    assert.deepEqual(ws.closes, [{ code: 4401, reason: 'identity_revoked' }]);
    assert.equal(registry.listStandaloneTerminals(8).length, 1);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('B-1448 slice 2: closing for an update ends every user\'s running terminal with a named reason', () => {
  resetAll();
  const cwd = makeTempCwd('term-update-close-');
  try {
    let released = 0;
    const lease = () => ({ release() { released += 1; } });
    const a = registry.createStandaloneTerminal({ userId: 7, cwd, writerLease: lease() }) as { ok: true; terminal: { id: string } };
    registry.createStandaloneTerminal({ userId: 8, cwd, writerLease: lease() });
    const ws = makeFakeWs();
    registry.attachStandaloneTerminalSocket(7, a.terminal.id, ws as never);
    assert.equal(registry.terminateAllStandaloneTerminalsForUpdate(), 2);
    assert.equal(released, 2, 'leases released synchronously');
    assert.deepEqual(spawnCalls.map((call) => call.fake.killed), [1, 1]);
    assert.deepEqual(registry.listStandaloneTerminals(7), []);
    assert.deepEqual(registry.listStandaloneTerminals(8), []);
    assert.equal(ws.sent.at(-1)?.code, 'update_terminals_closed');
    assert.deepEqual(ws.closes, [{ code: 4404, reason: 'update_terminals_closed' }]);
    assert.equal(registry.terminateAllStandaloneTerminalsForUpdate(), 0, 'a second call closes nothing');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- 2: running limit ----------------------------------------------------------

test('limit: 6th running terminal is 409; deleting one reopens; exited do not count', () => {
  resetAll();
  const cwd = makeTempCwd('term-limit-');
  try {
    const ids: string[] = [];
    for (let i = 0; i < registry.MAX_RUNNING_PER_USER; i += 1) {
      const created = createTerminal({ userId: 3, cwd });
      assert.equal(created.ok, true, `terminal ${i + 1} creates fine`);
      ids.push((created as { terminal: { id: string } }).terminal.id);
    }

    const sixth = createTerminal({ userId: 3, cwd });
    assert.equal(sixth.ok, false);
    assert.equal((sixth as { status: number }).status, 409);
    assert.equal((sixth as { code: string }).code, 'terminal_limit_reached');

    // Another user is unaffected by this user's cap.
    const other = createTerminal({ userId: 4, cwd });
    assert.equal(other.ok, true, 'the cap is per-user');

    // Deleting one reopens the slot.
    assert.equal(registry.deleteStandaloneTerminal(3, ids[0]), true);
    assert.equal(createTerminal({ userId: 3, cwd }).ok, true);

    // An exited terminal frees its running slot too.
    const lastUser3Spawn = spawnCalls[spawnCalls.length - 1];
    lastUser3Spawn.fake.emitExit({ exitCode: 0 });
    assert.equal(createTerminal({ userId: 3, cwd }).ok, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- 3: the three env seams -----------------------------------------------------

test('spawn env passes resolveProviderEnv → prioritizeUserNpmGlobalBin → resolveCagedLaunch', () => {
  resetAll();
  const root = makeTempCwd('term-seams-');
  const cwd = path.join(root, 'project');
  const isolatedHome = path.join(root, 'home');
  const npmGlobalBin = path.join(isolatedHome, '.npm-global', 'bin');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(npmGlobalBin, { recursive: true });
  isolatedHomeByUser.set('7', isolatedHome);
  try {
    const created = createTerminal({ userId: 7, cwd });
    assert.equal(created.ok, true);

    // Seam 1 — resolveProviderEnv consulted with the JWT userId + 'claude'.
    assert.equal(resolveCalls.length, 1);
    assert.equal(resolveCalls[0].userId, 7);
    assert.equal(resolveCalls[0].provider, 'claude');

    assert.equal(spawnCalls.length, 1);
    const { cmd, args, opts } = spawnCalls[0];

    // Seam 3 — resolveCagedLaunch output (not the raw command) reached spawn.
    assert.equal(cageCalls.length, 1);
    assert.equal(cageCalls[0].userId, 7);
    assert.equal(cageCalls[0].provider, 'claude');
    assert.equal(cageCalls[0].cwd, cwd);
    assert.equal(cmd, '/cage/bash', 'spawn cmd is the caged launch cmd');
    assert.deepEqual(
      args,
      ['--cage', '--noprofile', '--norc', '-i'],
      'default spawn is interactive without profile PATH mutation, caged',
    );

    // Seam 1 output reached the spawn env, with terminal vars layered on top.
    assert.equal(opts.env.__ISOLATED_FOR__, '7');
    assert.equal(opts.env.__ISOLATION_PROVIDER__, 'claude');
    assert.equal(opts.env.TERM, 'xterm-256color');
    assert.equal(opts.env.COLORTERM, 'truecolor');
    assert.equal(opts.env.FORCE_COLOR, '3');
    assert.equal(opts.env.LANG, 'C.UTF-8');
    assert.equal(opts.env.LC_ALL, 'C.UTF-8');
    assert.equal(opts.env.LC_CTYPE, 'C.UTF-8');
    assert.equal(opts.env.PROMPT_COMMAND, "PS1='\\u@\\h:\\w\\$ '; unset PROMPT_COMMAND");
    assert.equal(opts.encoding, 'utf8');
    assert.equal(opts.cwd, cwd);

    // Managed Claude launcher is first; the REAL prioritizeUserNpmGlobalBin
    // result stays directly behind it and ahead of every system path.
    const pathEntries = String(opts.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    assert.match(pathEntries[0]!, /server\/bin$/, 'managed Claude launcher leads PATH');
    assert.equal(pathEntries[1], npmGlobalBin, 'isolated npm-global bin follows the launcher');
    assert.equal(opts.env.NASSAJ_MANAGED_CLAUDE_MODE, 'general');

    // Behavioural proof: start the same shell mode (without the mocked cage)
    // and ask bash itself which executable it resolves after startup.
    const resolved = spawnSync('/bin/bash', [
      ...cageCalls[0]!.args,
      '-c',
      'command -v claude',
    ], {
      env: opts.env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.match(resolved.stdout.trim(), /server\/bin\/claude$/);

    // The rc-free shell still has a useful prompt and a multibyte character
    // locale, so readline can accept/edit Arabic instead of treating it as
    // bytes under the inherited C locale.
    const shellContract = spawnSync('/bin/bash', [
      ...cageCalls[0]!.args,
      '-c',
      'printf "%s\\n" "$(locale charmap)"',
    ], {
      env: opts.env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
    assert.equal(shellContract.status, 0, shellContract.stderr);
    assert.equal(shellContract.stdout.trim(), 'UTF-8');

    // initialCommand variant: bash -c '<cmd>' (argv array), caged the same way.
    const withCmd = createTerminal({
      userId: 7,
      cwd,
      initialCommand: 'echo hi',
    });
    assert.equal(withCmd.ok, true);
    assert.equal(
      (withCmd as { terminal: { hasInitialCommand: boolean } }).terminal.hasInitialCommand,
      true
    );
    assert.deepEqual(spawnCalls[1].args, ['--cage', '--noprofile', '--norc', '-c', 'echo hi']);
  } finally {
    isolatedHomeByUser.delete('7');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('terminal contract: mode is closed; session-bound is authorized and stamped before PTY spawn', () => {
  resetAll();
  const cwd = makeTempCwd('term-contract-');
  try {
    const bad = createTerminal({ userId: 7, cwd, mode: 'mystery' });
    assert.equal(bad.ok, false);
    assert.equal((bad as { code: string }).code, 'invalid_terminal_mode');
    assert.equal(spawnCalls.length, 0);

    const bound = createTerminal({
      userId: 7,
      cwd,
      mode: 'session-bound',
      sessionId: 'sess-owned',
    });
    assert.equal(bound.ok, true);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0]!.opts.env.NASSAJ_MANAGED_CLAUDE_MODE, 'session-bound');
    assert.equal(spawnCalls[0]!.opts.env.NASSAJ_MANAGED_CLAUDE_SESSION_ID, 'sess-owned');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('B-2161: a sandbox that cannot hide the database starts no terminal and says why', async () => {
  resetAll();
  const { CageDatabaseRefusal } = await import('@/services/isolation/provider-cage-refusal.js');
  const cwd = makeTempCwd('term-refused-');
  cageRefusal = new CageDatabaseRefusal('replaced', '/server/only');
  try {
    const refused = createTerminal({ userId: 7, cwd });
    assert.deepEqual(refused, { ok: false, status: 409, code: 'sandbox_refused', error: cageRefusal.message });
    assert.equal(spawnCalls.length, 0);
    assert.doesNotMatch(cageRefusal.message, /server\/only/);
  } finally {
    cageRefusal = null;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- validation ----------------------------------------------------------------

test('validation: title and initialCommand bounds; server title fallback', () => {
  resetAll();
  const cwd = makeTempCwd('term-val-');
  try {
    for (const badTitle of ['', '   ', 'x'.repeat(65), 42, {}]) {
      const result = createTerminal({ userId: 5, cwd, title: badTitle });
      assert.equal(result.ok, false, `title ${JSON.stringify(badTitle)} rejected`);
      assert.equal((result as { code: string }).code, 'invalid_title');
      assert.equal((result as { status: number }).status, 400);
    }

    for (const badCmd of ['x'.repeat(4097), 42, []]) {
      const result = createTerminal({ userId: 5, cwd, initialCommand: badCmd });
      assert.equal(result.ok, false, 'oversized/non-string initialCommand rejected');
      assert.equal((result as { code: string }).code, 'invalid_initial_command');
    }

    // Boundary values pass; empty command collapses to a plain shell.
    assert.equal(
      createTerminal({ userId: 5, cwd, title: 'x'.repeat(64) }).ok,
      true
    );
    const emptyCmd = createTerminal({ userId: 5, cwd, initialCommand: '   ' });
    assert.equal(emptyCmd.ok, true);
    assert.equal(
      (emptyCmd as { terminal: { hasInitialCommand: boolean } }).terminal.hasInitialCommand,
      false
    );

    // No title ⇒ English server fallback (client sends localized titles).
    const fallback = createTerminal({ userId: 6, cwd });
    assert.equal((fallback as { terminal: { title: string } }).terminal.title, 'Terminal 1');

    // No spawn happened for any rejected create.
    assert.equal(spawnCalls.length, 3, 'only the three successful creates spawned');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- 7: cwd gate + indistinguishability ------------------------------------------

test('cwd: nonexistent path and invisible private project return the IDENTICAL failure', () => {
  resetAll();
  const privateDir = makeTempCwd('term-priv-');
  try {
    // Relative / non-string / file cwd all refuse with invalid_cwd.
    for (const badCwd of ['relative/dir', 42, '']) {
      const result = createTerminal({ userId: 9, cwd: badCwd });
      assert.equal(result.ok, false);
      assert.equal((result as { code: string }).code, 'invalid_cwd');
    }

    // Case A: absolute path that does not exist.
    const missing = createTerminal({
      userId: 9,
      cwd: '/nonexistent-standalone-terminal-test-dir',
    });
    assert.equal(missing.ok, false);

    // Case B: EXISTING dir registered as a project the caller cannot write in.
    const { project_id: projectId } = databaseExports.projectsDb.createProjectPath(privateDir, 'proj-private').project!;
    writableResult = false;
    const invisible = createTerminal({ userId: 9, cwd: privateDir });
    assert.equal(invisible.ok, false);
    assert.equal(writeCalls.length, 1, 'the write gate was consulted');
    assert.deepEqual(writeCalls[0], { projectId, userId: 9 });

    // The two failures are the SAME frozen object — bytes cannot differ.
    assert.strictEqual(missing, invisible, 'identical failure object (no oracle)');
    assert.deepEqual(missing, {
      ok: false,
      status: 400,
      code: 'invalid_cwd',
      error: 'Invalid working directory',
    });
    assert.equal(spawnCalls.length, 0, 'nothing spawned on any refusal');

    // Same dir WRITABLE ⇒ create succeeds (the gate, not the path, refused).
    writableResult = true;
    assert.equal(createTerminal({ userId: 9, cwd: privateDir }).ok, true);
  } finally {
    fs.rmSync(privateDir, { recursive: true, force: true });
  }
});

// --- 4: buffer, replay, truncation, detach-no-kill --------------------------------

test('buffer: ordered replay; >2MiB head-drop sets truncated; detach never kills', () => {
  resetAll();
  const cwd = makeTempCwd('term-buf-');
  try {
    const created = createTerminal({ userId: 11, cwd });
    const id = (created as { terminal: { id: string } }).terminal.id;
    const fake = spawnCalls[0].fake;

    fake.emitData('one');
    fake.emitData('two');
    fake.emitData('three');

    const ws1 = makeFakeWs();
    const attach1 = registry.attachStandaloneTerminalSocket(11, id, ws1 as never);
    assert.ok(attach1);
    assert.equal(attach1.truncated, false);
    assert.deepEqual(attach1.replay, ['one', 'two', 'three'], 'full ordered replay');
    assert.equal(attach1.displaced, null);
    assert.equal(attach1.terminal.attached, true);

    // Live stream flows to the attached socket.
    fake.emitData('four');
    assert.deepEqual(ws1.sent.at(-1), { type: 'output', data: 'four' });

    // Detach: binding released, PTY NOT killed, no kill timer exists at all.
    registry.detachStandaloneTerminalSocket(11, id, ws1 as never);
    assert.equal(fake.killed, 0, 'disconnect never kills the PTY');
    assert.equal(registry.listStandaloneTerminals(11)[0].status, 'running');
    assert.equal(registry.listStandaloneTerminals(11)[0].attached, false);

    // Output keeps accumulating while detached and replays on the next attach.
    fake.emitData('five');
    const ws2 = makeFakeWs();
    const attach2 = registry.attachStandaloneTerminalSocket(11, id, ws2 as never);
    assert.deepEqual(attach2?.replay, ['one', 'two', 'three', 'four', 'five']);

    // Truncation: push past 2MiB — head chunks drop, newest retained.
    registry.detachStandaloneTerminalSocket(11, id, ws2 as never);
    const chunk = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 9; i += 1) {
      fake.emitData(`${i}`.padEnd(chunk.length, 'x')); // distinct heads, 256KiB each
    }
    const ws3 = makeFakeWs();
    const attach3 = registry.attachStandaloneTerminalSocket(11, id, ws3 as never);
    assert.ok(attach3);
    assert.equal(attach3.truncated, true, 'exceeding 2MiB latches truncated');
    const replayBytes = attach3.replay.reduce((sum, c) => sum + Buffer.byteLength(c), 0);
    assert.ok(replayBytes <= registry.BUFFER_MAX_BYTES, 'buffer stays within the byte cap');
    assert.ok(
      attach3.replay.at(-1)?.startsWith('8'),
      'the newest chunk is always retained'
    );
    assert.ok(!attach3.replay.some((c) => c === 'one'), 'oldest chunks were head-dropped');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- 5: newest attach wins ---------------------------------------------------------

test('second attach displaces the first and takes over the live stream', () => {
  resetAll();
  const cwd = makeTempCwd('term-swap-');
  try {
    const created = createTerminal({ userId: 12, cwd });
    const id = (created as { terminal: { id: string } }).terminal.id;
    const fake = spawnCalls[0].fake;

    const ws1 = makeFakeWs();
    const ws2 = makeFakeWs();
    registry.attachStandaloneTerminalSocket(12, id, ws1 as never);
    const attach2 = registry.attachStandaloneTerminalSocket(12, id, ws2 as never);
    assert.equal(attach2?.displaced, ws1, 'the previous socket is reported for the 4409 close');

    const ws1FramesBefore = ws1.sent.length;
    fake.emitData('live');
    assert.deepEqual(ws2.sent.at(-1), { type: 'output', data: 'live' }, 'newest socket streams');
    assert.equal(ws1.sent.length, ws1FramesBefore, 'displaced socket receives nothing');

    // A LATE close of the displaced socket must not detach its successor.
    registry.detachStandaloneTerminalSocket(12, id, ws1 as never);
    fake.emitData('still-live');
    assert.deepEqual(ws2.sent.at(-1), { type: 'output', data: 'still-live' });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- 6: exit semantics ---------------------------------------------------------------

test('exit: frame to viewer, record+buffer survive, input reports instead of throwing', () => {
  resetAll();
  const cwd = makeTempCwd('term-exit-');
  try {
    const created = createTerminal({ userId: 13, cwd });
    const id = (created as { terminal: { id: string } }).terminal.id;
    const fake = spawnCalls[0].fake;

    fake.emitData('bye');
    const ws = makeFakeWs();
    registry.attachStandaloneTerminalSocket(13, id, ws as never);
    fake.emitExit({ exitCode: 7 });

    assert.deepEqual(ws.sent.at(-1), { type: 'exited', exitCode: 7, signal: null });

    // The record stays listed with its exit state and buffer.
    const listed = registry.listStandaloneTerminals(13);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, 'exited');
    assert.equal(listed[0].exitCode, 7);
    assert.equal(listed[0].signal, null);

    // Input is discarded and reported — never a throw, never a write.
    const input = registry.writeStandaloneTerminalInput(13, id, 'ls\r');
    assert.deepEqual(input, { outcome: 'exited', exitCode: 7, signal: null });
    assert.deepEqual(fake.writes, [], 'no write reached the dead PTY');

    // Resize on an exited terminal is a silent no-op.
    registry.resizeStandaloneTerminal(13, id, 120, 40);
    assert.deepEqual(fake.resizes, []);

    // Replay is preserved after exit.
    const ws2 = makeFakeWs();
    const attach = registry.attachStandaloneTerminalSocket(13, id, ws2 as never);
    assert.deepEqual(attach?.replay, ['bye']);
    assert.equal(attach?.terminal.status, 'exited');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('exited records are trimmed oldest-first beyond MAX_EXITED_PER_USER', () => {
  resetAll();
  const cwd = makeTempCwd('term-trim-');
  try {
    const ids: string[] = [];
    // 12 exited terminals, created (and exited) in batches under the running cap.
    for (let batch = 0; batch < 3; batch += 1) {
      const batchStart = spawnCalls.length;
      for (let i = 0; i < 4; i += 1) {
        const created = createTerminal({ userId: 14, cwd });
        assert.equal(created.ok, true);
        ids.push((created as { terminal: { id: string } }).terminal.id);
      }
      for (let i = 0; i < 4; i += 1) {
        spawnCalls[batchStart + i].fake.emitExit({ exitCode: 0 });
      }
    }

    const listed = registry.listStandaloneTerminals(14);
    assert.equal(listed.length, registry.MAX_EXITED_PER_USER, 'capped at 10 exited');
    // The two OLDEST exited records were trimmed; order (createdAt asc) holds.
    assert.deepEqual(
      listed.map((t) => t.id),
      ids.slice(2),
      'oldest-first trim, ascending order preserved'
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// --- input/resize on a live terminal ---------------------------------------------

test('UTF-8 Arabic input and resize reach a running PTY; foreign input reports gone', () => {
  resetAll();
  const cwd = makeTempCwd('term-io-');
  try {
    const created = createTerminal({ userId: 15, cwd });
    const id = (created as { terminal: { id: string } }).terminal.id;
    const fake = spawnCalls[0].fake;

    assert.deepEqual(registry.writeStandaloneTerminalInput(15, id, 'printf "مرحبا"\r'), {
      outcome: 'written',
    });
    assert.deepEqual(fake.writes, ['printf "مرحبا"\r']);

    registry.resizeStandaloneTerminal(15, id, 132, 43);
    assert.deepEqual(fake.resizes, [{ cols: 132, rows: 43 }]);
    // Nonsense dimensions are clamped/defaulted, never thrown.
    registry.resizeStandaloneTerminal(15, id, Number.NaN, -5);
    assert.deepEqual(fake.resizes.at(-1), { cols: 80, rows: 1 });

    // A foreign user's input is 'gone' — indistinguishable from nonexistent.
    assert.deepEqual(registry.writeStandaloneTerminalInput(16, id, 'x'), { outcome: 'gone' });
    assert.deepEqual(fake.writes, ['printf "مرحبا"\r'], 'foreign input never reached the PTY');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
