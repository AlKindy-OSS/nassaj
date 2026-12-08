/**
 * T-1801 M4 (ADR-236 §2, §4, §5): the Claude Code PostToolUse redaction hook, in process.
 * Shapes are the ones measured on Claude Code 2.1.325 and 2.1.337 (S0, the M4 live run, T-2158). Every fake
 * secret is built at runtime; nothing secret-shaped is a literal.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker,
} from '../model-secret-redact/lib/services/model-redaction/host-fingerprint-set.js';
import { createHookDeps, runHook } from '../model-secret-redact/hook.js';
import { ALLOW_TOKEN, processPostToolUse } from '../model-secret-redact/redact-engine.js';
import { withheldText as serverWithheldText } from '../../../services/permission-parity/tool-output-redaction.js';
import { withheldText } from '../model-secret-redact/claude-shapes.js';
import { EVENTS_FILE, logHookEvents } from '../model-secret-redact/hook-events.js';
import { markerText } from '../../../services/model-redaction/marker-text.js';

type Row = Record<string, any>;
const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'm4-hook-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let seq = 0;

const ghToken = () => `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`;
const knownValue = () => crypto.randomBytes(24).toString('base64url');

/** A redaction dir; `values` provisioned unless `provisioned: false`. */
function redactionDir(values: string[], opts: Row = {}) {
  seq += 1;
  const dir = path.join(root, `r${seq}`, '.config', 'nassaj', 'redaction');
  if (opts.provisioned === false) return dir;
  const key = ensureHostKey(dir);
  const now = opts.now ?? Date.now();
  writeHostSet(dir, buildHostSetDocument({ key, values, enabled: opts.enabled ?? true, now, hookLibDigest: opts.libDigest,
    claudeVerifiedVersions: opts.claudeVersions }));
  writeProvisionedMarker(dir, now);
  return dir;
}

/** Runs the hook on one payload; returns the parsed replacement (or null) and the events. */
function hook(dir: string, payload: Row, extra: Row = {}) {
  const deps = { ...createHookDeps({ redactionDir: dir }), ...extra };
  const stdout = runHook(JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's1', ...payload }), deps);
  assert.ok(stdout.startsWith(ALLOW_TOKEN), 'every completed run starts with the allow token');
  const rest = stdout.slice(ALLOW_TOKEN.length).trim();
  return { out: rest ? JSON.parse(rest).hookSpecificOutput.updatedToolOutput : null, events: deps.events ?? [], raw: rest };
}

const bashResponse = (stdout: string) => ({ stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false });
const readResponse = (content: string, filePath = '/w/x.txt') => ({ type: 'text', file: { filePath, content, numLines: 2, startLine: 1, totalLines: 2 } });

/** Keys and value types, recursively (the shape Claude validates). */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeOf(v)]));
  return typeof value;
}

describe('T-1801 M4 Claude PostToolUse hook: per-tool shapes', () => {
  it('Bash: env file output is redacted in place; keys and types unchanged', () => {
    const token = ghToken();
    const response = bashResponse(`APP_NAME=demo\nGITHUB_TOKEN=${token}\n`);
    const { out } = hook(redactionDir([]), { tool_name: 'Bash', tool_input: { command: 'cat fixture.env' }, tool_response: response });
    assert.deepEqual(shapeOf(out), shapeOf(response));
    assert.equal(out.stdout, `APP_NAME=demo\nGITHUB_TOKEN=${markerText('github-token', 1)}\n`);
    assert.ok(!JSON.stringify(out).includes(token));
  });

  it('Bash: a known value in plain output is caught by the host set; one index per distinct value', () => {
    const [a, b] = [knownValue(), knownValue()];
    const dir = redactionDir([a, b]);
    const { out } = hook(dir, { tool_name: 'Bash', tool_input: { command: 'echo' }, tool_response: bashResponse(`x ${a} y ${b} z ${a}`) });
    assert.equal(out.stdout, `x ${markerText('known-value', 1)} y ${markerText('known-value', 2)} z ${markerText('known-value', 1)}`);
  });

  it('Read: file.content is redacted; the index runs across the strings of one output', () => {
    const token = ghToken();
    const response = readResponse(`GITHUB_TOKEN=${token}\n`, '/w/fixture.env');
    const { out } = hook(redactionDir([]), { tool_name: 'Read', tool_input: { file_path: '/w/fixture.env' }, tool_response: response });
    assert.deepEqual(shapeOf(out), shapeOf(response));
    assert.equal(out.file.content, `GITHUB_TOKEN=${markerText('github-token', 1)}\n`);
    assert.equal(out.file.filePath, '/w/fixture.env');
  });

  it('MCP: an array of text blocks and a plain string are both rewritten', () => {
    const token = ghToken();
    const dir = redactionDir([]);
    const arr = hook(dir, { tool_name: 'mcp__fake__leak', tool_input: {}, tool_response: [{ type: 'text', text: `mcp says ${token}` }] }).out;
    assert.deepEqual(arr, [{ type: 'text', text: `mcp says ${markerText('github-token', 1)}` }]);
    const str = hook(dir, { tool_name: 'mcp__fake__leak', tool_input: {}, tool_response: `mcp says ${token}` }).out;
    assert.equal(str, `mcp says ${markerText('github-token', 1)}`);
  });

  it('Agent and Task: the text blocks of the hand-back are rewritten, metadata kept', () => {
    const token = ghToken();
    for (const tool of ['Agent', 'Task']) {
      const response = { status: 'completed', prompt: 'p', agentId: 'a1', content: [{ type: 'text', text: `sub ${token}` }], totalTokens: 2 };
      const { out } = hook(redactionDir([]), { tool_name: tool, tool_input: {}, tool_response: response });
      assert.deepEqual(shapeOf(out), shapeOf(response));
      assert.equal(out.content[0].text, `sub ${markerText('github-token', 1)}`);
      assert.equal(out.agentId, 'a1');
    }
  });

  it('ReadMcpResourceTool (2.1.325 shape {contents: [{uri, mimeType, text}]}): every text is rewritten', () => {
    const token = ghToken();
    const response = { contents: [{ uri: 'fake://leak', mimeType: 'text/plain', text: `mcp says ${token}` }] };
    const dir = redactionDir([]);
    const { out } = hook(dir, { tool_name: 'ReadMcpResourceTool', tool_input: { server: 'fake', uri: 'fake://leak' }, tool_response: response });
    assert.deepEqual(out, { contents: [{ uri: 'fake://leak', mimeType: 'text/plain', text: `mcp says ${markerText('github-token', 1)}` }] });
    fs.writeFileSync(path.join(dir, 'host.fp'), 'garbage');
    const held = hook(dir, { tool_name: 'ReadMcpResourceTool', tool_input: {}, tool_response: response }).out;
    assert.deepEqual(held, { contents: [{ uri: 'fake://leak', mimeType: 'text/plain', text: withheldText('set_corrupt') }] });
  });

  it('a clean output is left alone (no rewrite): the false-positive file passes unchanged', () => {
    const source = fs.readFileSync(new URL(import.meta.url), 'utf8');
    const { out, raw } = hook(redactionDir([]), { tool_name: 'Read', tool_input: { file_path: '/w/a.ts' }, tool_response: readResponse(source) });
    assert.equal(out, null);
    assert.equal(raw, '');
  });

  it('an unhandled tool (Edit) and an unhandled shape (Read image, Bash isImage) pass with a logged event', () => {
    const dir = redactionDir([]);
    const edit = hook(dir, { tool_name: 'Edit', tool_input: {}, tool_response: { filePath: '/x', oldString: ghToken() } });
    assert.equal(edit.out, null);
    assert.ok(edit.events.some((e: Row) => e.event === 'redaction_tool_unhandled' && e.tool === 'Edit'));
    const image = hook(dir, { tool_name: 'Read', tool_input: {}, tool_response: { type: 'image', file: { base64: 'AAAA' } } });
    assert.equal(image.out, null);
    assert.ok(image.events.some((e: Row) => e.event === 'redaction_shape_unhandled'));
    const png = hook(dir, { tool_name: 'Bash', tool_input: {}, tool_response: { ...bashResponse('iVBOR'), isImage: true } });
    assert.equal(png.out, null);
  });

  // T-2158: shapes recorded live on 2.1.337 (identical on 2.1.325); a notebook put raw values on the wire.
  const notebookResponse = (source: string, text: string) => ({ type: 'notebook', file: { filePath: '/w/nb.ipynb', cells: [
    { cellType: 'code', source, execution_count: 1, cell_id: 'cell-0', language: 'python', outputs: [{ output_type: 'stream', text }] },
    { cellType: 'markdown', source: 'notes', cell_id: 'cell-1' }] } });

  it('Read notebook: every cell source and output text is redacted; keys and types unchanged', () => {
    const [token, known] = [ghToken(), knownValue()];
    const response = notebookResponse(`k = '${known}'\n`, `APP_NAME=demo\nGITHUB_TOKEN=${token}\n`);
    const { out, events } = hook(redactionDir([known]), { tool_name: 'Read', tool_input: { file_path: '/w/nb.ipynb' }, tool_response: response });
    assert.deepEqual(shapeOf(out), shapeOf(response));
    assert.equal(out.file.cells[0].source, `k = '${markerText('known-value', 1)}'\n`);
    assert.equal(out.file.cells[0].outputs[0].text, `APP_NAME=demo\nGITHUB_TOKEN=${markerText('github-token', 2)}\n`);
    assert.equal(out.file.cells[1].source, 'notes');
    assert.equal(out.file.cells[0].cell_id, 'cell-0');
    assert.ok(!JSON.stringify(out).includes(token) && !JSON.stringify(out).includes(known));
    assert.ok(!events.some((e: Row) => /unhandled|unknown/.test(e.event)));
  });

  it('Read notebook: a withheld result keeps the notebook shape and carries no cell content', () => {
    const dir = redactionDir([]);
    fs.writeFileSync(path.join(dir, 'host.fp'), 'garbage');
    const response = notebookResponse(`t = '${ghToken()}'`, 'out');
    const { out } = hook(dir, { tool_name: 'Read', tool_input: {}, tool_response: response });
    assert.equal(out.type, 'notebook');
    assert.equal(out.file.filePath, '/w/nb.ipynb');
    assert.deepEqual(out.file.cells, [
      { ...response.file.cells[0], source: withheldText('set_corrupt'), outputs: [] },
      { ...response.file.cells[1], source: '' }]);
  });

  it('Agent launched in the background (async_launched, no content): passes untouched with no shape event', () => {
    const response = { isAsync: true, status: 'async_launched', agentId: 'a1', description: 'sub', resolvedModel: 'm', prompt: 'p',
      outputFile: '/var/tmp/claude-1000/x/tasks/a1.output', canReadOutputFile: true, canContinueAgent: true };
    const { out, events, raw } = hook(redactionDir([]), { tool_name: 'Agent', tool_input: {}, tool_response: response });
    assert.equal(out, null);
    assert.equal(raw, '');
    assert.ok(!events.some((e: Row) => /unhandled|unknown/.test(e.event)), JSON.stringify(events));
  });

  // T-2158 qa round 1: an output key the adapter does not scan must not read as OK (it would pass unscanned).
  const notebookWithOutput = (output: Row) => ({ type: 'notebook', file: { filePath: '/w/nb.ipynb',
    cells: [{ cellType: 'code', source: 'x', execution_count: 1, cell_id: 'cell-0', language: 'python', outputs: [output] }] } });
  const unscannedOutputs: Array<[string, (s: string) => Row]> = [
    ['data {text/plain}', (s) => ({ output_type: 'execute_result', data: { 'text/plain': s } })],
    ['traceback array', (s) => ({ output_type: 'error', traceback: [s] })],
    ['text array', (s) => ({ output_type: 'stream', text: [s] })],
    ['extra string key', (s) => ({ output_type: 'stream', text: 'ok', ename: s })],
    ['image with an extra key', (s) => ({ output_type: 'display_data', image: { image_data: 'AAAA', media_type: 'image/png', alt: s } })],
  ];
  for (const [name, make] of unscannedOutputs) {
    it(`Read notebook: an output with ${name} is an unknown shape (gap event), never OK`, () => {
      const response = notebookWithOutput(make(ghToken()));
      const { out, events } = hook(redactionDir([]), { tool_name: 'Read', tool_input: {}, tool_response: response });
      assert.equal(out, null);
      assert.ok(events.some((e: Row) => e.event === 'redaction_shape_unknown' && e.tool === 'Read'), JSON.stringify(events));
    });
  }

  it('Read notebook: a cell with a key outside the recorded set is an unknown shape', () => {
    const response = notebookWithOutput({ output_type: 'stream', text: 'ok' });
    (response.file.cells[0] as Row).attachments = { note: ghToken() };
    const { events } = hook(redactionDir([]), { tool_name: 'Read', tool_input: {}, tool_response: response });
    assert.ok(events.some((e: Row) => e.event === 'redaction_shape_unknown'));
  });

  it('Read notebook: an image output (recorded keys) is OK; its text is redacted and image data kept', () => {
    const token = ghToken();
    const response = notebookWithOutput({ output_type: 'display_data', text: `t ${token}`, image: { image_data: 'AAAA', media_type: 'image/png' } });
    const { out } = hook(redactionDir([]), { tool_name: 'Read', tool_input: {}, tool_response: response });
    assert.equal(out.file.cells[0].outputs[0].text, `t ${markerText('github-token', 1)}`);
    assert.deepEqual(out.file.cells[0].outputs[0].image, { image_data: 'AAAA', media_type: 'image/png' });
  });

  it('Agent async_launched with a key outside the 9 recorded ones is an unknown shape', () => {
    const response = { isAsync: true, status: 'async_launched', agentId: 'a1', description: 'sub', resolvedModel: 'm', prompt: 'p',
      outputFile: '/o', canReadOutputFile: true, canContinueAgent: true, result: `sub ${ghToken()}` };
    const { out, events } = hook(redactionDir([]), { tool_name: 'Agent', tool_input: {}, tool_response: response });
    assert.equal(out, null);
    assert.ok(events.some((e: Row) => e.event === 'redaction_shape_unknown'));
  });

  it('gap events carry the response type (an enum word, for triage) and never a value', () => {
    const dir = redactionDir([]);
    const pdf = hook(dir, { tool_name: 'Read', tool_input: {}, tool_response: { type: 'pdf', file: { base64: 'JVBE' } } }).events;
    assert.ok(pdf.some((e: Row) => e.event === 'redaction_shape_unhandled' && e.type === 'pdf'), JSON.stringify(pdf));
    const token = ghToken();
    const odd = hook(dir, { tool_name: 'Read', tool_input: {}, tool_response: { type: `x ${token}`, file: {} } }).events;
    assert.ok(odd.some((e: Row) => e.event === 'redaction_shape_unhandled' && e.type === undefined));
    assert.ok(!JSON.stringify(odd).includes(token));
  });

  it('an unknown shape for a handled tool passes with a shape event (Claude would drop a guessed shape)', () => {
    const { out, events } = hook(redactionDir([]), { tool_name: 'Bash', tool_input: {}, tool_response: { output: ghToken() } });
    assert.equal(out, null);
    assert.ok(events.some((e: Row) => e.event === 'redaction_shape_unknown'));
  });

  it('hit events carry tool, rule and count, never the value', () => {
    const token = ghToken();
    const { events } = hook(redactionDir([]), { tool_name: 'Bash', tool_input: { command: 'cat .env' }, tool_response: bashResponse(`T=${token}`) });
    const hit = events.find((e: Row) => e.event === 'model_secret_redacted');
    assert.deepEqual({ tool: hit.tool, rules: hit.rules, count: hit.count }, { tool: 'Bash', rules: { 'github-token': 1 }, count: 1 });
    assert.ok(!JSON.stringify(events).includes(token));
  });
});

describe('T-1801 M4 Claude hook: §2 state table and fail-closed rules', () => {
  const token = ghToken();
  const bashCall = { tool_name: 'Bash', tool_input: { command: 'cat .env' }, tool_response: bashResponse(`GITHUB_TOKEN=${token}\n`) };
  const withheld = (code: string, exit?: number) => withheldText(code, exit);

  it('the withheld text equals the in-server text (one wording, ADR-236 §2)', () => {
    for (const [code, exit] of [['deadline', 0], ['set_corrupt', undefined]] as const) {
      assert.equal(withheldText(code, exit), serverWithheldText(code, exit));
    }
  });

  it('not provisioned (no marker, no set): inert, raw passes, warning logged', () => {
    const { out, events } = hook(redactionDir([], { provisioned: false }), bashCall);
    assert.equal(out, null);
    assert.ok(events.some((e: Row) => e.event === 'redaction_unprovisioned'));
  });

  it('stale set: continues with the last set and logs redaction_stale', () => {
    const value = knownValue();
    const dir = redactionDir([value], { now: Date.now() - 11 * 60 * 1000 });
    const { out, events } = hook(dir, { ...bashCall, tool_response: bashResponse(`v=${value}`) });
    assert.equal(out.stdout, `v=${markerText('known-value', 1)}`);
    assert.ok(events.some((e: Row) => e.event === 'redaction_stale'));
  });

  it('switch off (valid switch MAC): no-op', () => {
    assert.equal(hook(redactionDir([], { enabled: false }), bashCall).out, null);
  });

  it('bad body MAC, corrupt set, missing key: WITHHELD in the exact Bash shape with exit=0', () => {
    const cases: Array<[string, (dir: string) => void]> = [
      ['set_mac_bad', (dir) => {
        const file = path.join(dir, 'host.fp');
        const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...doc, mac: '00'.repeat(32) }));
      }],
      ['set_corrupt', (dir) => fs.writeFileSync(path.join(dir, 'host.fp'), '{not json')],
      ['key_missing', (dir) => fs.rmSync(path.join(dir, 'host.key'))],
    ];
    for (const [code, damage] of cases) {
      const dir = redactionDir([]);
      damage(dir);
      const { out } = hook(dir, bashCall);
      assert.deepEqual(out, { ...bashCall.tool_response, stdout: withheld(code, 0), stderr: '' }, code);
    }
  });

  it('a set without the marker is still provisioned (D8): corrupt → WITHHELD', () => {
    const dir = redactionDir([]);
    fs.rmSync(path.join(dir, 'provisioned'));
    fs.writeFileSync(path.join(dir, 'host.fp'), 'garbage');
    assert.equal(hook(dir, bashCall).out.stdout, withheld('set_corrupt', 0));
  });

  it('WITHHELD keeps the per-tool shape: Read, MCP array and string, Agent', () => {
    const dir = redactionDir([]);
    fs.writeFileSync(path.join(dir, 'host.fp'), 'garbage');
    const text = withheld('set_corrupt');
    const read = hook(dir, { tool_name: 'Read', tool_input: {}, tool_response: readResponse('a') }).out;
    assert.equal(read.file.content, text);
    assert.equal(read.type, 'text');
    assert.deepEqual(hook(dir, { tool_name: 'mcp__a__b', tool_input: {}, tool_response: [{ type: 'text', text: 'a' }] }).out, [{ type: 'text', text }]);
    assert.equal(hook(dir, { tool_name: 'mcp__a__b', tool_input: {}, tool_response: 'a' }).out, text);
    const agent = hook(dir, { tool_name: 'Agent', tool_input: {}, tool_response: { status: 'completed', content: [{ type: 'text', text: 'a' }] } }).out;
    assert.deepEqual(agent, { status: 'completed', content: [{ type: 'text', text }] });
  });

  it('detector error: WITHHELD (detector_error), never partial output', () => {
    const deps = createHookDeps({ redactionDir: redactionDir([]) });
    const broken = { ...deps, detector: { ...deps.detector, redactForModel: () => { throw new Error('boom'); } } };
    const result = processPostToolUse({ hook_event_name: 'PostToolUse', ...bashCall }, broken);
    assert.equal(result.output.hookSpecificOutput.updatedToolOutput.stdout, withheld('detector_error', 0));
  });

  it('internal deadline reached: WITHHELD (deadline)', () => {
    const deps = createHookDeps({ redactionDir: redactionDir([]) });
    let t = 0;
    const slow = { ...deps, clock: () => (t += 2000), deadlineMs: 3000 };
    const result = processPostToolUse({ hook_event_name: 'PostToolUse', ...bashCall }, slow);
    assert.equal(result.output.hookSpecificOutput.updatedToolOutput.stdout, withheld('deadline', 0));
  });

  it('library drift (§3c): a pinned digest that differs → continue with redaction_lib_drift', () => {
    const { out, events } = hook(redactionDir([], { libDigest: 'ab'.repeat(32) }), bashCall);
    assert.match(out.stdout, new RegExp(`${markerText('github-token', 1)}`));
    assert.ok(events.some((e: Row) => e.event === 'redaction_lib_drift'));
    const same = hook(redactionDir([], { libDigest: createHookDeps({}).libDigest }), bashCall);
    assert.ok(!same.events.some((e: Row) => e.event === 'redaction_lib_drift'));
  });

  it('Claude version not verified for these shapes: continue and log redaction_claude_unverified', () => {
    seq += 1;
    const transcript = path.join(root, `t${seq}.jsonl`);
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', version: '9.9.9' })}\n`);
    const call = { ...bashCall, transcript_path: transcript };
    const off = hook(redactionDir([], { claudeVersions: ['2.1.325'] }), call);
    assert.match(off.out.stdout, new RegExp(`${markerText('github-token', 1)}`));
    assert.ok(off.events.some((e: Row) => e.event === 'redaction_claude_unverified' && e.version === '9.9.9'));
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', version: '2.1.325' })}\n`);
    const on = hook(redactionDir([], { claudeVersions: ['2.1.325'] }), call);
    assert.ok(!on.events.some((e: Row) => e.event === 'redaction_claude_unverified'));
    const unknown = hook(redactionDir([], { claudeVersions: ['2.1.325'] }), bashCall);
    assert.ok(!unknown.events.some((e: Row) => e.event === 'redaction_claude_unverified'), 'no transcript: no claim');
  });

  it('event log rotates past 1 MiB under a lock; a fresh foreign lock skips rotation', () => {
    const dir = redactionDir([]);
    const file = path.join(dir, EVENTS_FILE);
    fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 1));
    fs.writeFileSync(`${file}.lock`, '');
    logHookEvents(dir, [{ event: 'a' }]);
    assert.ok(!fs.existsSync(`${file}.1`), 'locked: no rotation');
    fs.rmSync(`${file}.lock`);
    logHookEvents(dir, [{ event: 'b' }]);
    assert.ok(fs.statSync(`${file}.1`).size > 1024 * 1024);
    assert.ok(fs.statSync(file).size < 1024);
    assert.ok(!fs.existsSync(`${file}.lock`), 'lock released');
  });

  it('non-PostToolUse or unparsable input: allow token only', () => {
    const deps = createHookDeps({ redactionDir: redactionDir([]) });
    assert.equal(runHook('{"hook_event_name":"PreToolUse"}', deps), ALLOW_TOKEN);
    assert.equal(runHook('not json', deps), ALLOW_TOKEN);
  });
});

describe('T-1801 M4 Claude hook: the 30,000-char input cap (S0 C-1j)', () => {
  /** A Claude-like layout: <projects>/<slug>/<session>.jsonl and <session>/tool-results/<id>.txt. */
  function persisted(content: string) {
    seq += 1;
    const project = path.join(root, `cfg${seq}`, 'projects', '-w');
    const results = path.join(project, 's1', 'tool-results');
    fs.mkdirSync(results, { recursive: true });
    const file = path.join(results, 'b1.txt');
    fs.writeFileSync(file, content);
    return { file, transcript: path.join(project, 's1.jsonl') };
  }
  const bigCall = (file: string, transcript: string, full: string) => ({
    tool_name: 'Bash', tool_input: { command: 'node big.js' }, transcript_path: transcript,
    tool_response: { ...bashResponse(full.slice(0, 30000)), persistedOutputPath: file, persistedOutputSize: full.length },
  });

  it('the full persisted output is read and redacted when it is Claude\'s own file under the session', () => {
    const token = ghToken();
    const full = `${'x'.repeat(100000)} ${token}\n`;
    const { file, transcript } = persisted(full);
    const { out } = hook(redactionDir([]), bigCall(file, transcript, full));
    assert.equal(out.stdout, `${'x'.repeat(100000)} ${markerText('github-token', 1)}\n`);
    // Claude previews the file this key names, even for a replacement (M4 live run): drop it.
    assert.ok(!('persistedOutputPath' in out) && !('persistedOutputSize' in out));
  });

  it('a clean full output under the cap still passes unchanged', () => {
    const full = `${'x'.repeat(40000)}\n`;
    const { file, transcript } = persisted(full);
    assert.equal(hook(redactionDir([]), bigCall(file, transcript, full)).out, null);
  });

  it('a path outside the session tool-results dir, a symlink, or a missing file → WITHHELD (truncated)', () => {
    const token = ghToken();
    const full = `${'x'.repeat(40000)} ${token}`;
    const { file, transcript } = persisted(full);
    const outside = path.join(root, `outside${seq}.txt`);
    fs.writeFileSync(outside, full);
    const link = path.join(path.dirname(file), 'link.txt');
    fs.symlinkSync(outside, link);
    for (const target of [outside, link, path.join(path.dirname(file), 'gone.txt')]) {
      const { out } = hook(redactionDir([]), bigCall(target, transcript, full));
      assert.equal(out.stdout, withheldText('truncated', 0), target);
      assert.ok(!('persistedOutputPath' in out), 'the raw file is not linked');
    }
  });

  it('a FIFO planted in tool-results does not block the hook (O_NONBLOCK) → WITHHELD (truncated)', () => {
    const { file, transcript } = persisted('x');
    const fifo = path.join(path.dirname(file), 'fifo.txt');
    spawnSync('mkfifo', [fifo]);
    const started = Date.now();
    const { out } = hook(redactionDir([]), bigCall(fifo, transcript, 'x'.repeat(40000)));
    assert.equal(out.stdout, withheldText('truncated', 0));
    assert.ok(Date.now() - started < 2000);
  });

  it('a persisted output above the full-read cap → WITHHELD (oversize)', () => {
    const { file, transcript } = persisted('x'.repeat(10));
    const call = bigCall(file, transcript, 'x'.repeat(40000));
    call.tool_response.persistedOutputSize = 64 * 1024 * 1024;
    assert.equal(hook(redactionDir([]), call).out.stdout, withheldText('oversize', 0));
  });
});
