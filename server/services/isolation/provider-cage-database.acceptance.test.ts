/**
 * provider-cage-database.acceptance.test.ts (B-2161) — with the provider sandbox on, a chat cannot
 * read the database this server really uses, wherever DATABASE_PATH puts it, and still works. When
 * the database cannot be hidden (moved, replaced, or its folder is the chat's own) nothing starts.
 *
 * Every case launches a real shell through resolveCagedLaunch and the real bubblewrap, in a
 * throwaway home under /var/tmp (the sandbox replaces /tmp) with made-up files. Skipped when
 * bubblewrap cannot run here.
 *
 * Runner: node scripts/run-isolated-node-tests.mjs server <this file>
 */

import assert from 'node:assert/strict';
import { type ChildProcess, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';

import { resolveBwrapPath } from './provider-cage.js';
import { cageDatabaseOverlay, recordCageDatabase } from './provider-cage-database.js';
import { buildCagedSdkSpawn, resolveCagedLaunch } from './provider-cage-wiring.js';

const SAVED = ['HOME', 'PATH', 'DATABASE_PATH', 'NASSAJ_PROVIDER_CAGE'].map((name) => [name, process.env[name]] as const);
const SECRET = 'MADE-UP-SECRET';
const PUBLIC = 'MADE-UP-PUBLIC';

const REAL_NODE = process.execPath;

type Launch = { provider?: string; cwd?: string; cmd?: string };

let root = '';
let home = '';
let project = '';

/** Writes `text` to `file`, creating its folders, and returns the path. */
function put(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A database with the files the server keeps beside it; returns their paths, database first. */
function putDatabase(file: string): string[] {
  const dir = path.dirname(file);
  return [file, `${file}-wal`, `${file}-shm`, `${file}.bak-20260612`,
    path.join(dir, 'scheduled-backups', 'copy.sqlite'),
    path.join(dir, 'nassaj-update-db-snapshots', 'tx', 'copy.sqlite'),
    path.join(dir, 'migration-backups', 'copy.sqlite')].map((entry) => put(entry, SECRET));
}

/** Runs a shell script in the real sandbox. */
function caged(script: string, { provider = 'claude', cwd = project, cmd = 'sh' }: Launch = {}) {
  const launch = resolveCagedLaunch({ userId: 1, provider, cmd, args: ['-c', script], cwd });
  assert.notEqual(launch.cmd, cmd, 'the launch must be sandboxed');
  return spawnSync(launch.cmd, launch.args, { cwd, encoding: 'utf8' });
}

/** The sandbox starts, and none of `files` gives its content. */
function assertHidden(files: string[], options?: Launch): void {
  const result = caged(`echo STARTED; cat ${files.map((file) => `'${file}'`).join(' ')}`, options);
  assert.match(result.stdout, /STARTED/, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(SECRET), 'a chat read the database or a copy of it');
}

function assertReadable(file: string, options?: Launch): void {
  const result = caged(`cat '${file}'`, options);
  assert.equal(result.stdout, PUBLIC, `${file} must stay readable: ${result.stderr}`);
}

/** Nothing starts, and the message tells the user what to do without naming a path. */
function assertRefused(reason: string, options?: Launch): void {
  assert.throws(() => caged('true', options), (error: NodeJS.ErrnoException & { reason?: string }) => {
    assert.equal(error.code, 'CAGE_DATABASE_REFUSED');
    assert.equal(error.reason, reason);
    assert.match(error.message, reason === 'working_folder' ? /another folder/ : /restart the server/i);
    assert.ok(!error.message.includes(root), 'the message must not name server paths');
    return true;
  });
}

const bwrap = resolveBwrapPath();
const usable = bwrap !== null && spawnSync(bwrap, ['--unshare-user', '--ro-bind', '/', '/', '--', 'true']).status === 0;

describe('the sandbox hides the database the server uses (B-2161)', { skip: usable ? false : 'bwrap/userns unavailable' }, () => {
  beforeEach(() => {
    root = fs.mkdtempSync('/var/tmp/nassaj-cage-db-');
    home = path.join(root, 'home');
    project = path.join(home, 'project');
    put(path.join(project, 'readme.txt'), PUBLIC);
    fs.mkdirSync(path.join(home, '.nassaj-users', '1'), { recursive: true });
    process.env.HOME = home;
    process.env.NASSAJ_PROVIDER_CAGE = 'true';
  });
  afterEach(() => {
    process.env.PATH = SAVED.find(([name]) => name === 'PATH')?.[1];
    process.execPath = REAL_NODE;
    fs.rmSync(root, { recursive: true, force: true });
  });
  after(() => {
    for (const [name, value] of SAVED) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  /** The layout install.sh makes: Node.js, the database and its copies in one data folder. */
  function publicInstall() {
    const data = path.join(home, '.local', 'share', 'nassaj');
    process.env.DATABASE_PATH = path.join(data, 'db.sqlite');
    process.env.PATH = `${data}/node/bin:${data}/bin:${process.env.PATH}`;
    const secrets = [...putDatabase(process.env.DATABASE_PATH), put(path.join(data, 'harness-ack.key'), SECRET)];
    return { data, secrets };
  }

  for (const provider of ['claude', 'agy']) {
    it(`public install, ${provider}: a chat cannot read the database, its copies or its keys`, () => {
      const { secrets } = publicInstall();
      assertHidden(secrets, { provider });
      assertReadable(path.join(project, 'readme.txt'), { provider });
    });
  }

  it('public install: the same holds for a terminal opened on the home folder', () => {
    assertHidden(publicInstall().secrets, { cwd: home });
  });

  it('public install: Node.js and the attached images in that folder still work', () => {
    const { data } = publicInstall();
    const tool = put(path.join(data, 'node', 'bin', 'made-up-tool'), `#!/bin/sh\ncat "${data}/node/lib/part"\n`);
    fs.chmodSync(tool, 0o755);
    put(path.join(data, 'node', 'lib', 'part'), PUBLIC);
    const result = caged('made-up-tool');
    assert.equal(result.stdout, PUBLIC, result.stderr);
    assertReadable(put(path.join(data, 'chat-images', 'bucket', 'image_0.png'), PUBLIC));
  });

  it('public install: a copy made after the chat started is hidden too (Claude SDK launch)', async () => {
    const { data } = publicInstall();
    const late = path.join(data, 'db.sqlite.bak-late');
    const hook = buildCagedSdkSpawn({ userId: 1, cwd: project });
    assert.ok(hook);
    const child = hook({ command: 'sh', args: ['-c', `echo STARTED; read go; cat '${late}'; echo ENDED`],
      cwd: project, env: { ...process.env } }) as unknown as ChildProcess;
    let output = '';
    child.stdout?.on('data', (chunk) => { output += chunk; });
    await once(child.stdout!, 'data');
    put(late, SECRET);
    child.stdin?.end('go\n');
    await once(child, 'close');
    assert.match(output, /STARTED[^]*ENDED/);
    assert.doesNotMatch(output, new RegExp(SECRET));
  });

  it('a database outside the home folder is hidden', () => {
    process.env.DATABASE_PATH = path.join(root, 'elsewhere', 'app.db');
    assertHidden(putDatabase(process.env.DATABASE_PATH));
  });

  it('a linked data folder is hidden by both names', () => {
    const real = path.join(root, 'volume');
    const secrets = putDatabase(path.join(real, 'db.sqlite'));
    fs.symlinkSync(real, path.join(home, 'data'));
    process.env.DATABASE_PATH = path.join(home, 'data', 'db.sqlite');
    assertHidden([...secrets, process.env.DATABASE_PATH]);
  });

  it('a linked database file is hidden where it really is', () => {
    const secrets = putDatabase(path.join(root, 'volume', 'real.sqlite'));
    process.env.DATABASE_PATH = path.join(root, 'link', 'db.sqlite');
    fs.mkdirSync(path.dirname(process.env.DATABASE_PATH));
    fs.symlinkSync(secrets[0], process.env.DATABASE_PATH);
    assertHidden([...secrets, process.env.DATABASE_PATH]);
  });

  // C1: a chat that can write to a parent of the data folder can move it. Whatever is at the
  // configured path afterwards, the next launch must not run with the real database readable.
  describe('a database that is not where the server started with it', () => {
    /** Something outside the sandbox moves the data folder's parent while the server runs. */
    function movedWhileRunning() {
      publicInstall();
      recordCageDatabase();
      fs.renameSync(path.join(home, '.local', 'share'), path.join(home, '.local', 'moved'));
    }

    it('a home terminal cannot move the data folder or a folder above it, and can still write there', () => {
      const { data, secrets } = publicInstall();
      recordCageDatabase();
      for (const dir of ['.local', '.local/share', '.local/share/nassaj']) {
        assert.match(caged(`mv ${dir} ${dir}-moved`, { cwd: home }).stderr, /Device or resource busy/, dir);
      }
      const written = caged('echo ok > .local/made && echo ok > .local/share/made && mkdir .local/share/tool && echo DONE', { cwd: home });
      assert.equal(written.stdout, 'DONE\n', written.stderr);
      assert.equal(fs.readFileSync(path.join(home, '.local', 'share', 'made'), 'utf8'), 'ok\n');
      assert.ok(fs.existsSync(data));
      assertHidden(secrets, { cwd: home });
    });

    it('a chat cannot rename the folder of its project that contains the data folder', () => {
      process.env.DATABASE_PATH = path.join(project, 'server', 'data', 'db.sqlite');
      const secrets = putDatabase(process.env.DATABASE_PATH);
      recordCageDatabase();
      assert.match(caged('mv server renamed').stderr, /Device or resource busy/);
      assert.equal(caged('echo ok > server/made; cat server/made').stdout, 'ok\n');
      assertHidden(secrets);
    });

    it('moved while the server runs: the next chat is refused, not started with the database readable', () => {
      movedWhileRunning();
      assertRefused('missing');
      assertRefused('missing', { provider: 'agy' });
    });

    it('moved, with a decoy database left at the old path: refused', () => {
      movedWhileRunning();
      put(process.env.DATABASE_PATH!, 'decoy');
      assertRefused('replaced');
    });

    it('moved, with a link to it left at the old path: refused until the server is restarted', () => {
      movedWhileRunning();
      fs.symlinkSync(path.join(home, '.local', 'moved'), path.join(home, '.local', 'share'));
      assertRefused('replaced');
      recordCageDatabase();
      assertHidden([path.join(home, '.local', 'moved', 'nassaj', 'db.sqlite'), process.env.DATABASE_PATH!]);
    });

    // N2: in a shared folder only the files named after the database are hidden.
    describe('a link to a database in a shared folder', () => {
      const linked = () => {
        const real = path.join(home, '.local', 'share', 'real.sqlite');
        putDatabase(real);
        process.env.DATABASE_PATH = path.join(home, 'db.sqlite');
        fs.symlinkSync(real, process.env.DATABASE_PATH);
        recordCageDatabase();
        return real;
      };

      it('repointed at a decoy beside the real file by a home terminal: refused', () => {
        const real = linked();
        const result = caged('echo decoy > .local/share/decoy.sqlite; ln -sfn .local/share/decoy.sqlite db.sqlite && echo LINKED',
          { cwd: home });
        assert.match(result.stdout, /LINKED/, result.stderr);
        assertRefused('replaced');
        fs.rmSync(process.env.DATABASE_PATH!);
        fs.symlinkSync(real, process.env.DATABASE_PATH!);
        assertHidden([real, process.env.DATABASE_PATH!]);
      });

      it('restored under the same name: accepted and hidden', () => {
        const real = linked();
        fs.renameSync(put(path.join(home, 'restored.tmp'), SECRET), real);
        assertHidden([real, process.env.DATABASE_PATH!]);
      });
    });

    it('never recorded at start: the first launch records it, and a later replacement is refused', () => {
      const { data } = publicInstall();
      assertReadable(path.join(project, 'readme.txt'));
      fs.renameSync(data, `${data}-moved`);
      put(process.env.DATABASE_PATH!, 'decoy');
      assertRefused('replaced');
    });

    it('a linked database file swapped for another file: refused', () => {
      const [real] = putDatabase(path.join(root, 'volume', 'real.sqlite'));
      process.env.DATABASE_PATH = path.join(root, 'link', 'db.sqlite');
      fs.mkdirSync(path.dirname(process.env.DATABASE_PATH));
      fs.symlinkSync(real, process.env.DATABASE_PATH);
      recordCageDatabase();
      fs.rmSync(process.env.DATABASE_PATH);
      put(process.env.DATABASE_PATH, 'decoy');
      assertRefused('replaced');
    });

    it('a missing folder, a missing file, a dangling link and a relative path to nothing: refused', () => {
      process.env.DATABASE_PATH = path.join(root, 'not-there', 'db.sqlite');
      assertRefused('missing');
      process.env.DATABASE_PATH = path.join(project, 'db.sqlite');
      assertRefused('missing');
      process.env.DATABASE_PATH = path.join(root, 'dangling.sqlite');
      fs.symlinkSync(path.join(root, 'gone', 'db.sqlite'), process.env.DATABASE_PATH);
      assertRefused('missing');
      process.env.DATABASE_PATH = 'no-such-folder/db.sqlite';
      assertRefused('missing');
    });

    it('missing when the server started: refused until the server starts with it', () => {
      const file = path.join(root, 'late', 'db.sqlite');
      process.env.DATABASE_PATH = file;
      recordCageDatabase();
      putDatabase(file);
      assertRefused('replaced');
      recordCageDatabase();
      assertHidden([file]);
    });

    it('a launch refused as missing does not make a later decoy acceptable', () => {
      process.env.DATABASE_PATH = path.join(root, 'late', 'db.sqlite');
      recordCageDatabase();
      assertRefused('missing');
      put(process.env.DATABASE_PATH, 'decoy');
      assertRefused('replaced');
    });

    it('a server restart accepts a folder that was replaced on purpose', () => {
      const { data, secrets } = publicInstall();
      recordCageDatabase();
      fs.renameSync(data, `${data}-old`);
      publicInstall();
      assertRefused('replaced');
      recordCageDatabase();
      assertHidden(secrets);
    });

    it('a database restored or rebuilt inside the same folder needs no restart', () => {
      const { data, secrets } = publicInstall();
      recordCageDatabase();
      fs.renameSync(put(path.join(data, 'restored.tmp'), SECRET), process.env.DATABASE_PATH!);
      assertHidden(secrets);
    });

    it('a database in memory has nothing to hide and does not stop the chat', () => {
      process.env.DATABASE_PATH = ':memory:';
      recordCageDatabase();
      assertReadable(path.join(project, 'readme.txt'));
    });

    it('with the sandbox off nothing is checked', () => {
      process.env.DATABASE_PATH = path.join(root, 'not-there', 'db.sqlite');
      process.env.NASSAJ_PROVIDER_CAGE = 'false';
      const args = ['-c', 'true'];
      const launch = resolveCagedLaunch({ userId: 1, provider: 'claude', cmd: 'sh', args, cwd: project });
      assert.equal(launch.cmd, 'sh');
      assert.equal(launch.args, args);
    });
  });

  // I1: the folder a chat works in must not decide whether the data folder is hidden.
  describe('a chat opened at or inside the data folder', () => {
    it('is refused in the data folder and in the folders the server keeps there', () => {
      const { data } = publicInstall();
      fs.mkdirSync(path.join(data, 'node', 'bin'), { recursive: true });
      for (const cwd of [data, path.join(data, 'node', 'bin'), path.join(data, 'scheduled-backups')]) assertRefused('working_folder', { cwd });
    });

    it('is refused in a data folder outside the home folder, whose programs the server runs', () => {
      const data = path.join(root, 'srv');
      process.env.DATABASE_PATH = path.join(data, 'db.sqlite');
      putDatabase(process.env.DATABASE_PATH);
      put(path.join(data, 'node', 'bin', 'node'), PUBLIC);
      process.env.PATH = `${data}/node/bin:${process.env.PATH}`;
      fs.symlinkSync(data, path.join(home, 'alias'));
      for (const cwd of [data, path.join(home, 'alias'), path.join(data, 'node'), path.join(data, 'migration-backups')]) {
        assertRefused('working_folder', { cwd });
      }
    });

    it('a project beside the database works while everything else there stays hidden', () => {
      const data = path.join(root, 'srv');
      process.env.DATABASE_PATH = path.join(data, 'db.sqlite');
      const secrets = [...putDatabase(process.env.DATABASE_PATH), put(path.join(data, 'app.key'), SECRET)];
      const cwd = path.join(data, 'projects', 'mine');
      put(path.join(cwd, 'readme.txt'), PUBLIC);
      assertHidden(secrets, { cwd });
      const result = caged('echo ok > made; cat readme.txt', { cwd });
      assert.equal(result.stdout, PUBLIC, result.stderr);
      assert.equal(fs.readFileSync(path.join(cwd, 'made'), 'utf8'), 'ok\n');
    });

    it('a cache folder linked into the data folder cannot bring it back', () => {
      const { data } = publicInstall();
      fs.symlinkSync(data, path.join(home, '.cache'));
      assertRefused('shared_store');
    });
  });

  it('a data folder inside the project is hidden, and writing there fails instead of being lost', () => {
    process.env.DATABASE_PATH = path.join(project, 'data', 'db.sqlite');
    assertHidden(putDatabase(process.env.DATABASE_PATH));
    const result = caged('(echo x > data/new); echo "write=$?"; echo ok > made; cat readme.txt');
    assert.match(result.stdout, /write=[1-9]/);
    assert.match(result.stdout, new RegExp(PUBLIC));
    assert.equal(fs.readFileSync(path.join(project, 'made'), 'utf8'), 'ok\n', 'the project stays writable');
  });

  it('a database directly in the project folder: refused, a copy made during the chat could not be hidden', () => {
    process.env.DATABASE_PATH = path.join(project, 'db.sqlite');
    putDatabase(process.env.DATABASE_PATH);
    assertRefused('working_folder');
  });

  it('a database directly in the home folder leaves projects and other folders usable', () => {
    process.env.DATABASE_PATH = path.join(home, 'db.sqlite');
    assertHidden(putDatabase(process.env.DATABASE_PATH));
    assertReadable(path.join(project, 'readme.txt'));
    assertReadable(put(path.join(home, 'other', 'file.txt'), PUBLIC));
  });

  it('a database directly in ~/.local/share leaves the programs there usable', () => {
    process.env.DATABASE_PATH = path.join(home, '.local', 'share', 'db.sqlite');
    assertHidden(putDatabase(process.env.DATABASE_PATH));
    assertReadable(put(path.join(home, '.local', 'share', 'claude', 'versions', 'x'), PUBLIC));
  });

  it('a database in a system folder leaves that folder usable', () => {
    process.env.DATABASE_PATH = '/etc/hostname';
    const result = caged('cat /etc/hostname; grep -c root /etc/passwd');
    assert.match(result.stdout, /^[1-9]\d*\n$/, 'the file named as the database is hidden, its neighbour is not');
  });

  it('a database in the application folder hides only its own files', () => {
    process.env.DATABASE_PATH = path.join(root, 'app', 'auth.db');
    const files = putDatabase(process.env.DATABASE_PATH);
    const { hideLast, maskFiles } = cageDatabaseOverlay({ cmd: 'sh', cwd: path.join(root, 'app') }, { appRoot: path.join(root, 'app') });
    assert.deepEqual(maskFiles, files.slice(0, 4).sort());
    assert.deepEqual(hideLast.map((entry) => path.basename(entry.path)).sort(),
      ['migration-backups', 'nassaj-update-db-snapshots', 'scheduled-backups']);
  });

  it('a side file that vanishes while it is listed is looked up once more', () => {
    process.env.DATABASE_PATH = path.join(home, 'db.sqlite');
    put(process.env.DATABASE_PATH, SECRET);
    const readdir = fs.readdirSync;
    let calls = 0;
    const listing = mock.method(fs, 'readdirSync', (dir: string) => {
      calls += 1;
      return calls === 1 ? [...readdir(dir), 'db.sqlite-wal'] : readdir(dir);
    });
    try {
      assert.deepEqual(cageDatabaseOverlay({ cmd: 'sh', cwd: project }).maskFiles, [process.env.DATABASE_PATH]);
      assert.equal(calls, 2);
    } finally { listing.mock.restore(); }
  });

  it('the server warns once at start when the database shares its folder, and only with the sandbox on', () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      process.env.DATABASE_PATH = path.join(home, 'db.sqlite');
      put(process.env.DATABASE_PATH, SECRET);
      process.env.NASSAJ_PROVIDER_CAGE = 'false';
      recordCageDatabase();
      assert.equal(warn.mock.callCount(), 0);
      process.env.NASSAJ_PROVIDER_CAGE = 'true';
      recordCageDatabase();
      assert.equal(warn.mock.callCount(), 1);
      assert.match(String(warn.mock.calls[0].arguments[0]), /shares its folder/);
      publicInstall();
      recordCageDatabase();
      assert.equal(warn.mock.callCount(), 1, 'its own folder needs no warning');
    } finally { warn.mock.restore(); }
  });

  it('the program being started and the Node.js of the server come back from the data folder', () => {
    process.env.DATABASE_PATH = path.join(root, 'srv', 'db.sqlite');
    const [secret] = putDatabase(process.env.DATABASE_PATH);
    const started = path.join(root, 'srv', 'harness', 'started');
    fs.mkdirSync(path.dirname(started));
    put(started, `#!/bin/sh\ncat '${put(path.join(root, 'srv', 'node-v1', 'lib'), PUBLIC)}' '${secret}'\n`);
    fs.chmodSync(started, 0o755);
    process.execPath = put(path.join(root, 'srv', 'node-v1', 'bin', 'node'), PUBLIC);
    const result = caged('', { cmd: started });
    assert.equal(result.stdout, PUBLIC, result.stderr);
  });

  it('a linked Node.js folder on PATH keeps working', () => {
    const { data } = publicInstall();
    const tool = put(path.join(data, 'node-v24', 'bin', 'made-up-tool'), `#!/bin/sh\ncat "${data}/node/lib/part"\n`);
    fs.chmodSync(tool, 0o755);
    put(path.join(data, 'node-v24', 'lib', 'part'), PUBLIC);
    fs.symlinkSync(path.join(data, 'node-v24'), path.join(data, 'node'));
    const result = caged('made-up-tool');
    assert.equal(result.stdout, PUBLIC, result.stderr);
  });

  it('the fixed ~/.local/share/nassaj-dev mask stays whole, whichever database is configured', () => {
    const dev = putDatabase(path.join(home, '.local', 'share', 'nassaj-dev', 'db.sqlite'));
    dev.push(put(path.join(path.dirname(dev[0]), 'chat-images', 'bucket', 'image_0.png'), SECRET));
    publicInstall();
    assertHidden(dev);
    process.env.DATABASE_PATH = dev[0];
    assertHidden(dev);
    assertHidden(dev, { cwd: home });
  });
});
