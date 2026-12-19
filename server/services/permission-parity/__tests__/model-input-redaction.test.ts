/**
 * model-input-redaction.test — T-1801 M3 (ADR-236 §3a, §4, §5): in-server model-input redaction
 * for the OpenCode member path and dsh. The in-server redactor (state table §2, source hints,
 * fail-closed WITHHELD), the shared parity broker's post/scrub replies (composed output, MCP
 * content, missing decision, engine error, a failing third-party hook stays non-blocking), the
 * R5 hook-runner rules, and the dsh policy plugin under dsh-tools-host (full output past the old
 * 65,536-char cut, 4 MiB cap, lost channel).
 *
 * Every fake secret is built at run time; none is written in this file.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createKnownValueService } from '@/services/model-redaction/known-value.service.js';
import { collectClaudeHooks, createClaudeHookRunner } from '@/services/permission-parity/claude-hook-runner.js';
import { argumentHash, createParityBroker } from '@/services/permission-parity/parity-broker.js';
import { createParityBroker as createDshBroker } from '@/services/permission-parity/dsh-parity-broker.js';
import {
  MAX_SCAN_CHARS, OVERLAP_CHARS, REDACTION_WARNINGS, WITHHELD_CODES, createFairScheduler, createToolOutputRedactor, scanWindows, sourceHintFor, withheldText,
} from '@/services/permission-parity/tool-output-redaction.js';
import { sourceHintForOutput } from '@/services/permission-parity/tool-output-source-hint.js';
import { createTitleRedactor } from '@/services/permission-parity/title-redaction.js';
import { OPENCODE_GEN1_STORE_RELATIONS } from '@/modules/providers/list/opencode/adapter/gen1/store-relations.js';
import { OpenCodeSessionSynchronizer } from '@/modules/providers/list/opencode/opencode-session-synchronizer.provider.js';
import Database from 'better-sqlite3';
import { MODEL_SOURCES } from '@/services/model-secret-redactor.js';

type Row = Record<string, any>;
const here = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.join(here, 'dsh-tools-host.mjs');
const DSH_PLUGIN = path.resolve(here, '..', '..', '..', 'governance', 'dsh-policy-plugin', 'index.mjs');
const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'model-input-redaction-'));
const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A random value that passes the §2 eligibility floor (hex, 48 chars). */
const randomSecret = () => crypto.randomBytes(24).toString('hex');
const KNOWN = randomSecret();
const KNOWN_PASS = randomSecret();
const UNKNOWN_ENV = `${crypto.randomBytes(20).toString('base64url')}Q9`;
const b64 = (value: string) => Buffer.from(value).toString('base64');
const b64url = (value: string) => Buffer.from(value).toString('base64url');
const fakeJwt = () => [b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })), b64url(JSON.stringify({ sub: crypto.randomUUID() })),
  crypto.randomBytes(32).toString('base64url')].join('.');
const fakeGithubToken = () => `ghp_${crypto.randomBytes(27).toString('base64url').replace(/[-_]/g, 'x').slice(0, 36)}`;

/** A real known-value service over a temp dir holding `values`. */
function knownService(values: string[], { enabled = true } = {}) {
  let recorded: number | null = null;
  const service = createKnownValueService({
    dir: fs.mkdtempSync(path.join(root, 'set-')), collectValues: () => values, watchTargets: () => [],
    readSwitch: () => ({ enabled, macOk: true }),
    provisioning: { isRecorded: () => recorded !== null, record: (at) => { recorded = at; } },
    audit: () => {}, sweepMs: 0, logger: { info: () => {}, warn: () => {} },
  });
  cleanups.push(() => service.stop());
  service.refresh('test');
  return { status: () => service.getStatus(), matcher: service.getKnownMatcher(), substrings: service.getKnownSubstringMatcher() };
}
const liveKnown = () => knownService([KNOWN, KNOWN_PASS]);
function redactor(known = liveKnown(), extra: Row = {}) {
  const warnings: Row[] = [];
  return { warnings, instance: createToolOutputRedactor({ known, warn: (entry: Row) => warnings.push(entry), ...extra }) };
}
const leaks = (text: string, values: string[]) => values.filter((value) => text.includes(value));

describe('T-1801 M3 in-server redactor (ADR-236 §1–§3a)', () => {
  it('source hints: env files, env dumps and database clients are env-shaped; source and MCP are not', async () => {
    const cases: Array<[string, Row, string]> = [
      ['read', { filePath: '/w/.env' }, MODEL_SOURCES.ENV_FILE],
      ['read', { file_path: '/w/.env.production' }, MODEL_SOURCES.ENV_FILE],
      ['read', { filePath: '/w/ecosystem.mina.config.cjs' }, MODEL_SOURCES.ENV_FILE],
      ['read', { filePath: '/w/src/env.ts' }, MODEL_SOURCES.CODE],
      ['bash', { command: 'cat .env | head' }, MODEL_SOURCES.ENV_FILE],
      ['bash', { command: 'grep -r jwt_secret deploy/prod.env' }, MODEL_SOURCES.ENV_FILE],
      ['bash', { command: 'printenv' }, MODEL_SOURCES.ENV_OUTPUT],
      ['bash', { command: 'env | sort' }, MODEL_SOURCES.ENV_OUTPUT],
      ['bash', { command: 'sudo pm2 env 3' }, MODEL_SOURCES.ENV_OUTPUT],
      ['bash', { command: 'docker inspect web' }, MODEL_SOURCES.ENV_OUTPUT],
      ['bash', { command: 'sqlite3 db.sqlite "select * from app_config"' }, MODEL_SOURCES.CONFIG_TABLE],
      ['bash', { command: 'psql -c "table settings"' }, MODEL_SOURCES.CONFIG_TABLE],
      ['bash', { command: 'mysql -e "select 1"' }, MODEL_SOURCES.CONFIG_TABLE],
      ['bash', { command: 'ls -la && git status' }, MODEL_SOURCES.CODE],
      ['bash', { command: 'echo environment' }, MODEL_SOURCES.CODE],
      ['grep', { pattern: 'x', include: '*.env' }, MODEL_SOURCES.ENV_FILE],
      ['github_get_file', { path: 'a' }, MODEL_SOURCES.TEXT],
      ['bash', { command: 'cat .env*' }, MODEL_SOURCES.ENV_FILE],
      ['bash', { command: 'cat config/*.env' }, MODEL_SOURCES.ENV_FILE],
      ['bash', { command: 'docker compose config' }, MODEL_SOURCES.ENV_OUTPUT],
      ['bash', { command: 'docker-compose config' }, MODEL_SOURCES.ENV_OUTPUT],
    ];
    for (const [tool, args, want] of cases) assert.equal(sourceHintFor(tool, args), want, `${tool} ${JSON.stringify(args)}`);
  });

  it('acceptance cases: no known value and no env-shaped secret reaches the model', async () => {
    const { instance } = redactor();
    const jwt = fakeJwt();
    const gh = fakeGithubToken();
    const cases: Array<[string, Row, string, string[]]> = [
      ['read', { filePath: '/w/.env' }, `APP=demo\nJWT_SECRET=${KNOWN}\n`, [KNOWN]],
      ['bash', { command: 'printenv' }, `HOME=/h\nAPI_TOKEN=${UNKNOWN_ENV}\n`, [UNKNOWN_ENV]],
      ['bash', { command: 'node -e "console.log(process.env.X)"' }, `${KNOWN}\n`, [KNOWN]],
      ['bash', { command: 'grep -r jwt_secret .env' }, `.env:jwt_secret=${KNOWN}\n`, [KNOWN]],
      ['bash', { command: 'echo' }, `KEY=${KNOWN}`, [KNOWN]],
      ['bash', { command: 'git remote -v' }, `origin https://bot:${KNOWN_PASS}@git.example.invalid/r.git`, [KNOWN_PASS]],
      ['bash', { command: 'echo' }, `${b64(KNOWN)} ${b64url(KNOWN)} ${encodeURIComponent(KNOWN)}`, [b64(KNOWN), b64url(KNOWN)]],
      ['bash', { command: 'tail app.log' }, `2026-12-04 auth header=Bearer ${jwt} ok`, [jwt]],
      ['bash', { command: 'false' }, `error: request failed with token ${gh}`, [gh]],
      ['bash', { command: 'sqlite3 db "select * from app_config"' }, `jwt_secret|${UNKNOWN_ENV}\nsite|demo`, [UNKNOWN_ENV]],
      ['bash', { command: 'mysql -p' }, `mysql -p${KNOWN} -h db`, [KNOWN]],
      ['bash', { command: 'cat blob' }, `prefix${b64(KNOWN)}suffix`, [b64(KNOWN)]],
      ['github_get_file', {}, `{"token":"${KNOWN}"}`, [KNOWN]],
    ];
    for (const [tool, args, text, secrets] of cases) {
      const out = await instance.redactTexts([text], { tool, args });
      assert.equal(out.withheld, null, `${tool} ${text.slice(0, 30)}`);
      assert.deepEqual(leaks(out.texts[0], secrets), [], `raw value reached the model: ${out.texts[0]}`);
      assert.match(out.texts[0], /«redacted:/);
    }
  });

  it('a 2 MiB output is scanned whole; a value at its end is redacted', async () => {
    const { instance } = redactor();
    const big = `${'lorem ipsum dolor sit amet\n'.repeat(80_000)}TOKEN=${KNOWN}\n`;
    assert.ok(big.length > 2 * 1024 * 1024);
    const out = await instance.redactTexts([big], { tool: 'bash', args: { command: 'cat big.log' } });
    assert.equal(out.withheld, null);
    assert.deepEqual(leaks(out.texts[0], [KNOWN]), []);
  });

  it('false positives: ordinary source code passes unchanged', async () => {
    const { instance } = redactor();
    const source = fs.readFileSync(path.join(here, '..', 'parity-broker.js'), 'utf8');
    const out = await instance.redactTexts([source], { tool: 'read', args: { filePath: '/w/parity-broker.js' } });
    assert.equal(out.texts[0], source);
    assert.equal(out.hits, 0);
  });

  it('state table: switch off → no redaction; unprovisioned → inert + warning; stale → last set + warning', async () => {
    const off = await redactor(knownService([KNOWN], { enabled: false })).instance.redactTexts([`T=${KNOWN}`], { tool: 'bash', args: {} });
    assert.equal(off.texts[0], `T=${KNOWN}`);
    const base = liveKnown();
    const unprovisioned = redactor({ ...base, status: () => ({ ...base.status(), provisioned: false, updatedAt: null }) });
    const raw = await unprovisioned.instance.redactTexts([`T=${KNOWN}`], { tool: 'bash', args: {} });
    assert.equal(raw.texts[0], `T=${KNOWN}`);
    assert.equal(raw.warning, REDACTION_WARNINGS.unprovisioned);
    assert.deepEqual(unprovisioned.warnings.map((w) => w.event), [REDACTION_WARNINGS.unprovisioned]);
    const stale = redactor({ ...base, status: () => ({ ...base.status(), stale: true }) });
    const out = await stale.instance.redactTexts([`T=${KNOWN}`], { tool: 'bash', args: {} });
    assert.deepEqual(leaks(out.texts[0], [KNOWN]), []);
    assert.equal(out.warning, REDACTION_WARNINGS.stale);
  });

  it('fail closed: no set on a provisioned node, a status error, a detector error and oversize withhold', async () => {
    const base = liveKnown();
    const noSet = redactor({ ...base, status: () => ({ ...base.status(), updatedAt: null }) }).instance;
    assert.equal((await noSet.redactTexts(['x'], { tool: 'bash', args: {} })).withheld, WITHHELD_CODES.knownSet);
    const broken = redactor({ ...base, status: () => { throw new Error('boom'); } }).instance;
    assert.equal((await broken.redactTexts(['x'], { tool: 'bash', args: {} })).withheld, WITHHELD_CODES.status);
    const badMatcher = redactor({ ...base, substrings: { findAll: () => { throw new Error('boom'); } } }).instance;
    assert.equal((await badMatcher.redactTexts(['some text here'], { tool: 'bash', args: {} })).withheld, WITHHELD_CODES.engine);
    const small = redactor(base, { maxChars: 1000 }).instance;
    assert.equal((await small.redactTexts(['a'.repeat(600), 'b'.repeat(600)], { tool: 'bash', args: {} })).withheld, WITHHELD_CODES.oversize);
    assert.ok(MAX_SCAN_CHARS >= 4 * 1024 * 1024);
  });

  it('withheld text: fixed, names the code, exit only when known', async () => {
    assert.equal(withheldText('oversize', 3), '[nassaj: output withheld — secret check unavailable (oversize); the command ran, exit=3]');
    assert.equal(withheldText('no_decision'), '[nassaj: output withheld — secret check unavailable (no_decision); the command ran]');
  });
});

describe('T-1801 M3 qa round 1: content hints, chunked scanning, deadline and queue (C2, 10)', () => {
  it('content sniffing: grep -r and git diff of an env file are env-shaped; plain code is not', () => {
    const grep = `src/a.js:1:import x\n.env:API_KEY=${UNKNOWN_ENV}\n`;
    assert.equal(sourceHintForOutput('bash', { command: 'grep -r API_KEY .' }, grep), MODEL_SOURCES.ENV_FILE);
    const diff = `diff --git a/.env.prod b/.env.prod\n+DB_PASSWORD=${UNKNOWN_ENV}\n`;
    assert.equal(sourceHintForOutput('bash', { command: 'git diff' }, diff), MODEL_SOURCES.ENV_FILE);
    assert.equal(sourceHintForOutput('bash', { command: 'git diff' }, '+const a = 1;\n+PORT=3000\n'), MODEL_SOURCES.CODE);
  });

  it('the sniffed cases are redacted end to end (unknown values, assignment rule)', async () => {
    const { instance } = redactor();
    for (const [command, text] of [['grep -r API_KEY .', `.env:API_KEY=${UNKNOWN_ENV}\n`], ['git diff', `+DB_PASSWORD=${UNKNOWN_ENV}\n`],
      ['cat .env*', `SESSION_SECRET=${UNKNOWN_ENV}\n`]]) {
      const out = await instance.redactTexts([text], { tool: 'bash', args: { command } });
      assert.deepEqual(leaks(out.texts![0], [UNKNOWN_ENV]), [], `${command}: ${out.texts![0]}`);
    }
  });

  it('scan windows: fixed pieces cover the text exactly; each window reaches OVERLAP_CHARS past its piece', () => {
    const windows = scanWindows('x'.repeat(250_000), 64 * 1024);
    assert.equal(windows.at(-1)!.core[1], 250_000);
    for (const [i, w] of windows.entries()) {
      if (i > 0) assert.equal(w.core[0], windows[i - 1].core[1]);
      assert.equal(w.from, Math.max(0, w.core[0] - OVERLAP_CHARS));
      assert.equal(w.to, Math.min(250_000, w.core[1] + OVERLAP_CHARS));
    }
  });

  it('a PEM key across a piece boundary is still redacted', async () => {
    const { instance } = redactor(liveKnown(), { chunkChars: 200 });
    const pem = `-----BEGIN ${'PRIVATE KEY'}-----\n${crypto.randomBytes(600).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----`;
    const out = await instance.redactTexts([`${'line\n'.repeat(30)}${pem}\nafter\n`], { tool: 'bash', args: { command: 'cat key' } });
    assert.equal(out.texts![0].includes(pem.split('\n')[3]), false, 'PEM body raw');
  });

  it('qa round 2: known values holding spaces or newlines never leak at a piece boundary, at any offset', async () => {
    const spaced = `${crypto.randomBytes(12).toString('hex')} ${crypto.randomBytes(12).toString('hex')}`;
    const multiline = `${crypto.randomBytes(12).toString('hex')}\n${crypto.randomBytes(12).toString('hex')}`;
    const { instance } = redactor(knownService([spaced, multiline]), { chunkChars: 1024 });
    const leaked: string[] = [];
    for (const value of [spaced, multiline]) {
      for (let at = 1024 - value.length - 2; at <= 1026; at += 1) {
        const text = `${'p'.repeat(at)}${value}${' tail'.repeat(300)}`;
        const out = await instance.redactTexts([text], { tool: 'bash', args: { command: 'cat x' } });
        if (out.texts![0].includes(value.slice(0, 24)) || out.texts![0].includes(value.slice(-24))) leaked.push(`${JSON.stringify(value[24])}@${at}`);
      }
    }
    assert.deepEqual(leaked, []);
  });

  it('qa C2 rounds 1-2: max event-loop stall for 4 MiB of env lines, base64 -w0, a 70K no-break prefix and an open BEGIN', async () => {
    const { instance } = redactor();
    const size = MAX_SCAN_CHARS - 4096;
    let env = '';
    while (env.length < size) env += `API_TOKEN_${env.length}=${crypto.randomBytes(20).toString('hex')}\n`;
    const b64 = crypto.randomBytes(Math.floor(size * 0.75)).toString('base64').slice(0, size);
    const noBreak = `${'A'.repeat(70_000)}${'word '.repeat(Math.floor((size - 70_000) / 5))}`;
    const openBegin = `-----BEGIN ${'RSA PRIVATE KEY'}-----\n${'QUJD'.repeat(Math.floor(size / 4) - 16)}`;
    const stalls: Record<string, number> = {};
    for (const [name, text] of Object.entries({ env, b64, noBreak, openBegin })) {
      let maxGap = 0;
      let last = performance.now();
      const tick = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
      const out = await instance.redactTexts([text], { tool: 'bash', args: { command: 'cat x' } });
      clearInterval(tick);
      stalls[name] = Math.round(maxGap);
      assert.equal(out.withheld, null, name);
    }
    assert.ok(Object.values(stalls).every((ms) => ms < 500), `max stall per input (ms): ${JSON.stringify(stalls)}`);
  });

  it('fail closed: a scan past its deadline is withheld; a full queue and a long queue wait are `busy`', async () => {
    const slow = redactor(liveKnown(), { deadlineMs: -1 }).instance;
    assert.equal((await slow.redactTexts(['x'.repeat(10)], { tool: 'bash', args: {} })).withheld, WITHHELD_CODES.deadline);
    const gate = createFairScheduler({ max: 1, maxQueuedPerRun: 1, waitMs: 50 });
    let release!: () => void;
    const held = gate('a', () => new Promise<void>((resolve) => { release = resolve; }));
    const full = [gate('b', async () => 'b1'), gate('b', async () => 'b2')];
    await assert.rejects(full[1], (error: Row) => error.code === WITHHELD_CODES.busy);
    await assert.rejects(full[0], (error: Row) => error.code === WITHHELD_CODES.busy, 'waited past waitMs');
    release();
    await held;
  });

  it('qa round 2 fairness: one run flooding 12 scans does not delay another run; its deadline starts at work start', async () => {
    const order: string[] = [];
    const gate = createFairScheduler({ max: 2, waitMs: 10_000 });
    const slow = (name: string) => () => new Promise<void>((resolve) => setTimeout(() => { order.push(name); resolve(); }, 40));
    const flood = Array.from({ length: 12 }, (_, i) => gate('member-a', slow(`a${i}`)));
    await new Promise((r) => setTimeout(r, 5));
    const small = gate('member-b', async () => { order.push('b'); });
    await small;
    assert.ok(order.indexOf('b') <= 1, `b ran after ${order.indexOf('b')} of a's scans: ${order.join(',')}`);
    await Promise.all(flood);
    const shared = createFairScheduler({ max: 1 });
    const occupied = shared('other-run', () => new Promise<void>((resolve) => setTimeout(resolve, 250)));
    const queued = createToolOutputRedactor({ known: liveKnown(), deadlineMs: 100, scheduler: shared });
    const waited = await queued.redactTexts(['y'.repeat(10)], { tool: 'bash', args: {}, run: 'r1' });
    await occupied;
    assert.equal(waited.withheld, null, 'a 250 ms queue wait does not consume a 100 ms scan deadline');
  });

  it('every result carries the known-set generation (plugin cache invalidation)', async () => {
    const out = await redactor().instance.redactTexts(['x'], { tool: 'bash', args: {} });
    assert.equal(Number.isInteger(out.generation), true);
  });
});

// ---- the shared parity broker (OpenCode member path and dsh) ---------------------------
const HELLO = { type: 'hello', nonce: 'n', pluginDigest: 'd', protocol: 'p' };
let seq = 0;
function broker(over: Row = {}) {
  const logs: Row[] = [];
  const kills: number[] = [];
  const engine = over.engine ?? { decideTool: async () => ({ decision: 'allow', claude: { tool_name: 'Bash', tool_input: {} } }),
    hooks: { postToolUse: over.postToolUse ?? (async () => ({ block: false, additionalContext: [] })) } };
  const { instance: red } = redactor();
  const instance = createParityBroker({ engine, kill: () => kills.push(1), onIncident: () => {}, log: (entry: Row) => logs.push(entry),
    helloPolicy: { nonce: 'n', pluginDigest: 'd', protocol: 'p' }, redactOutput: over.redactOutput ?? red.redactTexts, requireHash: true });
  return { instance, logs, kills };
}
async function allowed(b: Row, args: Row = { command: 'cat .env' }, tool = 'bash') {
  await b.receive(HELLO);
  const callID = `c${(seq += 1)}`;
  const reply = await b.receive({ type: 'pre', id: `p${seq}`, sessionID: 's', callID, tool, args, hash: argumentHash(args) });
  assert.equal(reply.decision, 'allow');
  return { callID, hash: argumentHash(args), tool };
}
const postFrame = (call: Row, extra: Row) => ({ type: 'post', id: `q${(seq += 1)}`, sessionID: 's', callID: call.callID,
  tool: call.tool, hash: call.hash, bodyRan: true, ...extra });

describe('T-1801 M3 parity broker: the reply carries the redacted final output (ADR-236 §4, §5, R5)', () => {
  it('built-in: output, block reason and additionalContext are composed, redacted and returned as replacedOutput', async () => {
    const { instance } = broker({ postToolUse: async () => ({ block: true, reason: `reason ${KNOWN}`, additionalContext: [`ctx KEY=${KNOWN_PASS}`] }) });
    const call = await allowed(instance);
    const reply = await instance.receive(postFrame(call, { output: `JWT_SECRET=${KNOWN}` }));
    assert.equal(typeof reply.replacedOutput, 'string');
    assert.deepEqual(leaks(JSON.stringify(reply), [KNOWN, KNOWN_PASS]), []);
    assert.equal(reply.replacedOutput.split('\n').length, 3, reply.replacedOutput);
    assert.equal(reply.block, true);
  });

  it('B-1852: an MCP result (content[], no output) is redacted per text item; notes are extra items', async () => {
    const { instance } = broker({ postToolUse: async () => ({ block: false, additionalContext: ['note'] }) });
    const call = await allowed(instance, { q: 1 }, 'github_search');
    const reply = await instance.receive(postFrame(call, { content: [`token ${KNOWN}`, 'second'] }));
    assert.equal(reply.replacedContent.length, 3);
    assert.deepEqual(leaks(JSON.stringify(reply), [KNOWN]), []);
    assert.deepEqual(reply.replacedContent.slice(1), ['second', 'note']);
  });

  it('red spot parity-broker:210 — a result with no recorded decision gets WITHHELD, never the output', async () => {
    const { instance } = broker();
    await instance.receive(HELLO);
    const reply = await instance.receive({ type: 'post', id: 'x1', sessionID: 's', callID: 'never', tool: 'bash', hash: 'h',
      isError: false, bodyRan: true, output: `JWT_SECRET=${KNOWN}` });
    assert.equal(reply.replacedOutput, withheldText(WITHHELD_CODES.noDecision));
  });

  it('a refusal (failed before its body ran) keeps its own reason, redacted; no hook runs', async () => {
    const { instance, kills } = broker({ postToolUse: async () => { throw new Error('must not run'); } });
    await instance.receive(HELLO);
    const reply = await instance.receive({ type: 'post', id: 'x2', sessionID: 's', callID: 'denied', tool: 'bash', hash: 'h',
      isError: true, bodyRan: false, output: `Error: Nassaj: not allowed (${KNOWN})` });
    assert.equal(kills.length, 0);
    assert.match(reply.replacedOutput, /^Error: Nassaj: not allowed \(«redacted:/);
  });

  it('red spot engine — a throwing or withholding redactor gives WITHHELD with the exit code', async () => {
    const throwing = broker({ redactOutput: () => { throw new Error('boom'); } });
    const call = await allowed(throwing.instance);
    const reply = await throwing.instance.receive(postFrame(call, { output: `JWT_SECRET=${KNOWN}`, exit: 2 }));
    assert.equal(reply.replacedOutput, withheldText(WITHHELD_CODES.engine, 2));
    const oversize = broker({ redactOutput: () => ({ texts: null, withheld: WITHHELD_CODES.oversize }) });
    const big = await allowed(oversize.instance);
    const mcp = await oversize.instance.receive(postFrame(big, { content: ['a', 'b'] }));
    assert.deepEqual(mcp.replacedContent, [withheldText(WITHHELD_CODES.oversize)]);
  });

  it('a failing third-party PostToolUse hook stays non-blocking; the output is still redacted', async () => {
    const { instance } = broker({ postToolUse: async () => { throw new Error('hook crashed'); } });
    const call = await allowed(instance);
    const reply = await instance.receive(postFrame(call, { output: `JWT_SECRET=${KNOWN}` }));
    assert.equal(reply.block, false);
    assert.match(reply.replacedOutput, /JWT_SECRET=«redacted:/);
  });

  it('scrub (messages.transform): each history item is redacted on its own; a failed item is withheld alone', async () => {
    const { instance } = broker();
    await instance.receive(HELLO);
    const reply = await instance.receive({ type: 'scrub', id: 's1', items: [
      { tool: 'bash', args: { command: 'false' }, text: `failed: ${KNOWN}` }, { tool: 'read', args: {}, text: 'plain' }] });
    assert.deepEqual(leaks(JSON.stringify(reply), [KNOWN]), []);
    assert.equal(reply.texts[1], 'plain');
    const before = broker();
    const early = await before.instance.receive({ type: 'scrub', id: 's2', items: [{ tool: 'bash', args: {}, text: KNOWN }] });
    assert.equal(early.texts[0], withheldText('parity_call_before_hello'));
  });
});

describe('T-1801 M3 qa round 1: broker frame caps and internal faults (C2, 13)', () => {
  it('a scrub frame is capped in total: items past 4 MiB in sum are withheld unscanned', async () => {
    let scanned = 0;
    const { instance } = broker({ redactOutput: async (texts: string[]) => { scanned += 1; return { texts, withheld: null }; } });
    await instance.receive(HELLO);
    const big = 'z'.repeat(3 * 1024 * 1024);
    const reply = await instance.receive({ type: 'scrub', id: 'cap', items: [{ text: big }, { text: big }, { text: 'small' }] });
    assert.equal(reply.texts[0], big);
    assert.equal(reply.texts[1], withheldText(WITHHELD_CODES.oversize));
    assert.equal(reply.texts[2], withheldText(WITHHELD_CODES.oversize));
    assert.equal(scanned, 1);
  });

  it('an inbound frame above the cap kills the harness; normal frames still work', async () => {
    const kills: number[] = [];
    const incidents: Row[] = [];
    const instance = createParityBroker({ engine: { decideTool: async () => ({ decision: 'allow' }) }, kill: () => kills.push(1),
      onIncident: (i: Row) => incidents.push(i), helloPolicy: { nonce: 'n', pluginDigest: 'd', protocol: 'p' } });
    const stream = new PassThrough();
    instance.attach(stream as never, { maxFrameChars: 1000 } as never);
    stream.write(`${JSON.stringify(HELLO)}\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(kills.length, 0);
    stream.write('x'.repeat(1500));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(kills.length, 1);
    assert.equal(incidents.at(-1)?.code, 'parity_frame_oversize');
  });

  it('a rejected PostToolUse run (a Nassaj fault, not a hook error) is an incident and stays non-blocking', async () => {
    const incidents: Row[] = [];
    const engine = { decideTool: async () => ({ decision: 'allow', claude: { tool_name: 'Bash', tool_input: {} } }),
      hooks: { postToolUse: async () => { throw new Error('runner bug'); } } };
    const instance = createParityBroker({ engine, kill: () => {}, onIncident: (i: Row) => incidents.push(i),
      helloPolicy: { nonce: 'n', pluginDigest: 'd', protocol: 'p' }, redactOutput: redactor().instance.redactTexts });
    const call = await allowed(instance);
    const reply = await instance.receive(postFrame(call, { output: `T=${KNOWN}` }));
    assert.equal(reply.block, false);
    assert.equal(incidents.some((i) => i.code === 'parity_post_hook_fault'), true);
  });
});

describe('T-1801 M3 R5: the Claude hook runner on the OpenCode/dsh path', () => {
  it('skips the tagged secret-redact hook and ignores a third-party updatedToolOutput with a notice', async () => {
    const cwd = fs.mkdtempSync(path.join(root, 'hooks-'));
    const witness = path.join(cwd, 'tagged-ran');
    const hooks = { PostToolUse: [{ matcher: '*', hooks: [
      { type: 'command', command: `touch ${witness} # nassaj-service-gate:secret-redact` },
      { type: 'command', command: `echo '{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":"INJECTED"}}'` },
    ] }] };
    const collected = collectClaudeHooks([{ file: 'x', label: 'managed policy settings', status: 'ok', settings: { hooks } }], { HOME: cwd });
    const runner = createClaudeHookRunner({ hooks: collected, env: { HOME: cwd, PATH: '/usr/bin:/bin' }, cwd, sessionId: 's',
      transcriptPath: path.join(cwd, 't.jsonl'), permissionMode: 'default' });
    const result = await runner.postToolUse({ tool_name: 'Bash', tool_input: {}, tool_use_id: 't', tool_response: { output: 'x' } });
    assert.equal(fs.existsSync(witness), false, 'the tagged hook must not run on this path');
    assert.equal(result.block, false);
    assert.equal(result.ignoredUpdatedToolOutput, true);
    assert.ok(result.notices.some((n: string) => /updatedToolOutput/.test(n)));
  });
});

// ---- dsh: the policy plugin under dsh-tools-host -----------------------------------------
type HostRow = { callId?: string; post?: { kind: string; text: string; contexts: string[] } | null };
async function runDsh(steps: Row[], over: { server?: 'broker' | 'closeOnPost'; script?: Row } = {}): Promise<HostRow[]> {
  const dir = fs.mkdtempSync(path.join(root, 'dsh-'));
  const scriptFile = path.join(dir, 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify({ steps, ...(over.script ?? {}) }));
  const child = spawn(process.execPath, [HOST, DSH_PLUGIN, scriptFile, dir], { stdio: ['ignore', 'pipe', 'inherit', 'pipe'] });
  const channel = child.stdio[3] as net.Socket;
  if (over.server === 'closeOnPost') closeOnPostServer(channel);
  else dshBroker(child, channel);
  let stdout = '';
  child.stdout!.on('data', (chunk) => { stdout += chunk; });
  await new Promise((resolve) => child.once('exit', resolve));
  return stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
function dshBroker(child: ReturnType<typeof spawn>, channel: net.Socket) {
  const engine = { decideTool: async () => ({ decision: 'allow', claude: { tool_name: 'Bash', tool_input: {} } }),
    hooks: { postToolUse: async () => ({ block: false, additionalContext: [] }) } };
  const instance = createDshBroker({ engine, kill: () => child.kill('SIGKILL'), onIncident: () => {}, askMember: async () => 'reject',
    redactOutput: redactor().instance.redactTexts } as never);
  instance.attach(channel);
}
/** Answers the hello and every pre with allow; destroys the channel at the first post. */
function closeOnPostServer(channel: net.Socket) {
  let buffer = '';
  channel.on('error', () => {});
  channel.on('data', (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const frame = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (frame.type === 'post') { channel.destroy(); return; }
      const reply = frame.type === 'hello' ? { ok: true, allowedTools: ['bash'], hiddenTools: [] } : { decision: 'allow' };
      if (frame.id !== undefined) channel.write(`${JSON.stringify({ id: frame.id, ...reply })}\n`);
    }
  });
}
const dshBash = (callId: string, bodyText: string, extra: Row = {}) => ({ callId, name: 'bash',
  args: { command: 'cat .env', description: 'd' }, bodyText, ...extra });

describe('T-1801 M3 dsh policy plugin: tools/post-execute returns the server-redacted content', () => {
  it('a known value in the body output never reaches the post-execute content', async () => {
    const rows = await runDsh([dshBash('c1', `JWT_SECRET=${KNOWN}\n`)]);
    const row = rows.find((r) => r.callId === 'c1')!;
    assert.equal(row.post?.kind, 'accept');
    assert.deepEqual(leaks(row.post!.text, [KNOWN]), []);
    assert.match(row.post!.text, /JWT_SECRET=«redacted:/);
  });

  it('qa 3: the model gets the content AFTER spill-policy, redacted (the bounded view, not the 4 MiB result)', async () => {
    const pad = 'x'.repeat(99) + '\n';
    const body = `TOKEN=${KNOWN}\n${pad.repeat(1000)}TOKEN=${KNOWN}\n`;
    const rows = await runDsh([dshBash('c2', body)], { script: { laterSpill: { maxChars: 50_000 } } });
    const text = rows.find((r) => r.callId === 'c2')!.post!.text;
    assert.deepEqual(leaks(text, [KNOWN]), []);
    assert.match(text, /^TOKEN=«redacted:/);
    assert.ok(text.length < 60_000 && text.endsWith('[spilled]'), `bounded view kept (${text.length})`);
  });

  it('qa 4: another listener\'s block feedback and additionalContexts are redacted too', async () => {
    const blocked = await runDsh([dshBash('c5', 'ok')], { script: { laterBlock: `blocked: ${KNOWN}` } });
    const block = blocked.find((r) => r.callId === 'c5')!.post!;
    assert.equal(block.kind, 'block');
    assert.deepEqual(leaks(block.text, [KNOWN]), [], block.text);
    const context = await runDsh([dshBash('c6', 'ok')], { script: { laterContext: `reminder ${KNOWN}` } });
    const post = context.find((r) => r.callId === 'c6')!.post!;
    assert.equal(post.contexts.length, 1);
    assert.deepEqual(leaks(post.contexts[0], [KNOWN]), [], post.contexts[0]);
  });

  it('red spot dsh oversize — above 4 MiB the content is WITHHELD', async () => {
    const rows = await runDsh([dshBash('c3', '', { bodyRepeat: { unit: `${KNOWN} `, times: 100_000 } })]);
    assert.equal(rows.find((r) => r.callId === 'c3')!.post!.text, withheldText(WITHHELD_CODES.oversize));
  });

  it('red spot dsh lost channel — no server reply gives WITHHELD, not the raw output', async () => {
    const rows = await runDsh([dshBash('c4', `JWT_SECRET=${KNOWN}`)], { server: 'closeOnPost' });
    const text = rows.find((r) => r.callId === 'c4')!.post!.text;
    assert.equal(text, withheldText(WITHHELD_CODES.channel));
  });
});

describe('T-1801 M3 owner decision: OpenCode session names come from the REDACTED first prompt', () => {
  /** An opencode.db holding one user message with `text` and the given row title. */
  function nameFor(text: string, redact: (t: string | undefined) => string | undefined, rowTitle = 'New session - 2026-12-04T10:00:00.000Z') {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('m1', 'ses_t', 1, JSON.stringify({ role: 'user' }));
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('p1', 'm1', 'ses_t', 1, JSON.stringify({ type: 'text', text }));
      return (new OpenCodeSessionSynchronizer() as any).resolveSessionName({ db, relations: OPENCODE_GEN1_STORE_RELATIONS }, 'ses_t', rowTitle, undefined, redact) as string | undefined;
    } finally {
      db.close();
    }
  }

  it('the title agent is off, so the placeholder row title gives way to the first prompt, redacted', () => {
    const redact = createTitleRedactor(liveKnown());
    const name = nameFor(`deploy with token ${KNOWN} please`, redact);
    assert.ok(name && name.startsWith('deploy with token'), String(name));
    assert.deepEqual(leaks(name!, [KNOWN]), []);
    assert.match(name!, /«redacted:/);
  });

  it('env-shaped and prefixed secrets in a prompt are redacted; a plain prompt is unchanged', () => {
    const redact = createTitleRedactor(liveKnown());
    const gh = fakeGithubToken();
    assert.deepEqual(leaks(nameFor(`API_TOKEN=${UNKNOWN_ENV} fails on deploy`, redact)!, [UNKNOWN_ENV]), []);
    assert.deepEqual(leaks(nameFor(`check ${gh}`, redact)!, [gh]), []);
    assert.equal(nameFor('fix the login page', redact), 'fix the login page');
  });

  it('state table: switch off → unchanged; provisioned without a set or a status error → no name', () => {
    const base = liveKnown();
    assert.equal(createTitleRedactor(knownService([KNOWN], { enabled: false }))(`t ${KNOWN}`), `t ${KNOWN}`);
    assert.equal(createTitleRedactor({ ...base, status: () => ({ ...base.status(), updatedAt: null }) })('x'), undefined);
    assert.equal(createTitleRedactor({ ...base, status: () => { throw new Error('x'); } })('x'), undefined);
  });
});
