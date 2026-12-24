/**
 * provider-cage-working-folder.acceptance.test.ts (B-2186) — opening a sandboxed chat or terminal on
 * a folder that contains hidden ones, the home folder above all, does not bring them back, and what
 * is hidden cannot be moved out of the way for the next launch. The rest of that folder stays usable.
 *
 * Every case launches a real shell through resolveCagedLaunch and the real bubblewrap, in a
 * throwaway home under /var/tmp (the sandbox replaces /tmp) with made-up files. Skipped when
 * bubblewrap cannot run here.
 *
 * Runner: node scripts/run-isolated-node-tests.mjs server <this file>
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';

import { resolveBwrapPath } from './provider-cage.js';
import { resolveCagedLaunch } from './provider-cage-wiring.js';

const SAVED = ['HOME', 'DATABASE_PATH', 'NASSAJ_PROVIDER_CAGE'].map((name) => [name, process.env[name]] as const);
const SECRET = 'MADE-UP-SECRET';
const PUBLIC = 'MADE-UP-PUBLIC';

let root = '';
let home = '';

/** Writes `text` to a file below the throwaway home, creating its folders, and returns its path. */
function put(relative: string, text: string): string {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** Runs a shell script in the real sandbox, as member 1. */
function caged(script: string, { cwd = home, provider = 'claude' } = {}) {
  const launch = resolveCagedLaunch({ userId: 1, provider, cmd: 'sh', args: ['-c', script], cwd });
  assert.notEqual(launch.cmd, 'sh', 'the launch must be sandboxed');
  return spawnSync(launch.cmd, launch.args, { cwd, encoding: 'utf8' });
}

const bwrap = resolveBwrapPath();
const usable = bwrap !== null && spawnSync(bwrap, ['--unshare-user', '--ro-bind', '/', '/', '--', 'true']).status === 0;

describe('a sandboxed launch on a folder that contains hidden ones (B-2186)', { skip: usable ? false : 'bwrap/userns unavailable' }, () => {
  /** One made-up file in every kind of place the sandbox hides. */
  let secrets: string[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync('/var/tmp/nassaj-cage-cwd-');
    home = path.join(root, 'home');
    process.env.HOME = home;
    process.env.NASSAJ_PROVIDER_CAGE = 'true';
    process.env.DATABASE_PATH = path.join(home, '.local', 'share', 'nassaj', 'db.sqlite');
    secrets = ['.ssh/id_made_up', '.config/gcloud/made-up', '.local/share/nassaj-dev/made-up', '.nassaj-users/2/made-up',
      '.netrc', '.config/gh/hosts.yml', '.codex/auth.json', '.local/share/nassaj/db.sqlite'].map((file) => put(file, SECRET));
    put('.nassaj-users/1/.claude/settings.json', PUBLIC);
    put('.claude/projects/old.jsonl', PUBLIC);
    for (const dir of ['.npm', '.cache', 'project']) fs.mkdirSync(path.join(home, dir));
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  after(() => {
    for (const [name, value] of SAVED) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  for (const provider of ['claude', 'agy']) {
    it(`home folder, ${provider}: every hidden file stays hidden and none can be changed`, () => {
      const list = secrets.map((file) => `'${file}'`).join(' ');
      const result = caged(`echo STARTED; cat ${list}; for f in ${list}; do echo changed > "$f"; done; ls .nassaj-users`, { provider });
      assert.match(result.stdout, /STARTED/, result.stderr);
      assert.doesNotMatch(result.stdout, new RegExp(SECRET));
      assert.equal(result.stdout.trim().split('\n').at(-1), '1', 'only the member\'s own folder is listed');
      for (const file of secrets) assert.equal(fs.readFileSync(file, 'utf8'), SECRET, `${file} was changed`);
    });
  }

  it('a folder above the home folder, and the whole disk: the same', () => {
    for (const cwd of [root, '/']) {
      const result = caged(`echo STARTED; cat ${secrets.map((file) => `'${file}'`).join(' ')}`, { cwd });
      assert.match(result.stdout, /STARTED/, result.stderr);
      assert.doesNotMatch(result.stdout, new RegExp(SECRET), cwd);
    }
  });

  it('the whole disk: the sockets of the host stay hidden and the shell works', () => {
    const result = caged('ls /run | wc -l; echo x > /dev/null && echo DEVICES', { cwd: '/' });
    assert.equal(result.stdout, '0\nDEVICES\n', result.stderr);
  });

  it('a home folder reached through a link: the same', () => {
    for (const target of [home, 'home']) {
      const cwd = path.join(root, `link-${path.basename(path.dirname(target))}`);
      fs.symlinkSync(target, cwd);
      const result = caged('echo ok > made; echo STARTED; cat .ssh/id_made_up .netrc', { cwd });
      assert.equal(result.stdout, 'STARTED\n', result.stderr);
      assert.equal(fs.readFileSync(path.join(home, 'made'), 'utf8'), 'ok\n');
    }
  });

  it('home folder: ordinary files, caches, transcripts and the member\'s own provider home stay writable', () => {
    const places = ['made', 'project/made', '.npm/made', '.cache/made', '.claude/projects/made', '.nassaj-users/1/.claude/made',
      '.local/made', '.local/share/made', '.config/made'];
    const result = caged(`set -e; for f in ${places.join(' ')}; do echo ok > "$f"; done
      echo tmp > .config/tmp; mv .config/tmp .config/made; mkdir .local/share/tool; mv made project/moved
      mv project/moved .local/share/tool/across; cat .nassaj-users/1/.claude/settings.json`);
    assert.equal(result.stdout, PUBLIC, result.stderr);
    for (const file of places.slice(1)) assert.match(fs.readFileSync(path.join(home, file), 'utf8'), /ok|tmp/, file);
    assert.equal(fs.readFileSync(path.join(home, '.local/share/tool/across'), 'utf8'), 'ok\n');
  });

  it('home folder: nothing hidden, nor a folder above it, can be renamed or removed', () => {
    const targets = ['.ssh', '.config', '.config/gcloud', '.config/gh', '.codex', '.local', '.local/share', '.local/share/nassaj',
      '.local/share/nassaj-dev', '.nassaj-users', '.netrc'];
    for (const target of targets) {
      const result = caged(`mv '${target}' '${target}-moved'`);
      assert.match(result.stderr, /Device or resource busy/, `${target}: ${result.stdout}`);
      assert.ok(fs.existsSync(path.join(home, target)), target);
    }
    caged('rm -rf .ssh .netrc .nassaj-users/2 .local/share/nassaj .config/gh');
    for (const file of secrets) assert.equal(fs.readFileSync(file, 'utf8'), SECRET, file);
  });

  it('a project elsewhere in the home folder works as before', () => {
    const result = caged('echo ok > made; cat ../.claude/projects/old.jsonl; (echo x > ../outside) 2>/dev/null || echo READONLY',
      { cwd: path.join(home, 'project') });
    assert.equal(result.stdout, `${PUBLIC}READONLY\n`, result.stderr);
    assert.equal(fs.readFileSync(path.join(home, 'project', 'made'), 'utf8'), 'ok\n');
  });

  it('a launch opened in another member\'s folder does not show it', () => {
    const result = caged('echo STARTED; cat made-up; cat "$0"', { cwd: path.join(home, '.nassaj-users', '2') });
    assert.match(result.stdout, /STARTED/, result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(SECRET));
  });

  it('a launch opened in the member\'s own folder works', () => {
    const cwd = path.join(home, '.nassaj-users', '1');
    const result = caged('echo ok > made; cat .claude/settings.json', { cwd });
    assert.equal(result.stdout, PUBLIC, result.stderr);
    assert.equal(fs.readFileSync(path.join(cwd, 'made'), 'utf8'), 'ok\n');
  });
});
