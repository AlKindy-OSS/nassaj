/**
 * T-2175 acceptance: every non-Claude provider spawn that runs a tool-capable
 * CLI/SDK child gets the same NASSAJ_IMAGE_DIR a Claude spawn gets, and the
 * assistant-images route serves that dir for those sessions — including a
 * session that runs in an overlay, which a non-Claude transcript path cannot
 * prove — with the same bounds as a Claude session.
 *
 * Framework: node:test + node:assert/strict, real temp filesystem + real HTTP.
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';

import express from 'express';

import {
  createAssistantImagesRouter,
  cwdImageDir,
  deriveAllowedRoots,
  sessionOverlayEvidence,
} from '../routes/assistant-images.js';

import { IMAGE_DIR_ENV_VAR, withAssistantImageDir } from './assistant-image-dir.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const OVERLAY_ID = '7c1f2a90-0b3d-4e5f-8a6b-1c2d3e4f5a6b';

let base;
let tmpBase;
let projectRoot;
let overlay;
let server;
let baseUrl;
/** Session table the resolver reads: id -> { provider, jsonlPath, overlayCwd|Error }. */
const sessions = new Map();

before(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aidir-prov-')));
  tmpBase = path.join(base, 'tmp');
  projectRoot = path.join(base, 'proj');
  overlay = path.join(projectRoot, '.git', 'nassaj-session-overlays', 'instances', OVERLAY_ID, 'workspace');
  await mkdir(tmpBase, { mode: 0o755 });
  await mkdir(overlay, { recursive: true });

  const app = express();
  const auth = (req, _res, next) => {
    req.user = { id: 1 };
    req.assertCurrentIdentity = () => true;
    next();
  };
  app.use('/api/assistant-images', createAssistantImagesRouter({
    authenticateToken: auth,
    resolveAllowedRoots: (sessionId) => {
      const row = sessions.get(sessionId);
      if (!row) return null;
      const evidence = sessionOverlayEvidence({
        projectRoot: row.projectRoot ?? projectRoot,
        provider: row.provider,
        jsonlPath: row.jsonlPath ?? null,
        findOverlay: () => {
          if (row.overlayCwd instanceof Error) throw row.overlayCwd;
          return row.overlayCwd ? { cwd: row.overlayCwd, overlayId: OVERLAY_ID } : null;
        },
      });
      return {
        roots: deriveAllowedRoots({
          projectRoot: row.projectRoot ?? projectRoot, sessionId, ...evidence,
          scratchpadBases: [], tmpBases: [tmpBase],
        }),
        isCurrent: () => true,
      };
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

async function imageIn(cwd, name) {
  const env = withAssistantImageDir({ PATH: '/usr/bin' }, cwd, { tmpBase });
  const image = path.join(env[IMAGE_DIR_ENV_VAR], name);
  await writeFile(image, PNG);
  return image;
}

test('withAssistantImageDir returns a new env carrying the cwd image dir and leaves the input alone', () => {
  const input = Object.freeze({ PATH: '/usr/bin' });
  const env = withAssistantImageDir(input, projectRoot, { tmpBase });
  assert.equal(env[IMAGE_DIR_ENV_VAR], cwdImageDir(tmpBase, projectRoot));
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(input[IMAGE_DIR_ENV_VAR], undefined);
});

test('withAssistantImageDir drops an inherited value when no dir can be trusted', () => {
  const env = withAssistantImageDir({ [IMAGE_DIR_ENV_VAR]: '/elsewhere' }, 'relative/cwd', { tmpBase });
  assert.equal(env[IMAGE_DIR_ENV_VAR], undefined);
});

test('a codex session in the project root is served its image dir', async () => {
  const image = await imageIn(projectRoot, 'root.png');
  sessions.set('codex-root', { provider: 'codex', jsonlPath: path.join(base, 'codex-sessions', 'rollout.jsonl') });
  assert.equal((await fetchImage('codex-root', image)).status, 200);
});

test('a non-Claude overlay session is served through its own overlay manifest', async () => {
  const image = await imageIn(overlay, 'overlay.png');
  sessions.set('agy-overlay', { provider: 'antigravity', overlayCwd: overlay });
  sessions.set('agy-no-overlay', { provider: 'antigravity', overlayCwd: null });
  sessions.set('agy-bad-manifest', { provider: 'antigravity', overlayCwd: new Error('manifest mismatch') });
  assert.equal((await fetchImage('agy-overlay', image)).status, 200);
  assert.equal((await fetchImage('agy-no-overlay', image)).status, 403);
  assert.equal((await fetchImage('agy-bad-manifest', image)).status, 403);
});

test('an overlay outside the session project grants nothing', async () => {
  const other = path.join(base, 'other');
  await mkdir(other, { recursive: true });
  const image = await imageIn(overlay, 'foreign.png');
  sessions.set('cursor-foreign', { provider: 'cursor', projectRoot: other, overlayCwd: overlay });
  assert.equal((await fetchImage('cursor-foreign', image)).status, 403);
});

test('a Claude session keeps the transcript-only overlay rule', () => {
  const evidence = sessionOverlayEvidence({
    projectRoot, provider: 'claude', jsonlPath: null,
    findOverlay: () => { throw new Error('must not be consulted for Claude'); },
  });
  assert.deepEqual(evidence, { overlayWorkspace: null, encodings: [] });
});

/** Each tool-capable non-Claude spawn site and the env expression it must hand the child. */
const SPAWN_SITES = [
  ['../openai-codex.js', 'withAssistantImageDir(spawnEnv, workingDirectory)'],
  ['../cursor-cli.js', "withAssistantImageDir(resolveProviderEnv(assertModelRunActor(ws?.userId), 'cursor'"],
  ['../agy-cli.js', "withAssistantImageDir(resolveProviderEnv(assertModelRunActor(userId), 'agy', process.env), cleanCwd)"],
  ['../modules/providers/list/antigravity/agy-acp-runner.js',
    "withAssistantImageDir(resolveProviderEnv(member, 'agy', process.env), cwd)"],
  ['../opencode-cli.js', "'opencode'), workingDir);"],
];

for (const [file, wiring] of SPAWN_SITES) {
  test(`${path.basename(file)} hands its spawn env through withAssistantImageDir`, async () => {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.ok(source.includes(wiring), `${file} must wire: ${wiring}`);
  });
}

// B-1941: Codex gets the dir by env only, like the other non-Claude spawns; its developer
// instructions stay on the runtime-instructions facade (runtime-instructions.test.ts).
test('codex developer instructions carry no extra image line beside the facade', async () => {
  const source = await readFile(new URL('../openai-codex.js', import.meta.url), 'utf8');
  assert.ok(!source.includes('assistantImageInstruction'));
});
