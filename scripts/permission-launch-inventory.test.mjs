// T-2218: a pure line shift in server/ must not need a manual inventory reseal, while every
// real launch-site change (added, removed or re-expressed site, unreviewed classification,
// moved reviewed control) still fails --check or --mutation-test exactly as before.
// Each case runs the real CLI on its own copy of server/ (source and JSON files only).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = 'scripts/permission-launch-inventory.mjs';
const INVENTORY = 'server/modules/execution-permissions/permission-launch-inventory.json';
const CLASSIFICATIONS = 'server/modules/execution-permissions/permission-launch-classifications.json';
const COPIED = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.json']);
const WRITER_LOCK = 'server/modules/conversations/writer-lock.ts';
const WRITER_LOCK_SITE = 'childProcess.spawnSync(';
const TYPESCRIPT_MODULES = path.dirname(path.dirname(
  createRequire(import.meta.url).resolve('typescript/package.json'),
));
// Files whose sites are pinned by line-sensitive checks: system.js and index.js controls,
// a runtime-registry anchor file, and a plain single-site file.
const SHIFTED = [
  'server/index.js',
  'server/routes/system.js',
  'server/shared/codex-executable.js',
  'server/modules/websocket/services/chat-websocket.service.ts',
  WRITER_LOCK,
];

// Each copy is ~40 MB of server source: never default to the RAM-backed /tmp.
const SCRATCH = process.env.NASSAJ_TEST_TMP || process.env.TMPDIR || '/var/tmp';

/** Copies the script and the server source tree into a fresh scratch directory. */
function makeCopy() {
  const root = fs.mkdtempSync(path.join(SCRATCH, 't2218-inventory-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(REPO, SCRIPT), path.join(root, SCRIPT));
  fs.cpSync(path.join(REPO, 'server'), path.join(root, 'server'), {
    recursive: true,
    filter: source => (fs.statSync(source).isDirectory()
      ? path.basename(source) !== 'node_modules'
      : COPIED.has(path.extname(source))),
  });
  fs.symlinkSync(TYPESCRIPT_MODULES, path.join(root, 'node_modules'), 'dir');
  return root;
}

/** Rewrites one copied file through `transform`, failing if the transform changes nothing. */
function edit(root, relative, transform) {
  const file = path.join(root, relative);
  const before = fs.readFileSync(file, 'utf8');
  const after = transform(before);
  assert.notEqual(after, before, `edit had no effect on ${relative}`);
  fs.writeFileSync(file, after);
}

/** Inserts `count` comment lines at the top of a source text, after any shebang. */
function shiftLines(source, count) {
  const padding = Array.from({ length: count }, (_, index) => `// t2218 shift ${index}\n`).join('');
  if (!source.startsWith('#!')) return padding + source;
  const firstBreak = source.indexOf('\n') + 1;
  return source.slice(0, firstBreak) + padding + source.slice(firstBreak);
}

/** Runs the inventory CLI in `root`; resolves to { code, stdout, stderr } without throwing. */
async function inventory(root, flag) {
  try {
    const { stdout, stderr } = await run(process.execPath, [path.join(root, SCRIPT), flag], {
      cwd: root, maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: String(error.stdout), stderr: String(error.stderr) };
  }
}

/** Runs `body` with a fresh copy and always removes it afterwards. */
async function withCopy(body) {
  const root = makeCopy();
  try {
    await body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const read = (root, relative) => fs.readFileSync(path.join(root, relative), 'utf8');

describe('T-2218 permission launch inventory and line shifts', { concurrency: true }, () => {
  it('passes --check and --mutation-test after a pure line shift, with no reseal', async () => {
    await withCopy(async root => {
      const committed = read(root, INVENTORY);
      for (const [index, file] of SHIFTED.entries()) edit(root, file, text => shiftLines(text, index + 3));
      const check = await inventory(root, '--check');
      assert.equal(check.code, 0, check.stderr);
      const mutation = await inventory(root, '--mutation-test');
      assert.equal(mutation.code, 0, mutation.stderr);
      assert.match(mutation.stdout, /^mutation-rejected:/u);
      assert.equal((await inventory(root, '--write')).code, 0);
      assert.equal(read(root, INVENTORY), committed, 'a line shift must not change the committed file');
    });
  });

  it('keeps no line numbers in the committed inventory', () => {
    const entries = JSON.parse(fs.readFileSync(path.join(REPO, INVENTORY), 'utf8')).entries;
    assert.ok(entries.length > 0);
    assert.deepEqual(entries.filter(entry => 'line' in entry).map(entry => entry.id), []);
  });

  it('still fails an added site, before and after --write', async () => {
    await withCopy(async root => {
      edit(root, WRITER_LOCK, text => `${text}\nexport const t2218 = () => childProcess.spawn('x', []);\n`);
      const check = await inventory(root, '--check');
      assert.notEqual(check.code, 0);
      assert.match(check.stderr, /PERMISSION_LAUNCH_INVENTORY_DRIFT/u);
      assert.equal((await inventory(root, '--write')).code, 0);
      const resealed = await inventory(root, '--check');
      assert.notEqual(resealed.code, 0);
      assert.match(resealed.stderr, /PERMISSION_LAUNCH_SITE_SET_UNREVIEWED/u);
    });
  });

  it('still fails a removed site, before and after --write', async () => {
    await withCopy(async root => {
      edit(root, WRITER_LOCK, text => text.replace(WRITER_LOCK_SITE, 'Reflect.apply('));
      const check = await inventory(root, '--check');
      assert.match(check.stderr, /PERMISSION_LAUNCH_INVENTORY_DRIFT/u);
      assert.equal((await inventory(root, '--write')).code, 0);
      assert.match((await inventory(root, '--check')).stderr, /PERMISSION_LAUNCH_SITE_SET_UNREVIEWED/u);
    });
  });

  it('still fails a changed call expression at the same line', async () => {
    await withCopy(async root => {
      edit(root, WRITER_LOCK, text => text.replace(WRITER_LOCK_SITE, '(childProcess.spawnSync)('));
      const check = await inventory(root, '--check');
      assert.match(check.stderr, /PERMISSION_LAUNCH_INVENTORY_DRIFT/u);
      assert.equal((await inventory(root, '--write')).code, 0);
      assert.match((await inventory(root, '--check')).stderr, /PERMISSION_LAUNCH_SITE_SET_UNREVIEWED/u);
    });
  });

  it('still fails an unreviewed classification, before and after --write', async () => {
    await withCopy(async root => {
      edit(root, CLASSIFICATIONS, text => {
        const parsed = JSON.parse(text);
        parsed.rules = parsed.rules.filter(rule => rule.prefix !== `${WRITER_LOCK}#`);
        return `${JSON.stringify(parsed, null, 2)}\n`;
      });
      edit(root, WRITER_LOCK, text => shiftLines(text, 4));
      const check = await inventory(root, '--check');
      assert.match(check.stderr, /PERMISSION_LAUNCH_INVENTORY_DRIFT/u);
      assert.equal((await inventory(root, '--write')).code, 0);
      assert.match(
        (await inventory(root, '--check')).stderr,
        /PERMISSION_LAUNCH_INVENTORY_UNREVIEWED:server\/modules\/conversations\/writer-lock\.ts#/u,
      );
    });
  });

  it('still rejects a changed reviewed release control after a line shift', async () => {
    await withCopy(async root => {
      edit(root, 'server/index.js', text => shiftLines(text, 6)
        .replace("[SAFE_RESTART_GATE_SCRIPT, '--json'],", "[SAFE_RESTART_GATE_SCRIPT, '--json', '-x'],"));
      const mutation = await inventory(root, '--mutation-test');
      assert.notEqual(mutation.code, 0);
      assert.match(mutation.stderr, /PERMISSION_LAUNCH_RELEASE_CONTROL_REGRESSION:server\/index\.js#/u);
    });
  });

  it('still rejects a reviewed system route control moved out of its anchors', async () => {
    await withCopy(async root => {
      edit(root, 'server/routes/system.js', text => shiftLines(text, 5).replace(
        'function runForegroundAction(req, res, action, id, row) {',
        'function runForegroundActionMoved(req, res, action, id, row) {',
      ));
      const mutation = await inventory(root, '--mutation-test');
      assert.notEqual(mutation.code, 0);
      assert.match(mutation.stderr, /PERMISSION_LAUNCH_CONTROL_CLASSIFICATION_REGRESSION/u);
    });
  });
});
