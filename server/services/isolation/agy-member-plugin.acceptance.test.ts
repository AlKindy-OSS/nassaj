/**
 * B-2130 (ADR-278) in the owner's words: «كل عضو يحصل على إضافة نسّاج الحالية في Antigravity دون خطوة
 * يدوية، والمحادثة لا تتعطل بسببها، والشارة تقول الحقيقة».
 *
 * Every home is a throwaway one under the case HOME and every core a copy. The last group starts from
 * the plugin nassaj-core shipped in October (53 files, commit 1751aa9) and is "not run" on a host
 * without a nassaj-core checkout. The real agy is in agy-member-plugin.real-cli.test.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

// eslint-disable-next-line boundaries/no-unknown -- the badge under test, as in production.
import { nativeRedactHookShipped } from '../model-redaction/native-redact-status.js';

// eslint-disable-next-line boundaries/no-unknown -- this file's own fixture.
import { miniPlugin, writeMiniCore, type MiniFiles } from './__fixtures__/agy-mini-core.js';
import { agyPluginHome, convergeAgyPlugin, loadAgyPluginSource, syncAgyPluginForLaunch, syncAgyPluginsAtBoot } from './agy-member-plugin.js';
import { SYSTEM_ACTOR } from './credential-actor.js';

// The hooks below delete ~/.nassaj-users: never on a real home.
assert.notEqual(os.homedir(), os.userInfo().homedir, 'run through scripts/run-isolated-node-tests.mjs');

const USERS = path.join(os.homedir(), '.nassaj-users');
const PLUGIN = path.join('.gemini', 'config', 'plugins', 'nassaj');
let root: string;
let core: string;
let member = 100;
const home = (id: number = member) => path.join(USERS, String(id));
const installed = (rel = '', id: number = member) => path.join(home(id), PLUGIN, rel);
const read = (rel: string, id: number = member) => fs.readFileSync(installed(rel, id), 'utf8');
const launch = (handle: { grantedBy: number | null } | null = null) => syncAgyPluginForLaunch(member, handle);

/** The member's home as it was: `files` installed, the core path rendered. */
function seed(files: MiniFiles, id: number = member) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(installed(rel, id)), { recursive: true });
    fs.writeFileSync(installed(rel, id), text.replaceAll('@NASSAJ_CORE@', core), { mode: rel.endsWith('.sh') ? 0o755 : 0o644 });
  }
}
/** Every file and link under `dir` with its bytes (or target), inode and time; {} when absent. */
function snapshot(dir: string, identity = true): Record<string, string> {
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => {
    const file = path.join(e.parentPath, e.name);
    const st = fs.lstatSync(file);
    const body = st.isSymbolicLink() ? `-> ${fs.readlinkSync(file)}` : fs.readFileSync(file, 'base64');
    return [path.relative(dir, file), identity ? `${st.ino} ${st.mtimeMs} ${body}` : body];
  }).sort());
}
const assertCurrent = (files: MiniFiles, id: number = member) => {
  const want = Object.fromEntries(Object.entries(files).map(([rel, text]) => [rel, Buffer.from(text.replaceAll('@NASSAJ_CORE@', core)).toString('base64')]).sort());
  assert.deepEqual(snapshot(installed('', id), false), want);
};
/** Where one plugin path is kept aside: under its own name, or that name and a suffix. */
function asideFiles(rel: string, id: number = member): string[] {
  const dir = path.join(home(id), '.nassaj-replaced', 'agy-plugin');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map((digest) => path.join(dir, digest, rel)).flatMap((file) => {
    const names = fs.existsSync(path.dirname(file)) ? fs.readdirSync(path.dirname(file)) : [];
    return names.filter((name) => name === path.basename(file) || name.startsWith(`${path.basename(file)}.`))
      .map((name) => path.join(path.dirname(file), name));
  });
}
/** The texts (or link targets) kept aside for one plugin path. */
const keptAside = (rel: string, id: number = member) => asideFiles(rel, id)
  .map((file) => (fs.lstatSync(file).isSymbolicLink() ? `-> ${fs.readlinkSync(file)}` : fs.readFileSync(file, 'utf8')));

beforeEach(() => {
  member += 1;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'b2130-')));
  core = path.join(root, 'core');
  writeMiniCore(core, miniPlugin('new'));
  process.env.NASSAJ_CORE_DIR = core;
  delete process.env.NASSAJ_AGY_PLUGIN_SYNC;
});
afterEach(() => {
  spawnSync('chmod', ['-R', 'u+rwX', USERS, root]);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(USERS, { recursive: true, force: true });
});

describe('a stale home is brought up to date', () => {
  it('at one launch, and a second launch writes nothing', () => {
    seed({ ...miniPlugin('old'), 'agents/dropped.md': 'dropped card\n' });
    fs.writeFileSync(path.join(home(), '.gemini', 'config', 'import_manifest.json'), '{"imports":[{"name":"nassaj"}]}');
    assert.equal(launch().ok, true);
    assertCurrent(miniPlugin('new'));
    assert.equal(fs.statSync(installed('skills/verify/scripts/run.sh')).mode & 0o111, 0o111);
    assert.equal(fs.readFileSync(path.join(home(), '.gemini', 'config', 'import_manifest.json'), 'utf8'), '{"imports":[{"name":"nassaj"}]}');
    const before = snapshot(home());
    assert.equal(launch().written, 0);
    assert.deepEqual(snapshot(home()), before);
  });

  it('a new member gets the plugin at the first launch', () => {
    assert.equal(launch().ok, true);
    assertCurrent(miniPlugin('new'));
  });

  it('server start alone fixes several homes, and never the operator home or a home without agy', async () => {
    const operator = path.join(os.homedir(), PLUGIN);
    fs.mkdirSync(operator, { recursive: true });
    fs.writeFileSync(path.join(operator, 'hooks.json'), 'operator\n');
    const before = snapshot(path.join(os.homedir(), '.gemini'));
    for (const id of [901, 902]) seed(miniPlugin('old'), id);
    fs.mkdirSync(home(903), { recursive: true });
    fs.mkdirSync(path.join(USERS, '.system', '.gemini'), { recursive: true });
    await syncAgyPluginsAtBoot();
    for (const id of [901, 902]) assertCurrent(miniPlugin('new'), id);
    assert.deepEqual(fs.readdirSync(home(903)), []);
    assert.deepEqual(snapshot(path.join(USERS, '.system')), {});
    assert.deepEqual(snapshot(path.join(os.homedir(), '.gemini')), before);
  });

  it('a core put back to an older version comes back at the next launch, with nothing kept aside', () => {
    launch();
    writeMiniCore(core, miniPlugin('older'));
    launch();
    assertCurrent(miniPlugin('older'));
    assert.equal(fs.existsSync(path.join(home(), '.nassaj-replaced')), false);
  });

  it('a file nassaj installed and no longer ships is removed; its empty folder too', () => {
    writeMiniCore(core, { ...miniPlugin('new'), 'skills/gone/SKILL.md': 'gone\n' });
    launch();
    assert.equal(read('skills/gone/SKILL.md'), 'gone\n');
    writeMiniCore(core, miniPlugin('new'));
    launch();
    assert.equal(fs.existsSync(installed('skills/gone')), false);
    assert.deepEqual(keptAside('skills/gone/SKILL.md'), []);
  });

  it('a grant: only the home the run uses, the credential owner\'s, is updated', () => {
    const grantor = member + 500;
    seed(miniPlugin('old'), grantor);
    seed(miniPlugin('old'));
    assert.equal(launch({ grantedBy: grantor }).ok, true);
    assertCurrent(miniPlugin('new'), grantor);
    assertCurrent(miniPlugin('old'));
    assert.equal(agyPluginHome(member, { grantedBy: grantor }), home(grantor));
  });
});

describe('what the member put there is recoverable', () => {
  it('an added file, an edited card and a link; another plugin and the settings stay as they are', () => {
    launch();
    const config = path.join(home(), '.gemini', 'config');
    fs.mkdirSync(path.join(config, 'plugins', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(config, 'plugins', 'mine', 'plugin.json'), 'mine\n');
    for (const name of ['config.json', 'mcp_config.json']) fs.writeFileSync(path.join(config, name), `{"theirs":"${name}"}`);
    const others = () => [snapshot(path.join(config, 'plugins', 'mine')), ...['config.json', 'mcp_config.json'].map((n) => fs.readFileSync(path.join(config, n), 'utf8'))];
    const before = others();
    fs.writeFileSync(installed('agents/added.md'), 'added\n');
    fs.writeFileSync(installed('agents/researcher.md'), 'edited\n');
    const outside = path.join(root, 'outside.md');
    fs.writeFileSync(outside, 'outside\n');
    fs.rmSync(installed('skills/verify/SKILL.md'));
    fs.symlinkSync(outside, installed('skills/verify/SKILL.md'));
    launch();
    assertCurrent(miniPlugin('new'));
    assert.deepEqual(keptAside('agents/added.md'), ['added\n']);
    assert.deepEqual(keptAside('agents/researcher.md'), ['edited\n']);
    assert.deepEqual(keptAside('skills/verify/SKILL.md'), [`-> ${outside}`]);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside\n');
    assert.deepEqual(others(), before);
  });

  it('a file or link where a folder belongs, and a folder where a file belongs', () => {
    seed({ agents: 'a file\n', 'hooks.json/inner.txt': 'inner\n' });
    fs.symlinkSync(root, installed('skills'));
    launch();
    assertCurrent(miniPlugin('new'));
    assert.deepEqual(keptAside('agents'), ['a file\n']);
    assert.deepEqual(keptAside('skills'), [`-> ${root}`]);
    assert.deepEqual(keptAside('hooks.json/inner.txt'), ['inner\n']);
  });

  it('the plugin folder itself is a link: the link is kept, its target is untouched', () => {
    const target = path.join(root, 'elsewhere');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'hooks.json'), 'theirs\n');
    fs.mkdirSync(path.dirname(installed()), { recursive: true });
    fs.symlinkSync(target, installed());
    launch();
    assertCurrent(miniPlugin('new'));
    assert.deepEqual(snapshot(target, false), { 'hooks.json': Buffer.from('theirs\n').toString('base64') });
    assert.deepEqual(keptAside('nassaj'), [`-> ${target}`]);
  });

  it('the plugin folder linked to one place and later to another: both links are kept', () => {
    const targets = ['one', 'two'].map((name) => path.join(root, name));
    fs.mkdirSync(path.dirname(installed()), { recursive: true });
    for (const target of targets) {
      fs.mkdirSync(target);
      fs.rmSync(installed(), { recursive: true, force: true });
      fs.symlinkSync(target, installed());
      launch();
    }
    assertCurrent(miniPlugin('new'));
    assert.deepEqual(keptAside('nassaj').sort(), targets.map((target) => `-> ${target}`));
  });

  it('a kept copy changed in place, then the first edit again: both are kept', () => {
    launch();
    fs.writeFileSync(installed('agents/researcher.md'), 'first\n');
    launch();
    fs.writeFileSync(asideFiles('agents/researcher.md')[0], 'changed\n');
    fs.writeFileSync(installed('agents/researcher.md'), 'first\n');
    launch();
    assertCurrent(miniPlugin('new'));
    assert.deepEqual(keptAside('agents/researcher.md').sort(), ['changed\n', 'first\n']);
  });

  it('the same edit twice is kept once; a huge or special file is never read', () => {
    launch();
    for (let round = 0; round < 2; round += 1) { fs.writeFileSync(installed('agents/researcher.md'), 'again\n'); launch(); }
    assert.deepEqual(keptAside('agents/researcher.md'), ['again\n']);
    fs.rmSync(installed('hooks.json'));
    execFileSync('mkfifo', [installed('hooks.json')]);
    fs.truncateSync(installed('agents/researcher.md'), 8 * 1024 ** 3);
    assert.equal(launch().ok, true);
    assertCurrent(miniPlugin('new'));
  });

  it('an ownership record naming paths outside the plugin deletes nothing', () => {
    launch();
    const victim = path.join(home(), 'victim.txt');
    fs.writeFileSync(victim, 'keep\n');
    const record = path.join(home(), '.gemini', 'config', '.nassaj-agy-plugin.json');
    fs.writeFileSync(record, fs.readFileSync(record, 'utf8').replace('"agents/researcher.md"', '"../../../../victim.txt"'));
    launch();
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep\n');
    assertCurrent(miniPlugin('new'));
  });
});

describe('it never stops a chat and never writes where it must not', () => {
  for (const [name, link] of [['config', '.gemini/config'], ['plugins', '.gemini/config/plugins'], ['.gemini', '.gemini']]) {
    it(`a linked ${name}: nothing is written`, () => {
      const target = path.join(root, 'target');
      fs.mkdirSync(target);
      fs.mkdirSync(path.dirname(path.join(home(), link)), { recursive: true });
      fs.symlinkSync(target, path.join(home(), link));
      assert.equal(launch().ok, false);
      // Provisioning (not this module) may write its own files through a linked .gemini.
      assert.deepEqual(Object.keys(snapshot(target)).filter((rel) => /nassaj|config|plugins/u.test(rel)), []);
    });
  }

  it('no core, no manifest, a broken manifest, or a core without the plugin: the installed files stay', () => {
    seed(miniPlugin('old'));
    const before = snapshot(installed());
    const manifest = path.join(core, 'dist', 'MANIFEST.json');
    for (const breakIt of [() => fs.writeFileSync(manifest, '{"files":{}}'), () => fs.writeFileSync(manifest, '{'), () => fs.rmSync(manifest),
      () => fs.rmSync(core, { recursive: true })]) {
      breakIt();
      assert.equal(launch().ok, false);
      assert.deepEqual(snapshot(installed()), before);
    }
  });

  it('a core caught mid-edit: good files are installed, the bad one keeps its installed copy, nothing is removed', () => {
    seed({ ...miniPlugin('old'), 'agents/extra.md': 'extra\n' });
    fs.appendFileSync(path.join(core, 'agy', 'nassaj', 'agents', 'researcher.md'), 'half an edit');
    launch();
    const { 'agents/researcher.md': _bad, ...good } = miniPlugin('new');
    assertCurrent({ ...good, 'agents/researcher.md': miniPlugin('old')['agents/researcher.md'], 'agents/extra.md': 'extra\n' });
    // The same with the hooks: the working guards stay.
    writeMiniCore(core, miniPlugin('newer'));
    fs.appendFileSync(path.join(core, 'agy', 'nassaj', 'hooks.json'), ' ');
    launch();
    assert.equal(read('hooks.json'), miniPlugin('new')['hooks.json'].replaceAll('@NASSAJ_CORE@', core));
    assert.equal(read('agents/researcher.md'), 'card newer\n');
  });

  it('a home that cannot be written: no throw, the installed files stay', () => {
    seed(miniPlugin('old'));
    execFileSync('chmod', ['-R', 'a-w', path.join(home(), '.gemini', 'config')]);
    assert.equal(launch().ok, false);
    assertCurrent(miniPlugin('old'));
  });

  it('one path that cannot be written does not stop the others', () => {
    seed(miniPlugin('old'));
    fs.chmodSync(installed('agents'), 0o555);
    assert.equal(launch().ok, false);
    assert.equal(read('agents/researcher.md'), 'card old\n');
    assert.match(read('hooks.json'), /gate\.js new/u);
  });

  it('a core path that is not plain is refused: it goes unquoted into a shell', () => {
    const odd = path.join(root, 'co re;x');
    writeMiniCore(odd, miniPlugin('new'));
    process.env.NASSAJ_CORE_DIR = odd;
    assert.equal(launch().ok, false);
    assert.equal(fs.existsSync(installed()), false);
  });

  it('the off switch, a missing user and the system user: nothing happens', async () => {
    seed(miniPlugin('old'));
    process.env.NASSAJ_AGY_PLUGIN_SYNC = '0';
    launch();
    await syncAgyPluginsAtBoot();
    assertCurrent(miniPlugin('old'));
    delete process.env.NASSAJ_AGY_PLUGIN_SYNC;
    for (const nobody of [null, undefined, '', 0, '../x', SYSTEM_ACTOR]) assert.equal(syncAgyPluginForLaunch(nobody as never, null).ok, true);
    assert.deepEqual(fs.readdirSync(USERS), [String(member)]);
    assert.equal(agyPluginHome(null, null), null);
  });

  it('two processes at once, from an edited start: hooks.json is always there and whole', async () => {
    seed(miniPlugin('old'));
    fs.writeFileSync(installed('hooks.json'), '{"edited":true}');
    const other = path.join(root, 'core2');
    writeMiniCore(other, miniPlugin('two'));
    const module = fileURLToPath(new URL('./agy-member-plugin.js', import.meta.url));
    const script = path.join(root, 'loop.mjs');
    fs.writeFileSync(script, `const { syncAgyPluginForLaunch } = await import(${JSON.stringify(module)});
      for (let i = 0; i < 60; i += 1) { process.env.NASSAJ_CORE_DIR = process.argv[2 + (i % 2)]; syncAgyPluginForLaunch(${member}, null); }`);
    const run = (first: string, second: string) => new Promise((resolve) => {
      spawn(process.execPath, ['--import', 'tsx', script, first, second], { stdio: 'ignore' }).once('close', resolve);
    });
    let running = true;
    const both = Promise.all([run(core, other), run(other, core)]).finally(() => { running = false; });
    const seen = new Set<string>();
    while (running) {
      for (let i = 0; i < 200; i += 1) seen.add(read('hooks.json'));
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    assert.deepEqual(await both, [0, 0]);
    const whole = [miniPlugin('new')['hooks.json'].replaceAll('@NASSAJ_CORE@', core), miniPlugin('two')['hooks.json'].replaceAll('@NASSAJ_CORE@', other)];
    for (const text of seen) assert.ok(text === '{"edited":true}' || whole.includes(text), text);
    assert.ok(seen.size > 1, 'the reader saw the file change');
    launch();
    assertCurrent(miniPlugin('new'));
  });
});

/** The sync's clock moves `stepMs` at every look, so its budget is a number of steps, not real time. */
const slowClock = (t: TestContext, stepMs: number) => {
  let now = 0;
  t.mock.method(performance, 'now', () => { now += stepMs; return now; });
};
/** A clock that moves with the work itself: 1 ms for each look at a path. */
const workClock = (t: TestContext) => {
  let now = 0;
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof lstat>) => { now += 1; return lstat(...args); });
  t.mock.method(performance, 'now', () => now);
};
const asideRoot = () => path.join(home(), '.nassaj-replaced', 'agy-plugin');
const fill = (rel: string, count: number) => {
  fs.mkdirSync(installed(rel), { recursive: true });
  for (let i = 0; i < count; i += 1) fs.writeFileSync(installed(`${rel}/mine-${i}.md`), `mine ${i}\n`);
};
/** Every text kept aside for this member, however it was filed. */
const allKept = () => Object.values(snapshot(path.join(home(), '.nassaj-replaced'), false)).map((body) => Buffer.from(body, 'base64').toString());

describe('B-2143: a warning only when the plugin is not as shipped', () => {
  const swaps: [string, () => void][] = [
    ['a file swapped for a folder', () => {
      fs.rmSync(installed('plugin.json'));
      seed({ 'plugin.json/inner.txt': 'mine\n' });
    }],
    ['a folder swapped for a file', () => {
      fs.rmSync(installed('agents'), { recursive: true });
      seed({ agents: 'mine\n' });
    }],
  ];
  for (const [name, swap] of swaps) {
    it(`${name}: repaired in one launch without a warning`, (t) => {
      launch();
      swap();
      const warn = t.mock.method(console, 'warn', () => {});
      const result = launch();
      assert.deepEqual([result.ok, result.errors], [true, []]);
      assert.equal(warn.mock.callCount(), 0);
      assertCurrent(miniPlugin('new'));
      assert.deepEqual(allKept(), ['mine\n']);
    });
  }

  it('another process removed the same extra file first, and is writing one now: no warning', (t) => {
    launch();
    seed({ 'agents/extra.md': 'mine\n', 'agents/.researcher.md.123.0123456789ab.tmp': 'half' });
    const link = fs.linkSync;
    t.mock.method(fs, 'linkSync', (from: string, to: string) => { link(from, `${root}/elsewhere`); fs.rmSync(from); link(from, to); });
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(launch().ok, true);
    assert.equal(warn.mock.callCount(), 0);
  });

  it('an extra file that cannot be taken away: a warning', (t) => {
    launch();
    seed({ 'agents/extra.md': 'mine\n' });
    fs.chmodSync(installed('agents'), 0o555);
    const warn = t.mock.method(console, 'warn', () => {});
    assert.equal(launch().ok, false);
    assert.equal(warn.mock.callCount(), 1);
  });
});

describe('B-2143: a plugin that cannot be checked or repaired is not "as shipped"', () => {
  it('the plugin folder is a link to shipped content and cannot be set aside', () => {
    launch();
    const target = path.join(root, 'elsewhere');
    fs.renameSync(installed(), target);
    fs.symlinkSync(target, installed());
    fs.writeFileSync(path.join(home(), '.nassaj-replaced'), 'a file\n');
    assert.equal(launch().ok, false);
    assert.equal(fs.readlinkSync(installed()), target);
  });

  for (const rel of ['', 'agents']) {
    it(`a folder that cannot be listed: ${rel || 'the plugin itself'}`, () => {
      launch();
      seed({ 'agents/extra.md': 'mine\n' });
      fs.chmodSync(installed(rel), 0o300);
      assert.equal(launch().ok, false);
    });
  }

  for (const linked of ['.nassaj-replaced', '.nassaj-replaced/agy-plugin']) {
    it(`a folder to move whole while ${linked} is a link: nothing goes through the link`, () => {
      launch();
      fs.rmSync(installed('plugin.json'));
      fill('plugin.json', 2);
      const target = path.join(root, 'target');
      fs.mkdirSync(target);
      fs.mkdirSync(path.dirname(path.join(home(), linked)), { recursive: true });
      fs.symlinkSync(target, path.join(home(), linked));
      assert.equal(convergeAgyPlugin(home(), loadAgyPluginSource(), 0).ok, false);
      assert.deepEqual(fs.readdirSync(target), []);
      assert.equal(read('plugin.json/mine-1.md'), 'mine 1\n');
    });
  }
});

describe('B-2143: the order of the steps', () => {
  it('hooks.json first and never missing or partial; the member\'s file has its second name before it is replaced', (t) => {
    seed(miniPlugin('old'));
    seed({ 'hooks.json': '{"edited":true}', 'agents/extra.md': 'extra\n' });
    const mine = { 'hooks.json': '{"edited":true}', 'agents/researcher.md': 'card old\n', 'agents/extra.md': 'extra\n' };
    const whole = ['{"edited":true}', miniPlugin('new')['hooks.json'].replaceAll('@NASSAJ_CORE@', core)];
    const renamed: string[] = [];
    let steps = 0;
    const check = () => {
      steps += 1;
      assert.ok(whole.includes(read('hooks.json')), 'hooks.json is there and whole');
      for (const [rel, text] of Object.entries(mine)) {
        const inPlace = fs.existsSync(installed(rel)) && read(rel) === text;
        assert.ok(inPlace || keptAside(rel).includes(text), `${rel} is in place or kept`);
      }
    };
    for (const name of ['writeFileSync', 'renameSync', 'linkSync', 'rmSync', 'mkdirSync', 'chmodSync'] as const) {
      const real = fs[name] as (...args: unknown[]) => unknown;
      t.mock.method(fs, name, (...args: unknown[]) => {
        const result = real(...args);
        if (name === 'renameSync') renamed.push(path.relative(installed(), String(args[1])));
        check();
        return result;
      });
    }
    const result = launch();
    t.mock.restoreAll();
    assert.deepEqual([result.ok, result.errors], [true, []]);
    assert.ok(steps > 10, 'the steps were watched');
    assert.equal(renamed.filter((rel) => !rel.startsWith('..'))[0], 'hooks.json');
    assertCurrent(miniPlugin('new'));
  });

  it('a set-aside copy that cannot be made leaves the member\'s file in place', (t) => {
    launch();
    fs.writeFileSync(installed('agents/researcher.md'), 'mine\n');
    t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('no'), { code: 'EMLINK' }); });
    assert.equal(launch().ok, false);
    assert.equal(read('agents/researcher.md'), 'mine\n');
  });

  it('server start lets other work run between two members', async () => {
    const ids = [911, 912, 913];
    for (const id of ids) seed(miniPlugin('old'), id);
    const seen = new Set<number>();
    let running = true;
    const look = () => {
      seen.add(ids.filter((id) => read('plugin.json', id) === miniPlugin('new')['plugin.json']).length);
      if (running) setImmediate(look);
    };
    setImmediate(look);
    await syncAgyPluginsAtBoot();
    running = false;
    assert.ok(seen.has(1) && seen.has(2), `the server had a turn after each member: ${[...seen]}`);
  });
});

describe('B-2143: the same content is kept once', () => {
  const sets = () => fs.readdirSync(path.join(home(), '.nassaj-replaced', 'agy-plugin'));

  it('put back again beside other changes, or as a folder where a file belongs', () => {
    launch();
    for (let round = 0; round < 3; round += 1) {
      seed({ 'agents/researcher.md': 'same\n', 'agents/own.md': `round ${round}\n` });
      fs.rmSync(installed('plugin.json'));
      seed({ 'plugin.json/inner.txt': 'inner\n' });
      assert.equal(launch().ok, true);
    }
    assert.deepEqual(allKept().sort(), ['inner\n', 'round 0\n', 'round 1\n', 'round 2\n', 'same\n']);
    const before = sets();
    seed({ 'agents/researcher.md': 'same\n' });
    launch();
    assert.deepEqual(sets(), before, 'no empty folder either');
  });

  it('a kept copy that could change later, or is reached through a link, does not count', () => {
    launch();
    seed({ 'agents/researcher.md': 'mine\n' });
    launch();
    const [first] = asideFiles('agents/researcher.md');
    fs.linkSync(first, path.join(root, 'second-name'));
    seed({ 'agents/researcher.md': 'mine\n' });
    launch();
    assert.equal(keptAside('agents/researcher.md').length, 2);
    // A "set" that is a link to the plugin itself would make every file look kept.
    fs.symlinkSync(installed(), path.join(home(), '.nassaj-replaced', 'agy-plugin', '0'));
    seed({ 'agents/researcher.md': 'other\n' });
    launch();
    assert.ok(allKept().includes('other\n'));
  });

  it('an edit made while earlier sets are searched is kept', (t) => {
    launch();
    seed({ 'agents/researcher.md': 'mine 1\n' });
    launch();
    seed({ 'agents/researcher.md': 'mine 1\n' });
    const open = fs.opendirSync;
    t.mock.method(fs, 'opendirSync', (dir: string) => {
      if (dir === asideRoot()) fs.writeFileSync(installed('agents/researcher.md'), 'mine 2\n');
      return open(dir);
    });
    launch();
    assert.deepEqual(allKept().sort(), ['mine 1\n', 'mine 2\n']);
  });

  it('a set with a folder linked back to the plugin does not count', () => {
    launch();
    fs.mkdirSync(path.join(asideRoot(), 'set'), { recursive: true });
    fs.symlinkSync(installed('agents'), path.join(asideRoot(), 'set', 'agents'));
    seed({ 'agents/researcher.md': 'mine\n' });
    launch();
    assert.ok(allKept().includes('mine\n'));
  });

  it('the same text with another mode is kept too', () => {
    launch();
    for (const mode of [0o644, 0o755]) {
      seed({ 'agents/researcher.md': 'mine\n' });
      fs.chmodSync(installed('agents/researcher.md'), mode);
      launch();
    }
    assert.deepEqual(asideFiles('agents/researcher.md').map((file) => fs.statSync(file).mode & 0o777).sort(), [0o644, 0o755]);
  });

  it('a home that stays unwritable does not collect a new copy at each launch', () => {
    launch();
    seed({ 'agents/researcher.md': 'mine\n' });
    fs.chmodSync(installed('agents'), 0o555);
    for (let round = 0; round < 3; round += 1) assert.equal(launch().ok, false);
    assert.deepEqual(keptAside('agents/researcher.md'), ['mine\n']);
  });
});

describe('B-2143: a plugin folder full of files costs a launch a bounded time', () => {
  it('a member\'s own folder goes aside whole when the time is up, and the plugin is as shipped', (t) => {
    launch();
    fill('skills/mine/deep', 400);
    slowClock(t, 1);
    const link = t.mock.method(fs, 'linkSync');
    assert.equal(launch().ok, true);
    assert.ok(link.mock.callCount() < 300, `${link.mock.callCount()} files handled one by one`);
    assertCurrent(miniPlugin('new'));
    assert.equal(allKept().length, 400);
  });

  it('files beside the shipped ones: hooks.json at once, the rest over the next launches, none lost', (t) => {
    seed(miniPlugin('old'));
    fill('agents', 700);
    slowClock(t, 1);
    const first = launch();
    assert.equal(first.ok, false);
    assert.ok(first.removed > 0 && first.removed < 300, `${first.removed} removed`);
    for (const [rel, text] of Object.entries(miniPlugin('new'))) assert.equal(read(rel), text.replaceAll('@NASSAJ_CORE@', core));
    let launches = 1;
    while (!launch().ok) { launches += 1; assert.ok(launches < 20); }
    assertCurrent(miniPlugin('new'));
    assert.equal(allKept().filter((text) => text.startsWith('mine ')).length, 700);
  });

  it('many earlier sets do not stop the clearing: looking for a kept copy has its own share', (t) => {
    launch();
    for (let i = 0; i < 400; i += 1) fs.mkdirSync(path.join(home(), '.nassaj-replaced', 'agy-plugin', `set-${i}`), { recursive: true });
    fill('agents', 90);
    slowClock(t, 1);
    assert.ok(launch().removed > 20);
  });

  it('a long search through earlier sets leaves half of the time for the clearing', (t) => {
    launch();
    for (let i = 0; i < 60; i += 1) fs.mkdirSync(path.join(asideRoot(), `set-${i}`), { recursive: true });
    fill('agents', 90);
    workClock(t);
    const { removed } = launch();
    assert.ok(removed > 8, `${removed} removed`);
  });

  it('a huge number of earlier sets is not listed to the end', (t) => {
    launch();
    for (let i = 0; i < 500; i += 1) fs.mkdirSync(path.join(asideRoot(), `set-${i}`), { recursive: true });
    fill('agents', 50);
    let now = 0;
    const next = fs.Dir.prototype.readSync;
    t.mock.method(fs.Dir.prototype, 'readSync', function readSync(this: fs.Dir) { now += 1; return next.call(this); });
    t.mock.method(performance, 'now', () => now);
    assert.equal(launch().removed, 50);
  });

  it('time spent on the place of a shipped file is not taken from the extra files', (t) => {
    launch();
    fs.rmSync(installed('plugin.json'));
    fill('plugin.json', 400);
    fill('agents', 50);
    slowClock(t, 1);
    assert.equal(launch().ok, true);
    assertCurrent(miniPlugin('new'));
  });

  it('a full folder in the place of hooks.json: the hooks are there after one launch', (t) => {
    fill('hooks.json', 400);
    slowClock(t, 1);
    assert.equal(launch().ok, true);
    assertCurrent(miniPlugin('new'));
    assert.equal(allKept().length, 400);
  });

  it('no time at all: every shipped file is still installed, and nassaj\'s own old files stay its own', () => {
    writeMiniCore(core, { ...miniPlugin('old'), 'agents/dropped.md': 'dropped\n' });
    launch();
    writeMiniCore(core, miniPlugin('new'));
    const result = convergeAgyPlugin(home(), loadAgyPluginSource(), 0);
    assert.equal(result.ok, false);
    assertCurrent({ ...miniPlugin('new'), 'agents/dropped.md': 'dropped\n' });
    assert.equal(launch().ok, true);
    assertCurrent(miniPlugin('new'));
    assert.equal(fs.existsSync(path.join(home(), '.nassaj-replaced')), false);
  });
});

const REAL_CORE = process.env.NASSAJ_TEST_CORE_DIR ?? path.join(os.userInfo().homedir, 'nassaj-core');
const OCTOBER = '1751aa9';
const hasOctober = spawnSync('git', ['-C', REAL_CORE, 'cat-file', '-e', `${OCTOBER}:agy/nassaj/hooks.json`]).status === 0;

describe('with a copy of the real nassaj-core, from the October plugin', { skip: hasOctober ? false : `no nassaj-core history at ${REAL_CORE}` }, () => {
  let copy: string;
  beforeEach(() => {
    copy = path.join(root, 'real-core');
    for (const part of ['agy', 'dist', 'hooks', 'scripts']) fs.cpSync(path.join(REAL_CORE, part), path.join(copy, part), { recursive: true });
    // This build's redaction bundle: nassaj-core gets it only after the release (RELEASING, invariant 6).
    const bundle = path.join('hooks', 'model-secret-redact');
    fs.rmSync(path.join(copy, bundle), { recursive: true });
    fs.cpSync(fileURLToPath(new URL('../../assets/claude-hooks/model-secret-redact', import.meta.url)), path.join(copy, bundle), { recursive: true });
    fs.mkdirSync(installed(), { recursive: true });
    execFileSync('sh', ['-c', 'git -C "$1" archive "$2" agy/nassaj | tar -x --strip-components=2 -C "$3"', 'sh', REAL_CORE, OCTOBER, installed()]);
    fs.writeFileSync(installed('hooks.json'), read('hooks.json').replaceAll('@NASSAJ_CORE@', copy));
    process.env.NASSAJ_CORE_DIR = copy;
  });
  const badge = () => nativeRedactHookShipped('antigravity', { userId: member, agyHomeFor: () => home() });

  it('one launch: nassaj-core\'s own check is clean and the badge reads as shipped', () => {
    assert.equal(Object.keys(snapshot(installed())).length, 53);
    assert.equal(badge(), false);
    assert.equal(launch().ok, true);
    const check = spawnSync('python3', [path.join(copy, 'scripts', 'sync-harness-homes'), '--check', '--only', 'agy', '--home', home(), '--agy-bin', '/bin/true'], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.equal(badge(), true);
  });

  it('a plugin the member disabled stays disabled, and the badge says so', () => {
    const config = path.join(home(), '.gemini', 'config', 'config.json');
    const disabled = '{"plugins":{"nassaj":{"enabled":false}}}';
    fs.writeFileSync(config, disabled);
    assert.equal(launch().ok, true);
    assert.equal(fs.readFileSync(config, 'utf8'), disabled);
    assert.equal(badge(), false);
    for (const [text, shipped] of [['{"plugins":{"nassaj":{"enabled":true}}}', true], ['{"plugins":{"other":{"enabled":false}}}', true], ['{}', true],
      ['{', false], ['[]', false], ['{"plugins":[]}', false], ['{"plugins":{"nassaj":{"enabled":"no"}}}', false]] as const) {
      fs.writeFileSync(config, text);
      assert.equal(badge(), shipped, text);
    }
    fs.rmSync(config);
    fs.symlinkSync(path.join(root, 'missing'), config);
    assert.equal(badge(), false, 'present but unreadable');
  });
});
