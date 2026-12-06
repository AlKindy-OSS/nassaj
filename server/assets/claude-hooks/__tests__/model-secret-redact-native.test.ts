/**
 * T-1801 M7 (ADR-236 §2, §4, §5): the Codex and agy PostToolUse redaction hook.
 *
 * Owner's terms: when a Codex or agy tool reads a file or runs a command whose output holds a
 * secret, the model gets the output with the secret replaced by a marker; when the secret check
 * itself breaks on a node where redaction is set up, the model gets a "withheld" notice instead
 * of the raw output; on a node where it is not set up, the session runs unchanged.
 *
 * Payloads are the real PostToolUse stdin recorded from codex-cli 0.169.0 and agy 1.5.24
 * (fixtures/native-post/, README there); the fake secret is a placeholder filled at run time.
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
import { createNativeHookDeps, runNativeHook } from '../model-secret-redact/native-hook.js';
import { CODEX_REDACTED_PREFIX, MAX_NATIVE_ANSWER_BYTES, MAX_NATIVE_INPUT_BYTES } from '../model-secret-redact/native-engine.js';
import { ALLOW_TOKEN } from '../model-secret-redact/redact-engine.js';
import { withheldText } from '../model-secret-redact/claude-shapes.js';
import { EVENTS_FILE } from '../model-secret-redact/hook-events.js';
import { markerText } from '../../../services/model-redaction/marker-text.js';

type Row = Record<string, any>;
const HERE = path.dirname(new URL(import.meta.url).pathname);
const BUNDLE = path.join(HERE, '..', 'model-secret-redact');
const FIXTURES = path.join(HERE, 'fixtures', 'native-post');
const root = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'm7-native-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let seq = 0;

const ghToken = () => `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`;
const knownValue = () => crypto.randomBytes(24).toString('base64url');

/** A fake passwd home with a provisioned redaction dir (unless `provisioned: false`). */
function home(values: string[] = [], opts: Row = {}) {
  seq += 1;
  const h = path.join(root, `h${seq}`);
  const dir = path.join(h, '.config', 'nassaj', 'redaction');
  if (opts.provisioned === false) return { home: h, dir };
  const key = ensureHostKey(dir);
  const now = opts.now ?? Date.now();
  writeHostSet(dir, buildHostSetDocument({ key, values, enabled: opts.enabled ?? true, now }));
  writeProvisionedMarker(dir, now);
  return { home: h, dir };
}

/** A recorded payload with the placeholder secret replaced by `secret`. */
function recorded(harness: string, name: string, secret: string): Row {
  const text = fs.readFileSync(path.join(FIXTURES, harness, `${name}.json`), 'utf8');
  return JSON.parse(text.split('${FAKE_SECRET}').join(secret));
}

/** Runs the engine in process; returns the parsed hook output (or null) and the events. */
function run(harness: string, h: { home: string }, payload: Row) {
  const deps = createNativeHookDeps({ harness, home: h.home });
  const stdout = runNativeHook(JSON.stringify(payload), deps);
  assert.ok(stdout.startsWith(ALLOW_TOKEN), 'every completed run starts with the allow token');
  const rest = stdout.slice(ALLOW_TOKEN.length);
  return { out: rest ? JSON.parse(rest) : null, events: deps.events };
}

describe('T-1801 M7 acceptance: a secret in a Codex tool result reaches the model as a marker', () => {
  it('Bash (exit 0 and exit 3): the block reason carries the redacted output', () => {
    for (const name of ['bash', 'bash-exit3']) {
      const token = ghToken();
      const { out } = run('codex', home(), recorded('codex', name, token));
      assert.equal(out.decision, 'block');
      assert.ok(!JSON.stringify(out).includes(token), `${name}: raw value gone`);
      assert.ok(out.reason.includes(`GITHUB_TOKEN=${markerText('github-token', 1)}`), out.reason);
      assert.ok(out.reason.includes('APP_NAME=demo'), 'the rest of the output is kept');
    }
  });

  it('an MCP tool: the text blocks are redacted', () => {
    const token = ghToken();
    const { out } = run('codex', home(), recorded('codex', 'mcp-tool', token));
    assert.ok(out.reason.endsWith(`config: GITHUB_TOKEN=${markerText('github-token', 1)}`), out.reason);
  });

  it('read_mcp_resource (a JSON string): the resource text is redacted inside the JSON', () => {
    const token = ghToken();
    const { out } = run('codex', home(), recorded('codex', 'read-mcp-resource', token));
    assert.ok(!out.reason.includes(token));
    const body = JSON.parse(out.reason.slice(out.reason.indexOf('{')));
    assert.equal(body.contents[0].text, `GITHUB_TOKEN=${markerText('github-token', 1)}`);
  });

  it('a known value from the host set is caught in plain output', () => {
    const value = knownValue();
    const payload = { ...recorded('codex', 'bash', 'x'), tool_response: `ok ${value} ok` };
    const { out } = run('codex', home([value]), payload);
    assert.ok(out.reason.endsWith(`ok ${markerText('known-value', 1)} ok`), out.reason);
  });

  it('a clean output is not rewritten', () => {
    const payload = { ...recorded('codex', 'bash', 'x'), tool_response: 'hello\n' };
    assert.equal(run('codex', home(), payload).out, null);
  });

  it('a tool without an adapter passes with a logged event', () => {
    const payload = { ...recorded('codex', 'bash', 'x'), tool_name: 'apply_patch', tool_response: ghToken() };
    const { out, events } = run('codex', home(), payload);
    assert.equal(out, null);
    assert.ok(events.some((e: Row) => e.event === 'redaction_tool_unhandled' && e.tool === 'apply_patch'));
  });
});

describe('T-1801 M7 acceptance: a secret in an agy tool result reaches the model as a marker', () => {
  for (const name of ['run_command', 'run_command-exit3', 'run_command-async-done', 'read_file', 'call_mcp_tool']) {
    it(`${name}: overwrite_result carries the redacted result`, () => {
      const token = ghToken();
      const { out } = run('agy', home(), recorded('agy', name, token));
      assert.equal(Object.keys(out).join(), 'overwrite_result');
      assert.ok(!out.overwrite_result.includes(token));
      assert.ok(out.overwrite_result.includes(`GITHUB_TOKEN=${markerText('github-token', 1)}`), out.overwrite_result);
    });
  }

  it('a tool error cannot be replaced (A-9c): passes with an event naming the gap', () => {
    const { out, events } = run('agy', home(), recorded('agy', 'call_mcp_tool-error', ghToken()));
    assert.equal(out, null);
    assert.ok(events.some((e: Row) => e.event === 'redaction_error_unreplaceable' && e.tool === 'call_mcp_tool'));
  });
});

describe('T-1801 M7: the §2 state table on Codex and agy', () => {
  it('unprovisioned node: output passes, with the warning event', () => {
    const { out, events } = run('codex', home([], { provisioned: false }), recorded('codex', 'bash', ghToken()));
    assert.equal(out, null);
    assert.ok(events.some((e: Row) => e.event === 'redaction_unprovisioned'));
  });

  it('switch off: output passes', () => {
    assert.equal(run('agy', home([], { enabled: false }), recorded('agy', 'read_file', ghToken())).out, null);
  });

  it('corrupt set on a provisioned node: WITHHELD, no exit code (the hook is not given one)', () => {
    const h = home();
    fs.writeFileSync(path.join(h.dir, 'host.fp'), 'garbage');
    const codex = run('codex', h, recorded('codex', 'bash', ghToken())).out;
    assert.deepEqual(codex, { decision: 'block', reason: withheldText('set_corrupt') });
    const agy = run('agy', h, recorded('agy', 'run_command', ghToken())).out;
    assert.deepEqual(agy, { overwrite_result: withheldText('set_corrupt') });
  });

  it('a detector error withholds; events go to the passwd-home redaction dir with the harness name', () => {
    const h = home();
    const deps = createNativeHookDeps({ harness: 'agy', home: h.home });
    deps.detector = { ...deps.detector, redactForModel: () => { throw new Error('boom'); } };
    const out = JSON.parse(runNativeHook(JSON.stringify(recorded('agy', 'read_file', ghToken())), deps).slice(ALLOW_TOKEN.length));
    assert.deepEqual(out, { overwrite_result: withheldText('detector_error') });
    const lines = fs.readFileSync(path.join(h.dir, EVENTS_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.harness === 'agy' && l.event === 'redaction_withheld'));
  });

  it('a payload of the other harness or another event passes untouched', () => {
    assert.equal(run('codex', home(), recorded('agy', 'read_file', ghToken())).out, null);
    assert.equal(run('agy', home(), { ...recorded('agy', 'read_file', ghToken()), hookEventName: 'PreToolUse' }).out, null);
  });
});

describe('T-1801 M7 qa round 2: every agy matcher tool, recorded live on -p and ACP', () => {
  for (const suffix of ['', '-acp']) {
    for (const name of ['read_resource', 'run_workflow', 'search_web']) {
      it(`${name}${suffix}: a secret in the result is redacted, the rest kept`, () => {
        const token = ghToken();
        const payload = recorded('agy', `${name}${suffix}`, token);
        const { out } = run('agy', home(), payload);
        assert.ok(!out.overwrite_result.includes(token));
        assert.ok(out.overwrite_result.includes(markerText('github-token', 1)), out.overwrite_result);
        const raw = payload.result.split(token).join(markerText('github-token', 1));
        assert.equal(out.overwrite_result, raw, 'only the value changes');
      });
    }
    for (const name of ['manage_task', 'invoke_subagent']) {
      it(`${name}${suffix}: a normal call passes untouched (no withhold)`, () => {
        const { out, events } = run('agy', home(), recorded('agy', `${name}${suffix}`, ghToken()));
        assert.equal(out, null);
        assert.ok(!events.some((e: Row) => e.event === 'redaction_withheld'));
      });
    }
  }

  it('read_resource: a known value glued to a JSON escape (\\n) is still found (every string scanned)', () => {
    const value = knownValue();
    const payload = recorded('agy', 'read_resource', 'x');
    payload.result = JSON.stringify([{ uri: 'spike://cfg', text: { text: `line\n${value}\nend`, mimeType: 'text/plain' } }]);
    const { out } = run('agy', home([value]), payload);
    assert.ok(!out.overwrite_result.includes(value));
    assert.equal(JSON.parse(out.overwrite_result)[0].text.text, `line\n${markerText('known-value', 1)}\nend`);
  });

  it('every tool in the agy matcher has a recorded payload', () => {
    const recordedNames = new Set(fs.readdirSync(path.join(FIXTURES, 'agy')).map((f) => f.replace(/(-acp|-error|-exit3|-async-done)?\.json$/u, '')));
    for (const tool of ENTRIES.agy.matcher.split('|')) assert.ok(recordedNames.has(tool), tool);
  });
});

describe('T-1801 M7 qa round 1 (H1, H2, L1, M4, M5)', () => {
  it('H1: a redacted answer over the cap is withheld as oversize, on Codex and agy', () => {
    const token = ghToken();
    const big = `${'lorem ipsum\n'.repeat(Math.ceil(MAX_NATIVE_ANSWER_BYTES / 12))}GITHUB_TOKEN=${token}\n`;
    const codex = run('codex', home(), { ...recorded('codex', 'bash', 'x'), tool_response: big }).out;
    assert.deepEqual(codex, { decision: 'block', reason: withheldText('oversize') });
    const agy = run('agy', home(), { ...recorded('agy', 'run_command', 'x'), result: big }).out;
    assert.deepEqual(agy, { overwrite_result: withheldText('oversize') });
  });

  it('H1: an output over the scan cap is withheld without scanning, even when clean', () => {
    const huge = 'a b c\n'.repeat(Math.ceil((MAX_NATIVE_INPUT_BYTES + 1) / 6));
    const { out, events } = run('codex', home(), { ...recorded('codex', 'bash', 'x'), tool_response: huge });
    assert.deepEqual(out, { decision: 'block', reason: withheldText('oversize') });
    assert.ok(events.some((e: Row) => e.event === 'redaction_withheld' && e.code === 'oversize'));
  });

  it('H2: a covered tool with an unknown shape is withheld on a provisioned node, passes on an unprovisioned one', () => {
    const codexPayload = { ...recorded('codex', 'bash', 'x'), tool_response: { stdout: ghToken() } };
    assert.deepEqual(run('codex', home(), codexPayload).out, { decision: 'block', reason: withheldText('shape_unknown') });
    const agyPayload = { ...recorded('agy', 'read_file', 'x'), result: { text: ghToken() } };
    assert.deepEqual(run('agy', home(), agyPayload).out, { overwrite_result: withheldText('shape_unknown') });
    assert.equal(run('codex', home([], { provisioned: false }), codexPayload).out, null);
  });

  it('M6: the mirrored §2 state handling is the Claude engine\'s, line for line', () => {
    const body = (file: string) => {
      const text = fs.readFileSync(path.join(BUNDLE, file), 'utf8');
      const start = text.indexOf('function applyState(');
      return text.slice(start, text.indexOf('\n}\n', start));
    };
    assert.ok(body('redact-engine.js').length > 100);
    assert.equal(body('native-engine.js'), body('redact-engine.js'));
  });

  it('H2: the verified harness versions are recorded with the entries', () => {
    assert.deepEqual(ENTRIES.verifiedVersions, { codex: ['0.169.0'], agy: ['1.5.24'] });
  });

  it('L1: unparsable input is withheld on a provisioned node and passes on an unprovisioned one', () => {
    for (const harness of ['codex', 'agy']) {
      const deps = createNativeHookDeps({ harness, home: home().home });
      const out = JSON.parse(runNativeHook('{not json', deps).slice(ALLOW_TOKEN.length));
      assert.deepEqual(out, harness === 'codex' ? { decision: 'block', reason: withheldText('unparsable') }
        : { overwrite_result: withheldText('unparsable') });
      const bare = createNativeHookDeps({ harness, home: home([], { provisioned: false }).home });
      assert.equal(runNativeHook('{not json', bare), ALLOW_TOKEN);
    }
  });

  it('M4: the Codex notice says the exit code is hidden and how to get it', () => {
    const { out } = run('codex', home(), recorded('codex', 'bash', ghToken()));
    assert.ok(out.reason.startsWith(CODEX_REDACTED_PREFIX));
    assert.match(CODEX_REDACTED_PREFIX, /echo exit=\$\?/u);
  });

  it('M5: Codex shows MCP structuredContent as JSON; every string in it is redacted', () => {
    const token = ghToken();
    const { out } = run('codex', home(), recorded('codex', 'mcp-structured', token));
    assert.ok(!out.reason.includes(token));
    const body = JSON.parse(out.reason.slice(CODEX_REDACTED_PREFIX.length));
    assert.deepEqual(body, { cfg: `GITHUB_TOKEN=${markerText('github-token', 1)}`, nested: { k: [`GITHUB_TOKEN=${markerText('github-token', 1)}`] } });
  });
});

const ENTRIES = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'native-entries.json'), 'utf8'));
const PASSWD_LOOKUP = 'h=$(getent passwd "$(id -u)" | cut -d: -f6);';

/** The production wrapper for `harness` with the core path and (test only) a fixed passwd home. */
function wrapper(harness: string, core: string, passwdHome: string) {
  const { command } = ENTRIES[harness];
  assert.ok(command.includes(PASSWD_LOOKUP), 'the wrapper resolves the passwd home');
  return command.replaceAll('@NASSAJ_CORE@', core).replace(PASSWD_LOOKUP, `h=${passwdHome};`);
}

/** A nassaj-core layout holding a copy of the bundle (optionally broken). */
function core(opts: Row = {}) {
  seq += 1;
  const c = path.join(root, `core${seq}`);
  fs.cpSync(BUNDLE, path.join(c, 'hooks', 'model-secret-redact'), { recursive: true });
  if (opts.brokenEngine) fs.writeFileSync(path.join(c, 'hooks', 'model-secret-redact', 'native-engine.js'), 'throw new Error("x")\n');
  if (opts.hangEngine) fs.writeFileSync(path.join(c, 'hooks', 'model-secret-redact', 'native-engine.js'), 'export function processNativePostToolUse() { for (;;) { /* hang */ } }\n');
  return c;
}

function sh(command: string, payload: Row, env: Row = {}) {
  const r = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(payload), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root, ...env } });
  return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}

describe('T-1801 M7: the K5 wrapper (native-entries.json)', () => {
  it('both entries are PostToolUse, tagged, with the measured matchers', () => {
    assert.deepEqual(Object.keys(ENTRIES).filter((k) => !['_comment', 'verifiedVersions'].includes(k)).sort(), ['agy', 'codex']);
    assert.equal(ENTRIES.codex.matcher, 'Bash|mcp__.*|read_mcp_resource');
    for (const harness of ['codex', 'agy']) {
      assert.equal(ENTRIES[harness].event, 'PostToolUse');
      assert.equal(ENTRIES[harness].timeout, 10);
      assert.ok(ENTRIES[harness].command.endsWith(' # nassaj-service-gate:secret-redact'));
      assert.ok(ENTRIES[harness].command.includes(`--harness ${harness} `));
    }
  });

  it('healthy engine: the redacted output, exit 0; NODE_OPTIONS from the harness does not reach node', () => {
    const token = ghToken();
    const h = home();
    const r = sh(wrapper('codex', core(), h.home), recorded('codex', 'bash', token), { NODE_OPTIONS: '--require /nonexistent.js' });
    assert.equal(r.status, 0);
    assert.ok(r.out.reason.includes(markerText('github-token', 1)) && !r.out.reason.includes(token));
  });

  it('broken or hung engine on a provisioned node: WITHHELD in the harness shape', () => {
    const h = home();
    const broken = sh(wrapper('agy', core({ brokenEngine: true }), h.home), recorded('agy', 'run_command', ghToken()));
    assert.equal(broken.status, 0);
    assert.deepEqual(broken.out, { overwrite_result: withheldText('engine_failed') });
    const hung = sh(wrapper('codex', core({ hangEngine: true }), h.home), recorded('codex', 'bash', ghToken()));
    assert.deepEqual(hung.out, { decision: 'block', reason: withheldText('deadline') });
  });

  it('missing bundle: WITHHELD on a provisioned node, raw passes on an unprovisioned one', () => {
    const missing = path.join(root, 'no-core');
    assert.deepEqual(sh(wrapper('codex', missing, home().home), recorded('codex', 'bash', ghToken())).out,
      { decision: 'block', reason: withheldText('engine_failed') });
    const bare = sh(wrapper('codex', missing, home([], { provisioned: false }).home), recorded('codex', 'bash', ghToken()));
    assert.equal(bare.status, 0);
    assert.equal(bare.out, null);
  });
});
