/**
 * B-1930 acceptance: every Claude spawn is told ONE exact, existing, servable
 * image directory (NASSAJ_IMAGE_DIR + one system-prompt line), and an image the
 * model writes there is served 200 by the real assistant-images router, while a
 * dot-dir guess inside the workspace still gets 403.
 *
 * Framework: node:test + node:assert/strict, real temp filesystem + real HTTP.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';

import express from 'express';

import {
  ASSISTANT_CWD_IMAGES_DIRNAME,
  createAssistantImagesRouter,
  deriveAllowedRoots,
  encodeProjectPathForScratchpad,
} from '../routes/assistant-images.js';
import {
  IMAGE_DIR_ENV_VAR, applyAssistantImageDir, assistantImageInstruction, ensureAssistantImageDir,
} from './assistant-image-dir.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const OVERLAY_ID = '1eb513ba-4c4b-447d-9933-d099638d0eb3';

let base;
let tmpBase;
let projectRoot;
let overlay;
let server;
let baseUrl;
/** Session table the fake resolver reads: id -> deriveAllowedRoots args. */
const sessions = new Map();

before(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aidir-')));
  tmpBase = path.join(base, 'tmp');
  projectRoot = path.join(base, 'proj');
  overlay = path.join(projectRoot, '.git', 'nassaj-session-overlays', 'instances', OVERLAY_ID, 'workspace');
  await mkdir(tmpBase, { mode: 0o755 });
  await mkdir(path.join(overlay, '.tmp'), { recursive: true });
  await mkdir(path.join(projectRoot, '.tmp'), { recursive: true });

  const app = express();
  const auth = (req, _res, next) => {
    req.user = { id: 1 };
    req.assertCurrentIdentity = () => true;
    next();
  };
  app.use('/api/assistant-images', createAssistantImagesRouter({
    authenticateToken: auth,
    resolveAllowedRoots: (sessionId) => {
      const args = sessions.get(sessionId);
      if (!args) return null;
      return { roots: deriveAllowedRoots({ sessionId, scratchpadBases: [], tmpBases: [tmpBase], ...args }),
        isCurrent: () => true };
    },
  }));
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await rm(base, { recursive: true, force: true });
});

function fetchImage(sessionId, imagePath) {
  return fetch(`${baseUrl}/api/assistant-images?session=${sessionId}&path=${encodeURIComponent(imagePath)}`);
}

function spawnOptions() {
  return { env: { PATH: '/usr/bin' }, systemPrompt: { type: 'preset', preset: 'claude_code', append: 'BASE' } };
}

test('a spawn in the project root gets NASSAJ_IMAGE_DIR, the dir exists 0700, and it is announced', async () => {
  const sdkOptions = spawnOptions();
  const dir = applyAssistantImageDir(sdkOptions, projectRoot, { tmpBase });

  assert.equal(typeof dir, 'string');
  assert.equal(sdkOptions.env[IMAGE_DIR_ENV_VAR], dir);
  assert.ok(dir.startsWith(path.join(tmpBase, ASSISTANT_CWD_IMAGES_DIRNAME) + path.sep));
  const info = await lstat(dir);
  assert.ok(info.isDirectory());
  assert.equal(info.mode & 0o777, 0o700);
  assert.ok(sdkOptions.systemPrompt.append.startsWith('BASE'));
  assert.ok(sdkOptions.systemPrompt.append.includes(dir), 'the literal path is announced');
  assert.match(sdkOptions.systemPrompt.append, /```image/);
});

test('an image written in the announced dir is served 200 for that session', async () => {
  const sdkOptions = spawnOptions();
  const dir = applyAssistantImageDir(sdkOptions, projectRoot, { tmpBase });
  const image = path.join(dir, 'shot.png');
  await writeFile(image, PNG);
  sessions.set('root-sid', { projectRoot });

  const res = await fetchImage('root-sid', image);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('an overlay spawn is served through the session overlay derived from its transcript', async () => {
  const sdkOptions = spawnOptions();
  const dir = applyAssistantImageDir(sdkOptions, overlay, { tmpBase });
  const image = path.join(dir, 'overlay.png');
  await writeFile(image, PNG);
  const encoding = encodeProjectPathForScratchpad(overlay);
  sessions.set('overlay-sid', { projectRoot, overlayWorkspace: overlay, encodings: [encoding] });
  // A session that only knows the project root (no overlay evidence) gets nothing extra.
  sessions.set('no-overlay-sid', { projectRoot });

  assert.equal((await fetchImage('overlay-sid', image)).status, 200);
  assert.equal((await fetchImage('no-overlay-sid', image)).status, 403);
});

test('the old guesses still get 403: a dot-dir in the workspace', async () => {
  const guess = path.join(projectRoot, '.tmp', 'guess.png');
  await writeFile(guess, PNG);
  sessions.set('root-sid', { projectRoot });
  assert.equal((await fetchImage('root-sid', guess)).status, 403);
});

test('another project never reaches this project image dir', async () => {
  const dir = ensureAssistantImageDir(projectRoot, { tmpBase });
  const image = path.join(dir, 'private.png');
  await writeFile(image, PNG);
  const other = path.join(base, 'other');
  await mkdir(other, { recursive: true });
  sessions.set('other-sid', { projectRoot: other });
  assert.equal((await fetchImage('other-sid', image)).status, 403);
});

test('a hostile pre-existing symlink is refused: no env var and no announcement', async () => {
  const hostileBase = path.join(base, 'hostile');
  await mkdir(hostileBase, { mode: 0o755 });
  await mkdir(path.join(base, 'elsewhere'));
  await symlink(path.join(base, 'elsewhere'), path.join(hostileBase, ASSISTANT_CWD_IMAGES_DIRNAME));
  const sdkOptions = spawnOptions();

  assert.equal(applyAssistantImageDir(sdkOptions, projectRoot, { tmpBase: hostileBase }), null);
  assert.equal(sdkOptions.env[IMAGE_DIR_ENV_VAR], undefined);
  assert.equal(sdkOptions.systemPrompt.append, 'BASE');
});

test('the Claude spawn path wires the image dir after the per-user env rebuild', async () => {
  const source = await readFile(new URL('../claude-sdk.js', import.meta.url), 'utf8');
  const rebuild = source.indexOf('sdkOptions.env = claudeSpawnEnvFor(');
  const wired = source.indexOf('applyAssistantImageDir(sdkOptions,');
  assert.ok(rebuild > 0 && wired > rebuild, 'applyAssistantImageDir runs after claudeSpawnEnvFor');
});

test('the Claude image dir is set before the iron-rule guard so the guard stays last (review B5)', async () => {
  const source = await readFile(new URL('../claude-sdk.js', import.meta.url), 'utf8');
  const wired = source.indexOf('applyAssistantImageDir(sdkOptions,');
  const guard = source.indexOf('await assertClaudeSpawnEnvAllowed(sdkOptions.env, { cwd: sdkOptions.cwd ?? options.cwd');
  assert.ok(wired > 0 && guard > wired, 'applyAssistantImageDir runs before assertClaudeSpawnEnvAllowed');
});

test('the announcement asks for a unique file name: the folder is shared per tree (review B1)', () => {
  const line = assistantImageInstruction('/x/dir');
  assert.match(line, /unique/);
  assert.match(line, /timestamp/);
});

test('a forbidden project root gets no image dir and no announcement (review B4a)', () => {
  const sdkOptions = spawnOptions();
  assert.equal(applyAssistantImageDir(sdkOptions, '/', { tmpBase }), null);
  assert.equal(sdkOptions.env[IMAGE_DIR_ENV_VAR], undefined);
  assert.equal(sdkOptions.systemPrompt.append, 'BASE');
});
