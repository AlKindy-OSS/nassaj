/**
 * T-2274 acceptance: an Antigravity chat stays on the model and level it was
 * started on or last changed to, on both transports, and opening it again shows
 * that level. agy itself does not remember it: a resumed conversation without
 * `--model` runs on the member's own agy setting (measured on agy 1.6.3).
 *
 * Runs the real database, model store, model list, routes and agy-cli.js with a
 * stand-in agy that records its arguments, writes transcript lines shaped like
 * agy's, and refuses a model it does not offer the way agy does.
 */
import './shared/__tests__/sandbox-home.js';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import express from 'express';

import { closeConnection, initializeDatabase, participantsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { AGY_BRAIN_UNDER_HOME } from '@/modules/providers/list/antigravity/agy-brain-layout.js';
import { getAgyBrainDir } from '@/modules/providers/list/antigravity/agy-brain-dir.js';
import { CREDENTIAL_HANDLE, ownCredentialHandle } from '@/services/isolation/credential-choice.js';
import { AppError } from '@/shared/utils.js';

import { nameConversationInRunLog } from './modules/providers/list/antigravity/__tests__/agy-run-log-fixture.js';
import {
  agyStep, cutStep, toJsonl, wrapRequest, writeBrain,
} from './modules/providers/list/antigravity/__tests__/agy-transcript-fixture.js';
import { installFakeHarnessBinary } from './shared/__tests__/harness-binary-fixtures.js';

const launchEnv: Record<string, string> = { PATH: process.env.PATH ?? '' };
const isolation = await import('@/services/isolation/resolve-provider-env.js');
mock.module('./services/isolation/resolve-provider-env.js', {
  namedExports: { ...isolation, resolveProviderEnv: () => ({ ...launchEnv }), resolveCatalogEnv: () => ({ ...launchEnv }) },
});
// The permit of a model-list read has its own tests; here the read itself matters.
mock.module('./modules/execution-permissions/runtime-catalog.js', { namedExports: {
  runAuthorizedProviderCatalog: (_provider: unknown, _user: unknown, _principal: unknown, probe: () => unknown) => probe(),
} });
// A run in which Claude would stop nothing (ADR-275 S7 has its own tests).
mock.module('./modules/providers/list/antigravity/agy-run-policy.js', { namedExports: { openAgyRunPolicy: async () => null } });

const { abortAntigravitySession, spawnAntigravity } = await import('./agy-cli.js');
const { agyAcpPool } = await import('./modules/providers/list/antigravity/agy-acp-runner.js');
const { providerModelsService } = await import('./modules/providers/services/provider-models.service.js');
const { __resetAgyModelsCliCircuit } = await import('./modules/providers/list/antigravity/antigravity-models-cli.client.js');
const { default: providerRouter } = await import('./modules/providers/provider.routes.js');

await initializeDatabase();
const memberId = Number(userDb.createUser('agy-level-member', 'hash', 'user').id);
const brainRoot = getAgyBrainDir(memberId);
const agyHome = brainRoot.slice(0, -AGY_BRAIN_UNDER_HOME.length - 1);
launchEnv.HOME = agyHome;
const cwd = path.join(homedir(), 'work');
for (const dir of [agyHome, cwd]) fs.mkdirSync(dir, { recursive: true });

const LOW = 'gemini-helium-low';
const HIGH = 'gemini-helium-high';
const MODELS: Record<string, string> = {
  [LOW]: 'Gemini Helium (Low)', [HIGH]: 'Gemini Helium (High)', 'gemini-4-hydrogen-low': 'Gemini Hydrogen (Low)',
};
/** What agy runs on without `--model`: the member's own agy setting. */
const AGY_DEFAULT = HIGH;

launchEnv.FAKE_ACP_DEFAULT_MODEL = AGY_DEFAULT;

const LAUNCHES = path.join(agyHome, 'launches.jsonl');
const OFFERED = path.join(agyHome, 'offered.json');
const LIST_DOWN = path.join(agyHome, 'list-down');
/** While it exists, agy opens the conversation, prints this text as its error and never answers. */
const FAILURE = path.join(agyHome, 'failure');
const QUOTA = 'Error: Individual quota reached. Resets in 3h.';
const HANG = 'hang';
const ACP_LOG = path.join(agyHome, '.fake-acp.log');
const acpAgent = pathToFileURL(path.resolve(import.meta.dirname, 'modules/providers/shared/acp/__tests__/fake-acp-agent.mjs')).href;
fs.writeFileSync(installFakeHarnessBinary(homedir(), 'antigravity'), `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const offered = JSON.parse(fs.readFileSync(${JSON.stringify(OFFERED)}, 'utf8'));
if (args[0] === 'acp') { import(${JSON.stringify(acpAgent)}); }
else if (args[0] === 'models') {
  if (fs.existsSync(${JSON.stringify(LIST_DOWN)})) process.exit(1);
  for (const [id, label] of Object.entries(offered)) console.log(id + '\\t' + label);
} else {
  fs.appendFileSync(${JSON.stringify(LAUNCHES)}, JSON.stringify(args) + '\\n');
  const asked = valueOf('--model');
  const model = asked === null ? ${JSON.stringify(AGY_DEFAULT)} : Object.keys(offered).find((id) => id === asked || offered[id] === asked);
  if (!model) {
    process.stderr.write('error: invalid model selection (--model "' + asked + '" --effort ""): model ' + asked
      + ' is not recognized as a known model or custom model in settings\\nAvailable models:\\n');
    process.exit(1);
  }
  const id = valueOf('--conversation') ?? require('crypto').randomUUID();
  const logs = path.join(${JSON.stringify(brainRoot)}, id, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  (${nameConversationInRunLog})(fs, path, args, id);
  const file = path.join(logs, 'transcript.jsonl');
  if (fs.existsSync(${JSON.stringify(FAILURE)})) {
    const failure = fs.readFileSync(${JSON.stringify(FAILURE)}, 'utf8');
    if (failure === ${JSON.stringify(HANG)}) { setTimeout(() => process.exit(1), 20000); return; }
    process.stderr.write(failure + '\\n');
    process.exit(1);
  }
  const next = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean).length : 0;
  const created_at = new Date().toISOString();
  fs.appendFileSync(file, [
    { step_index: next, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at,
      content: '<USER_REQUEST>\\n' + args[1] + '\\n</USER_REQUEST>' },
    { step_index: next + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at, model,
      content: 'reply', input_tokens: 10, output_tokens: 2, cache_read_tokens: 0 },
  ].map((step) => JSON.stringify(step) + '\\n').join(''));
  process.stdout.write('reply');
}
`, { mode: 0o755 });

const readLines = (file: string): any[] => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

/** Sets what agy offers; Nassaj reads it again only when `reread`. */
async function offer(models: Record<string, string>, { listDown = false, reread = true } = {}): Promise<void> {
  fs.writeFileSync(OFFERED, JSON.stringify(models));
  if (listDown) fs.writeFileSync(LIST_DOWN, ''); else fs.rmSync(LIST_DOWN, { force: true });
  if (!reread) return;
  __resetAgyModelsCliCircuit();
  await providerModelsService.invalidateProviderModels('antigravity', memberId);
}

const without = (id: string): Record<string, string> => Object.fromEntries(Object.entries(MODELS).filter(([key]) => key !== id));

type Turn = { flag: string | null; model: string | null; code?: string; exitCode: number; id: string; spawnKey?: string };

type SendExtras = { text?: string; options?: object; onFrame?: (frame: any) => void; onSessionId?: (id: string) => void };

/** Sends one message and says which `--model` agy got and which model answered. */
async function send(sessionId?: string, model?: string, { text = 'hello', options = {}, onFrame, onSessionId }: SendExtras = {}): Promise<Turn> {
  const before = readLines(LAUNCHES).length;
  const sent: any[] = [];
  await spawnAntigravity(text, { sessionId, cwd, projectPath: cwd, model, ...options }, {
    userId: memberId, setSessionId: (id: string) => onSessionId?.(id), send: (frame: unknown) => { sent.push(frame); onFrame?.(frame); },
  });
  const args = readLines(LAUNCHES)[before] as string[] | undefined;
  assert.ok(process.env.NASSAJ_AGY_ACP || args, `agy was not started: ${JSON.stringify(sent)}`);
  const created = sent.filter((frame) => frame.kind === 'session_created');
  const id = created.at(-1)?.newSessionId ?? sessionId;
  return {
    flag: args?.includes('--model') ? args[args.indexOf('--model') + 1] : null,
    model: lastModel(id), id, spawnKey: created[0]?.newSessionId,
    code: sent.find((frame) => frame.kind === 'error')?.code,
    exitCode: sent.find((frame) => frame.kind === 'complete')?.exitCode,
  };
}

function lastModel(id: string): string | null {
  const steps = readLines(path.join(brainRoot, id, '.system_generated', 'logs', 'transcript.jsonl'));
  return steps.findLast((step) => step.type === 'PLANNER_RESPONSE')?.model ?? null;
}

const pick = (sessionId: string, model: string) => providerModelsService.changeActiveModel('antigravity', { sessionId, model });

/** A saved chat from before this change, with agy's cut and full files. */
async function savedChat(models: Array<string | undefined>): Promise<string> {
  const id = randomUUID();
  const steps = models.flatMap((model, turn) => [
    agyStep(turn * 2, 'USER_INPUT', { content: wrapRequest(`سؤال ${'طويل '.repeat(400)}`) }),
    agyStep(turn * 2 + 1, 'PLANNER_RESPONSE', { content: `جواب ${'طويل '.repeat(400)}`, ...(model ? { model } : {}) }),
  ]);
  const { cutPath } = await writeBrain(brainRoot, id, toJsonl(steps.map((step) => cutStep(step))), toJsonl(steps));
  sessionsDb.createSession(id, 'antigravity', cwd, undefined, undefined, undefined, cutPath);
  participantsDb.recordSpawn(id, memberId);
  return id;
}

let caller: { id: number; role: string } | null = null;
const app = express();
app.use((req, _res, next) => { Object.assign(req, { user: caller, assertCurrentIdentity: () => true }); next(); });
app.use('/api/providers', providerRouter);
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(error instanceof AppError ? error.statusCode : 500).json({ error: String(error) });
});
const server: Server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));

/** What opening the saved chat answers. */
async function shownModel(sessionId: string, user: typeof caller = { id: memberId, role: 'user' }): Promise<string | number> {
  caller = user;
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/api/providers/antigravity/sessions/${sessionId}/active-model`);
  return response.ok ? (await response.json()).data.model : response.status;
}

after(async () => {
  await agyAcpPool.shutdown();
  await new Promise((resolve) => server.close(resolve));
  closeConnection();
});
beforeEach(async () => {
  delete process.env.NASSAJ_AGY_ACP;
  fs.rmSync(FAILURE, { force: true });
  await offer(MODELS);
});

test('A1: a chat started on Low stays on Low', async () => {
  const first = await send(undefined, LOW);
  assert.deepEqual([first.exitCode, first.model], [0, LOW]);
  // The picker's current choice of another chat travels with the turn and must not matter.
  for (const other of [undefined, 'gemini-4-hydrogen-low']) {
    const next = await send(first.id, other);
    assert.deepEqual([next.flag, next.model], [MODELS[LOW], LOW]);
  }
});

test('A2: after a change to High, the next message and the one after it get High', async () => {
  const { id } = await send(undefined, LOW);
  await pick(id, HIGH);
  for (let turn = 0; turn < 2; turn += 1) assert.equal((await send(id)).flag, MODELS[HIGH]);
});

test('A3: "agy default" chosen in the chat sends no model', async () => {
  const { id } = await send(undefined, LOW);
  await pick(id, 'auto');
  assert.equal((await send(id)).flag, null);
  assert.equal((await send(id)).flag, null);
});

test('a chat started on "agy default" stays on it, whatever model answered', async () => {
  for (const chosen of ['auto', '', undefined]) {
    const { id, spawnKey, model } = await send(undefined, chosen);
    assert.equal(model, AGY_DEFAULT);
    assert.equal((await send(id)).flag, null, `started with ${String(chosen)}`);
    assert.equal((await send(spawnKey)).flag, null, 'the same under the temporary id of the first turn');
    assert.equal(await shownModel(id), 'auto');
  }
});

test('A4: a last model missing from a live list is not sent; with no live list it is', async () => {
  const id = await savedChat([LOW]);
  await offer(without(LOW));
  const omitted = await send(id);
  assert.deepEqual([omitted.flag, omitted.exitCode], [null, 0]);

  const offline = await savedChat([LOW]);
  await offer(MODELS, { listDown: true });
  assert.deepEqual([(await send(offline)).flag, lastModel(offline)], [LOW, LOW]);
});

test('A5: with ACP on, the full id is set on every turn and "agy default" sets nothing', async () => {
  process.env.NASSAJ_AGY_ACP = '1';
  const setModels = () => readLines(ACP_LOG).filter((line) => line.event === 'set_model').map((line) => line.modelId);
  const { id, exitCode, model } = await send(undefined, LOW);
  assert.deepEqual([exitCode, model], [0, LOW]);
  await send(id);
  assert.deepEqual(setModels(), [LOW, LOW]);
  await pick(id, HIGH);
  await send(id);
  await send(id);
  assert.deepEqual(setModels().slice(2), [HIGH, HIGH]);

  const onDefault = await send(undefined, 'auto');
  assert.equal(onDefault.model, AGY_DEFAULT, 'the reply names the model that answered');
  await send(onDefault.id);
  assert.equal(setModels().length, 4);
  assert.equal(await shownModel(onDefault.id), 'auto');
});

test('A7: opening a saved chat shows the model of its last reply', async () => {
  assert.equal(await shownModel(await savedChat([HIGH, LOW])), LOW);
  const { id } = await send(undefined, LOW);
  assert.equal(await shownModel(id), LOW);
  await pick(id, HIGH);
  assert.equal(await shownModel(id), HIGH);

  const noTranscript = randomUUID();
  sessionsDb.createSession(noTranscript, 'antigravity', cwd);
  assert.equal(await shownModel(noTranscript), 'auto');
  assert.equal(await shownModel(id, null), 404);
  assert.equal(await shownModel(randomUUID()), 404);
});

test('older replies without a recorded model: no model is sent and "agy default" is shown', async () => {
  const id = await savedChat([undefined, undefined]);
  assert.equal(await shownModel(id), 'auto');
  assert.equal((await send(id)).flag, null);
  assert.equal((await send(id)).flag, MODELS[AGY_DEFAULT], 'from then on the chat keeps what answered');
});

test('agy refuses a retired last model once; the next message works', async () => {
  const id = await savedChat([LOW]);
  await providerModelsService.getProviderModels('antigravity', {}, memberId);
  await offer(without(LOW), { reread: false });
  const refused = await send(id);
  assert.deepEqual([refused.flag, refused.exitCode, refused.code], [MODELS[LOW], 1, 'model_not_supported']);
  const recovered = await send(id);
  assert.deepEqual([recovered.flag, recovered.exitCode], [null, 0]);
});

/** Sends the first message of a chat while agy fails with `failure`, then lets agy work again. */
async function failedFirstTurn(failure: string, model?: string): Promise<Turn> {
  fs.writeFileSync(FAILURE, failure);
  const turn = await send(undefined, model);
  fs.rmSync(FAILURE);
  assert.deepEqual([turn.exitCode, turn.model], [1, null]);
  return turn;
}

test('a first message that fails on quota keeps the chosen level for the next one', async () => {
  const { id, code } = await failedFirstTurn(QUOTA, LOW);
  assert.equal(code, 'usage_limit');
  assert.equal(await shownModel(id), LOW);
  const next = await send(id);
  assert.deepEqual([next.flag, next.model], [MODELS[LOW], LOW]);

  const onDefault = await failedFirstTurn(QUOTA, 'auto');
  assert.equal((await send(onDefault.id)).flag, null);
});

test('with ACP on, a first message that fails on quota keeps the chosen level too', async () => {
  process.env.NASSAJ_AGY_ACP = '1';
  const setModels = () => readLines(ACP_LOG).filter((line) => line.event === 'set_model').map((line) => line.modelId);
  const { id, exitCode, code } = await send(undefined, LOW, { text: '#fail' });
  assert.deepEqual([exitCode, code], [1, 'usage_limit']);
  const before = setModels().length;
  await send(id);
  assert.deepEqual(setModels().slice(before), [LOW]);
});

test('a first message whose model agy refuses does not keep that model', async () => {
  const { id, code } = await failedFirstTurn(`error: invalid model selection (--model "${LOW}" --effort "")`, LOW);
  assert.equal(code, 'model_not_supported');
  const next = await send(id);
  assert.deepEqual([next.flag, next.exitCode], [null, 0]);
});

/** Stops the first message of a chat before any reply; `whileRunning` gets the conversation id. */
async function stoppedFirstTurn(whileRunning: (id: string) => Promise<unknown> = async () => {}): Promise<string> {
  fs.writeFileSync(FAILURE, HANG);
  const known = new Set(fs.readdirSync(brainRoot));
  let spawnKey = '';
  const turn = send(undefined, LOW, { onSessionId: (id) => { spawnKey ||= id; } });
  let created: string | undefined;
  for (let i = 0; i < 200 && !(created && spawnKey); i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    created = fs.readdirSync(brainRoot).find((name) => !known.has(name));
  }
  assert.ok(created && spawnKey, 'agy opened the conversation');
  await whileRunning(created);
  fs.rmSync(FAILURE);
  assert.equal(abortAntigravitySession(spawnKey), true);
  const { id, exitCode, model } = await turn;
  assert.deepEqual([id, model], [created, null]);
  assert.notEqual(exitCode, 0);
  return id;
}

test('a first message the member stopped keeps the chosen level', async () => {
  assert.equal((await send(await stoppedFirstTurn())).flag, MODELS[LOW]);
});

test('a choice made in the chat before its first message failed is not replaced', async () => {
  assert.equal((await send(await stoppedFirstTurn((id) => pick(id, HIGH)))).flag, MODELS[HIGH]);
});

test('the turn ends only after the choice of its new chat is saved', async () => {
  const { seedSessionModel } = providerModelsService;
  let saved = 0;
  const slow = mock.method(providerModelsService, 'seedSessionModel', async (...args: Parameters<typeof seedSessionModel>) => {
    await new Promise((resolve) => { setTimeout(resolve, 600); });
    await seedSessionModel(...args);
    saved += 1;
  });
  const savedAtEnd: number[] = [];
  const onFrame = (frame: any) => { if (frame.kind === 'complete') savedAtEnd.push(saved); };
  try {
    const { id } = await send(undefined, 'auto', { onFrame });
    assert.equal((await send(id)).flag, null);
    fs.writeFileSync(FAILURE, QUOTA);
    await send(undefined, LOW, { onFrame });
  } finally {
    slow.mock.restore();
  }
  assert.deepEqual(savedAtEnd, [1, 2]);
});

test('the last model is looked up in the list of the credential the turn runs on', async () => {
  const id = await savedChat([LOW]);
  const credential = ownCredentialHandle(memberId, 'agy', id);
  const reads = mock.method(providerModelsService, 'getProviderModels');
  try {
    assert.equal((await send(id, undefined, { options: { [CREDENTIAL_HANDLE]: credential } })).flag, MODELS[LOW]);
    const [provider, options, userId] = reads.mock.calls[0].arguments;
    assert.deepEqual([provider, userId], ['antigravity', memberId]);
    assert.equal(options?.credential, credential);
    assert.ok(reads.mock.calls.length >= 2);
    for (const call of reads.mock.calls) assert.equal(call.arguments[1]?.credential, credential);
  } finally {
    reads.mock.restore();
  }
});

test('A6: no message was ever sent with --effort', () => {
  const launches = [...readLines(LAUNCHES), ...readLines(ACP_LOG).filter((line) => line.event === 'spawn').map((line) => line.argv)];
  assert.ok(launches.length > 10);
  assert.ok(launches.every((args: string[]) => !args.some((arg) => arg.startsWith('--effort'))));
});

test('B-2158: a rejected inferred model is not retried when the catalog is down', async () => {
  const id = await savedChat([LOW]);
  await offer(without(LOW), { listDown: true });
  const refused = await send(id);
  assert.equal(refused.code, 'model_not_supported');
  const recovered = await send(id);
  assert.deepEqual([recovered.flag, recovered.exitCode], [null, 0]);
});
