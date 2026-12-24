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
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { after, describe, it } from 'node:test';

import { createNativeHookDeps, runNativeHook } from '../model-secret-redact/native-hook.js';
import { CODEX_REDACTED_PREFIX, MAX_NATIVE_ANSWER_BYTES, MAX_NATIVE_INPUT_BYTES } from '../model-secret-redact/native-engine.js';
import { ALLOW_TOKEN } from '../model-secret-redact/redact-engine.js';
import { withheldText } from '../model-secret-redact/claude-shapes.js';
import { EVENTS_FILE } from '../model-secret-redact/hook-events.js';
import { markerText } from '../../../services/model-redaction/marker-text.js';
import { AGY_REVIEWED_TOOLS } from '../../../services/permission-parity/agy-claude-tools.js';

import { provisionRedactionHome } from './redaction-home.fixture.js';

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
  return provisionRedactionHome(path.join(root, `h${seq}`), { ...opts, values });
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

async function sh(command: string, payload: Row, env: Row = {}) {
  const child = spawn('/bin/sh', ['-c', command], { env: { PATH: '/usr/bin:/bin', HOME: root, ...env } });
  const closed = once(child, 'close');
  child.stdin.end(JSON.stringify(payload));
  const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), closed]);
  return { status, out: stdout ? JSON.parse(stdout) : null, stderr };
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

  it('healthy engine: the redacted output, exit 0; NODE_OPTIONS from the harness does not reach node', async () => {
    const token = ghToken();
    const h = home();
    const r = await sh(wrapper('codex', core(), h.home), recorded('codex', 'bash', token), { NODE_OPTIONS: '--require /nonexistent.js' });
    assert.equal(r.status, 0);
    assert.ok(r.out.reason.includes(markerText('github-token', 1)) && !r.out.reason.includes(token));
  });

  it('broken or hung engine on a provisioned node: WITHHELD in the harness shape', async () => {
    const h = home();
    const broken = await sh(wrapper('agy', core({ brokenEngine: true }), h.home), recorded('agy', 'run_command', ghToken()));
    assert.equal(broken.status, 0);
    assert.deepEqual(broken.out, { overwrite_result: withheldText('engine_failed') });
    const hung = await sh(wrapper('codex', core({ hangEngine: true }), h.home), recorded('codex', 'bash', ghToken()));
    assert.deepEqual(hung.out, { decision: 'block', reason: withheldText('deadline') });
  });

  it('missing bundle: WITHHELD on a provisioned node, raw passes on an unprovisioned one', async () => {
    const missing = path.join(root, 'no-core');
    assert.deepEqual((await sh(wrapper('codex', missing, home().home), recorded('codex', 'bash', ghToken()))).out,
      { decision: 'block', reason: withheldText('engine_failed') });
    const bare = await sh(wrapper('codex', missing, home([], { provisioned: false }).home), recorded('codex', 'bash', ghToken()));
    assert.equal(bare.status, 0);
    assert.equal(bare.out, null);
  });
});

/** What agy 1.6.3 handed a `.*` hook for each tool it declares: `[tool, result]`, ordinary output (README). */
const CLEAN: [string, string][] = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'agy-1.6.3-clean-results.json'), 'utf8'));
/** Reading tools named in the 1.6.3 binary that no catalog measured so far declares. */
const BINARY_ONLY = ['view_file_outline', 'view_code_item', 'view_content_chunk', 'codebase_search', 'command_status', 'read_terminal',
  'read_notebook', 'read_knowledge_base_item', 'trajectory_search', 'read_browser_page', 'browser_get_dom', 'browser_get_network_request',
  'capture_browser_console_logs', 'execute_browser_javascript'];
/** As agy applies a matcher (measured on 1.6.3): the whole tool name must match. */
const agyRunsHookFor = (tool: string) => new RegExp(`^(?:${ENTRIES.agy.matcher})$`, 'u').test(tool);

describe('B-2137: no agy tool that returns content is outside the shipped matcher', () => {
  const h = home();
  const c = core();
  /** The tool result the model gets: through the shipped entry when its matcher covers the tool. */
  const modelSees = async (name: string, result: string) => {
    if (!agyRunsHookFor(name)) return result;
    const base = recorded('agy', 'read_file', 'x');
    const { status, out } = await sh(wrapper('agy', c, h.home), { ...base, result, toolCall: { ...base.toolCall, name, args: {} } });
    assert.equal(status, 0);
    return out ? out.overwrite_result : result;
  };

  for (const name of ['view_file', 'grep_search', 'find_by_name', 'list_dir', 'read_url_content', 'read_url', 'list_resources', 'swarm',
    ...BINARY_ONLY]) {
    it(`${name}: a secret in the result reaches the model as a marker`, async () => {
      const token = ghToken();
      assert.equal(await modelSees(name, `1: APP_NAME=demo\n2: GITHUB_TOKEN=${token}`), `1: APP_NAME=demo\n2: GITHUB_TOKEN=${markerText('github-token', 1)}`);
    });
  }

  it('guard: the matcher covers every agy tool known to Nassaj, and one agy adds tomorrow', () => {
    const known = [...CLEAN.map(([tool]) => tool), ...Object.keys(AGY_REVIEWED_TOOLS), ...BINARY_ONLY, 'a_tool_agy_adds_tomorrow'];
    assert.deepEqual(known.filter((tool) => !agyRunsHookFor(tool)), []);
  });

  it('guard: no group syntax such as (?!…): agy 1.6.3 then runs the hook for no tool at all, silently (measured)', () => {
    assert.doesNotMatch(ENTRIES.agy.matcher, /\(\?/u);
  });

  it('ordinary output of every tool agy 1.6.3 declares is unchanged, and so is an empty result', () => {
    for (const [name, result] of [...CLEAN, ['read_file', '']]) {
      const base = recorded('agy', 'read_file', 'x');
      const { out, events } = run('agy', h, { ...base, result, toolCall: { ...base.toolCall, name } });
      assert.deepEqual([out, events], [null, []], name);
    }
  });
});

/** An opaque value: no vendor prefix, so only its `KEY=` tells that it is a secret. */
const opaqueValue = () => crypto.randomBytes(12).toString('hex');
/** agy's numbered file view, `<line_number>: <original_line>` (the format named in the 1.6.3 binary). */
const numbered = (text: string) => text.split('\n').map((line, i) => `${i + 1}: ${line}`).join('\n');
/** agy's grep_search row, `{"File":"%s","LineNumber":%d,"LineContent":"%s"}` in the 1.6.3 binary; whether the text is escaped is not known. */
const grepRow = (file: string, content: string, escaped = true) => (escaped
  ? JSON.stringify({ File: file, LineNumber: 2, LineContent: content })
  : `{"File":"${file}","LineNumber":2,"LineContent":"${content}"}`);

describe('B-2145: an opaque KEY=value secret is masked whatever agy tool returned it', () => {
  const h = home();
  const result = (name: string, args: Row, text: string) => {
    const base = recorded('agy', 'read_file', 'x');
    const { out, events } = run('agy', h, { ...base, result: text, toolCall: { ...base.toolCall, name, args } });
    assert.ok(!events.some((e: Row) => e.event === 'redaction_withheld'), `${name}: not withheld`);
    return out ? out.overwrite_result : text;
  };
  const READ = ['read_file', { Path: '/w/.env' }] as const;
  const VIEW = ['view_file', { AbsolutePath: '/w/.env' }] as const;
  const VIEW_OTHER = ['view_file', { AbsolutePath: '/w/settings.txt' }] as const;
  const GREP = ['grep_search', { SearchPath: '/w', Query: 'PASS' }] as const;
  const row = (line: string) => `${grepRow('/w/.env', 'APP_NAME=demo')}\n${grepRow('/w/.env', line)}`;
  const env = (line: string) => `APP_NAME=demo\n${line}`;
  const cases: [string, readonly [string, Row], (secret: string) => string][] = [
    ['control: plain lines', READ, (s) => env(`DB_PASSWORD=${s}`)],
    ['control: numbered lines', READ, (s) => numbered(env(`DB_PASSWORD=${s}`))],
    ['control: plain lines', VIEW, (s) => env(`DB_PASSWORD=${s}`)],
    ['control: plain lines', GREP, (s) => env(`DB_PASSWORD=${s}`)],
    ['control: one JSON document', GREP, (s) => JSON.stringify([{ File: '/w/.env', LineContent: `DB_PASSWORD=${s}` }])],
    ['path:line:KEY=', GREP, (s) => `/w/src/a.ts:1:const a = 1;\n/w/.env:2:DB_PASSWORD=${s}`],
    ['numbered lines', VIEW, (s) => numbered(env(`DB_PASSWORD=${s}`))],
    ['numbered lines, file view header', VIEW, (s) => `File Path: \`file:///w/.env\`\nTotal Lines: 2\n${numbered(env(`DB_PASSWORD=${s}`))}`],
    ['numbered lines, KEY = "value"', VIEW, (s) => numbered(env(`DB_PASSWORD = "${s}"`))],
    ['numbered lines of an ecosystem file', ['view_file', { AbsolutePath: '/w/ecosystem.config.cjs' }], (s) => numbered(`env: {\n    DB_PASSWORD: '${s}',\n}`)],
    ['numbered lines of another file', VIEW_OTHER, (s) => numbered(env(`DB_PASSWORD=${s}`))],
    ['one JSON object per line', VIEW, row0],
    ['numbered lines', GREP, (s) => numbered(env(`DB_PASSWORD=${s}`))],
    ['one JSON object per line', GREP, (s) => row(`DB_PASSWORD=${s}`)],
    ['one JSON object per line, quoted value', GREP, (s) => row(`DB_PASSWORD="${s}"`)],
    ['one JSON object per line, export', GREP, (s) => row(`export DB_PASSWORD=${s}`)],
    ['one JSON object per line, KEY = value in an env file', GREP, (s) => row(`DB_PASSWORD = ${s}`)],
    ['one JSON object per line, after a heading', GREP, (s) => `Found 2 results\n${row(`DB_PASSWORD=${s}`)}\nEnd`],
    ['one JSON object per line, text not escaped', GREP, (s) => grepRow('/w/.env', `DB_PASSWORD="${s}"`, false)],
    ['one JSON object per line, in another file', GREP, (s) => `${grepRow('/w/a.txt', `DB_PASSWORD=${s}`)}\n${grepRow('/w/b.txt', 'x')}`],
    ['path:line:KEY = value in an env file', GREP, (s) => `/w/src/a.ts:1:const a = 1;\n/w/.env:2:DB_PASSWORD = ${s}`],
    ['numbered lines', ['a_tool_agy_adds_tomorrow', {}], (s) => numbered(env(`DB_PASSWORD=${s}`))],
    ['one JSON object per line', ['a_tool_agy_adds_tomorrow', {}], (s) => row(`DB_PASSWORD=${s}`)],
    ['numbered by cat -n', ['run_command', { CommandLine: 'cat -n settings.txt' }], (s) => `     1\tAPP_NAME=demo\n     2\tDB_PASSWORD=${s}`],
  ];
  function row0(s: string) { return row(`DB_PASSWORD=${s}`); }
  for (const [form, [tool, args], make] of cases) {
    it(`${tool}: ${form}`, () => {
      const secret = opaqueValue();
      const raw = make(secret);
      assert.equal(result(tool, args, raw), raw.replace(secret, markerText('assignment', 1)), 'only the value changes');
    });
  }

  it('a known value and a token are still masked in every row form', () => {
    const value = knownValue();
    const token = ghToken();
    const base = recorded('agy', 'read_file', 'x');
    const text = `${grepRow('/w/a.ts', `use ${value}`)}\n${grepRow('/w/a.ts', `use "${token}"`, false)}\n/w/.env:3: ${token}`;
    const { out } = run('agy', home([value]), { ...base, result: text, toolCall: { ...base.toolCall, name: 'grep_search', args: {} } });
    assert.equal(out.overwrite_result, text.replace(value, markerText('known-value', 1)).replaceAll(token, markerText('github-token', 2)));
  });

  it('a private key printed over several env-file rows is masked whole', () => {
    const body = crypto.randomBytes(48).toString('base64');
    const [begin, end] = ['BEGIN', 'END'].map((word) => `-----${word} ${['PRIVATE', 'KEY'].join(' ')}-----`);
    const text = `w/.env:1:APP=demo\nw/.env:2:PRIVATE_KEY=${begin}\nw/.env:3:${body}\nw/.env:4:${end}`;
    assert.ok(!result(...GREP, text).includes(body));
  });
});

describe('B-2145: ordinary output is changed no more often than read_file changes it', () => {
  const h = home();
  const changed = (name: string, args: Row, text: string) => {
    const base = recorded('agy', 'read_file', 'x');
    return run('agy', h, { ...base, result: text, toolCall: { ...base.toolCall, name, args } }).out !== null;
  };
  const shaped = opaqueValue();
  /** Source and log lines with KEY=value-looking text that read_file leaves alone in a file that is not an env file. */
  const CODE = [
    'const token = process.env.API_TOKEN;',
    'const password = await readSecretFromVault(userInput);',
    `const cacheKey = "${shaped}";`,
    `  password: '${shaped}',`,
    `  "API_KEY=${shaped}",`,
    `BUILD_SHA=${shaped}`,
    `2026-12-23T10:00:00Z INFO request id=${shaped} token=${shaped} status=200`,
    `if (secret === "${shaped}") return;`,
    '  "integrity": "sha512-q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQ==",',
  ];
  /** The same for a page of docs. Its own file: a line that starts with a credential key marks the whole text, for read_file too. */
  const DOCS = [
    'Set `API_KEY=<your key>` before you start.',
    'API_KEY=your-api-key-here',
    'DB_PASSWORD=${DB_PASSWORD}',
    'DB_PASSWORD=changeme',
    'TOKEN_FILE=/run/secrets/token.txt',
    'AUTH_URL=https://auth.example.com/oauth/token',
  ];
  const ORDINARY = [CODE, DOCS];

  it('read_file leaves the corpus alone (the standard the others are held to)', () => {
    for (const lines of ORDINARY) assert.equal(changed('read_file', { Path: '/w/src/a.ts' }, lines.join('\n')), false, lines[0]);
  });

  it('view_file and unknown tools: the same text, plain and numbered, is unchanged', () => {
    for (const [tool, args] of [['view_file', { AbsolutePath: '/w/src/a.ts' }], ['a_tool_agy_adds_tomorrow', {}]] as [string, Row][]) {
      for (const text of ORDINARY.map((lines) => lines.join('\n'))) {
        assert.equal(changed(tool, args, text), false, tool);
        assert.equal(changed(tool, args, numbered(text)), false, `${tool}, numbered`);
      }
    }
  });

  it('grep_search in files that are not env files: every row form is unchanged', () => {
    const forms = [(l: string) => grepRow('/w/src/a.ts', l), (l: string) => grepRow('/w/src/a.ts', l, false), (l: string) => `/w/src/a.ts:12:${l}`];
    for (const form of forms) {
      for (const lines of ORDINARY) assert.equal(changed('grep_search', { SearchPath: '/w' }, lines.map(form).join('\n')), false, form(lines[0]));
    }
  });

  it('grep_search: a secret in an env-file row does not make the rows of other files secret', () => {
    const secret = opaqueValue();
    const rows = [grepRow('/w/.env', `DB_PASSWORD=${secret}`), ...ORDINARY.flat().map((l) => grepRow('/w/src/a.ts', l))].join('\n');
    const base = recorded('agy', 'read_file', 'x');
    const { out } = run('agy', h, { ...base, result: rows, toolCall: { ...base.toolCall, name: 'grep_search', args: {} } });
    assert.equal(out.overwrite_result, rows.replace(secret, markerText('assignment', 1)));
  });

  it('read_file and run_command scan a file of JSON lines as before: its strings are not taken for env lines', () => {
    const text = `{"msg":"DB_PASSWORD=${shaped}"}\n{"msg":"ok"}`;
    assert.equal(changed('read_file', { Path: '/w/app.jsonl' }, text), false);
    assert.equal(changed('view_file', { AbsolutePath: '/w/app.jsonl' }, text), false);
    assert.equal(changed('run_command', { CommandLine: 'cat app.jsonl' }, text), false);
  });

  it('Codex: the new forms are not applied; its results are scanned as before', () => {
    const secret = opaqueValue();
    for (const text of [numbered(`A=1\nDB_PASSWORD=${secret}`), `${grepRow('/w/.env', `DB_PASSWORD=${secret}`)}\n${grepRow('/w/.env', 'A=1')}`]) {
      const bash = { ...recorded('codex', 'bash', 'x'), tool_input: { command: 'some-tool' }, tool_response: text };
      const mcp = { ...recorded('codex', 'mcp-tool', 'x'), tool_response: { content: [{ type: 'text', text }] } };
      for (const payload of [bash, mcp]) assert.equal(run('codex', h, payload).out, null);
    }
  });

  it('a 1 MB search result is checked within the deadline, not withheld', () => {
    const rows = Array.from({ length: 9000 }, (_, i) => grepRow(`/w/src/file-${i}.ts`, `  password: '${CODE[i % CODE.length]}' // ${'x'.repeat(40)}`));
    const secret = opaqueValue();
    const text = [...rows, grepRow('/w/.env', `DB_PASSWORD=${secret}`)].join('\n');
    assert.ok(text.length > 1_000_000);
    const base = recorded('agy', 'read_file', 'x');
    const deps = createNativeHookDeps({ harness: 'agy', home: h.home });
    runNativeHook(JSON.stringify({ ...base, result: text, toolCall: { ...base.toolCall, name: 'grep_search', args: {} } }), deps);
    // Over the 512 KiB answer cap the masked text is withheld as oversize; the deadline must not be the reason.
    assert.deepEqual(deps.events.map((e: Row) => e.code ?? e.event), ['oversize']);
  });
});

describe('B-2145 qa round: reading results row by row loses nothing', () => {
  const h = home();
  const answer = (name: string, text: string) => {
    const base = recorded('agy', 'read_file', 'x');
    const { out, events } = run('agy', h, { ...base, result: text, toolCall: { ...base.toolCall, name, args: {} } });
    assert.ok(!events.some((e: Row) => e.event === 'redaction_withheld'), JSON.stringify(events));
    return out ? out.overwrite_result : text;
  };
  const [BEGIN, END] = ['BEGIN', 'END'].map((word) => `-----${word} RSA ${['PRIVATE', 'KEY'].join(' ')}-----`);
  const keyBody = () => [0, 1, 2].map(() => crypto.randomBytes(48).toString('base64'));
  const source = `  password: '${opaqueValue()}',`;

  for (const tool of ['grep_search', 'call_mcp_tool', 'a_tool_agy_adds_tomorrow']) {
    const layouts: [string, (b: string[]) => string][] = [
      ['context rows (path-3-)', (b) => [`/w/.env:2:TLS="${BEGIN}`, ...b.map((l, i) => `/w/.env-${i + 3}-${l}`), `/w/.env-6-${END}"`].join('\n')],
      ['bare lines after the first row', (b) => [`/w/.env:2:TLS="${BEGIN}`, ...b, `${END}"`].join('\n')],
      ['a bare first line, then env rows', (b) => [BEGIN, ...b.map((l, i) => `/w/.env:${i + 3}:${l}`), END].join('\n')],
      ['no END line', (b) => [`/w/.env:2:TLS="${BEGIN}`, ...b].join('\n')],
    ];
    for (const [name, make] of layouts) {
      it(`${tool}: a private key is masked whole: ${name}`, () => {
        const body = keyBody();
        const out = answer(tool, make(body));
        assert.deepEqual(body.filter((line) => out.includes(line)), []);
        assert.ok(out.includes(markerText('pem-private-key', 1)), out);
      });
    }
  }

  it('a key on one line ends there: the next source row is not judged as env text', () => {
    const [line] = keyBody();
    const out = answer('grep_search', `/w/.env:2:TLS="${BEGIN}\\n${line}\\n${END}"\n/w/src/a.ts:3:${source}`);
    assert.equal(out, `/w/.env:2:TLS="${markerText('pem-private-key', 1)}"\n/w/src/a.ts:3:${source}`);
  });

  it('a BEGIN line whose key never comes: later rows are judged by their own file again', () => {
    const secret = opaqueValue();
    const text = `/w/docs/tls.md:9:${BEGIN}\n/w/docs/tls.md:10:(paste the key here)\n/w/.env:4:DB_PASSWORD = ${secret}\n/w/src/a.ts:3:${source}`;
    assert.equal(answer('grep_search', text), text.replace(secret, markerText('assignment', 1)));
  });

  it('a BEGIN line directly before an env row does not hide that row\'s secret', () => {
    const secret = opaqueValue();
    const text = `/w/src/a.ts:3:${source}\n/w/docs/tls.md:9:${BEGIN}\n/w/.env:4:DB_PASSWORD = ${secret}`;
    assert.equal(answer('grep_search', text), text.replace(secret, markerText('assignment', 1)));
  });

  it('a JSON row with a repeated key: the value JSON.parse drops is masked too', () => {
    const token = ghToken();
    const dropped = `{"a":"${token}","a":"x"}`;
    assert.equal(answer('grep_search', `${dropped}\n{"b":1}`), `{"a":"${markerText('github-token', 1)}","a":"x"}\n{"b":1}`);
    assert.ok(!answer('grep_search', dropped).includes(token), 'as the whole result');
    const secret = opaqueValue();
    const both = `{"a":"${token}","a":"DB_PASSWORD=${secret}"}\n{"b":1}`;
    assert.equal(answer('grep_search', both), `{"a":"${markerText('github-token', 1)}","a":"DB_PASSWORD=${markerText('assignment', 2)}"}\n{"b":1}`);
  });

  it('a masked JSON row keeps every other byte: long numbers, key order, spacing, escapes, a comma', () => {
    const secret = opaqueValue();
    const text = `Rows:\n  { "id": 1234567890123456789, "10": 1.0, "2": 1e3, "p": "\\u0061\\/b and more text", "LineContent": "DB_PASSWORD=${secret}" , "z": null },\r\n{"b":1}`;
    assert.equal(answer('grep_search', text), text.replace(secret, markerText('assignment', 1)));
  });

  it('an unescaped grep row: a token in the file name is masked beside the secret in the line', () => {
    const [token, secret] = [ghToken(), opaqueValue()];
    const text = `${grepRow(`/w/${token}/.env`, `DB_PASSWORD="${secret}"`, false)}\n${grepRow('/w/a', 'x')}`;
    assert.equal(answer('grep_search', text), text.replace(token, markerText('github-token', 1)).replace(secret, markerText('assignment', 2)));
  });

  it('markers are numbered in the order of the text, whatever the row form', () => {
    const [first, second] = [ghToken(), ghToken()];
    const text = `see ${first}\n${grepRow('/w/a.ts', `use ${second}`)}`;
    assert.equal(answer('grep_search', text), text.replace(first, markerText('github-token', 1)).replace(second, markerText('github-token', 2)));
  });

  it('B-2151: 4 MiB of rows or lists with long [ strings is checked within the deadline', () => {
    for (const make of [(s: string) => `{"a":"${s}"}`, (s: string) => `["]${s}","/w/${s}.env"]`]) {
      const line = make('['.repeat(4000));
      const text = Array.from({ length: Math.floor((4 * 1024 * 1024) / (line.length + 1)) - 1 }, () => line).join('\n');
      assert.equal(answer('grep_search', text) === text, true, line.slice(0, 8));
    }
  });

  it('B-2151: a path with unclosed brackets is judged as an env file exactly as before', () => {
    const secret = opaqueValue();
    const row = (file: string) => `${grepRow(file, `DB_PASSWORD = ${secret}`)}\n${grepRow('/w/a', 'x')}`;
    for (const file of ['/w/[[a.env', '/w/[a-z].env[b]', '/w/]x[.env', '/w/[x/.env', '/w/.e*nv']) {
      assert.equal(answer('grep_search', row(file)), row(file).replace(secret, markerText('assignment', 1)), file);
    }
    for (const file of ['/w/.env[x', '/w/[.env]', '/w/.env/[a']) assert.equal(answer('grep_search', row(file)), row(file), file);
  });

  it('4 MiB of lines that only look like JSON rows is checked within the deadline', () => {
    for (const line of ['{', '[', '[12:00:01] x', '{}', '[12:00:01] request done]', '{"a":"abcdefgh ijklmnop"}']) {
      const text = Array.from({ length: Math.floor((4 * 1024 * 1024) / (line.length + 1)) - 1 }, () => line).join('\n');
      assert.equal(answer('grep_search', text) === text, true, line);
    }
  });
});

describe('B-2151: the second scan of a clean JSON document or row leaves it valid JSON', () => {
  const h = home();
  const DUMP = ['run_command', { CommandLine: 'docker inspect web' }] as const;
  const READ = ['read_file', { Path: '/w/.env.json' }] as const;
  const answer = (name: string, args: Row, text: string, values: string[] = []) => {
    const base = recorded('agy', 'read_file', 'x');
    const { out } = run('agy', values.length ? home(values) : h, { ...base, result: text, toolCall: { ...base.toolCall, name, args } });
    return out ? out.overwrite_result : text;
  };
  const short = () => `p4${crypto.randomBytes(3).toString('hex')}`;

  it('a masked part that ends at an escaped quote takes the whole escape with it', () => {
    const secret = short();
    const text = JSON.stringify({ cmd: `TOKEN=${secret}\nMODE=production"x" done`, n: 1 });
    for (const call of [DUMP, READ]) {
      assert.deepEqual(JSON.parse(answer(...call, text)), { cmd: `TOKEN=${markerText('assignment', 1)}x" done`, n: 1 }, call[0]);
    }
  });

  it('a masked part that starts inside an escape takes the whole escape with it', () => {
    const value = `/${knownValue()}`;
    const row = `{"a":"x","p":"${value.replace('/', '\\/')}\\u002Fz"}`;
    for (const text of [row, `${row}\n{"b":1}`]) {
      const out = answer('grep_search', {}, text, [value]);
      assert.ok(!out.includes(value.slice(1)), out);
      for (const line of out.split('\n')) JSON.parse(line);
    }
  });

  it('a long number after a key-like member name is masked as a string; the structure stays', () => {
    const digits = `9012345678${crypto.randomInt(1e6, 9e6)}`;
    const text = `{"password=":${digits},"b":[1,true]}`;
    assert.deepEqual(JSON.parse(answer(...DUMP, text)), { 'password=': markerText('assignment', 1), b: [1, true] });
  });

  it('nothing it masked before is shown: a short password beside another line, a key and value pair', () => {
    const [secret, other, pair] = [short(), short(), opaqueValue()];
    const lines = JSON.stringify({ env: `DB_PASSWORD=${secret}\nCACHE=redis://:${other}@cache` });
    assert.equal(answer(...DUMP, lines), JSON.stringify({ env: `DB_PASSWORD=${markerText('assignment', 1)}` }));
    const rows = JSON.stringify([{ key: 'API_KEY', value: pair }]);
    assert.equal(answer('run_command', { CommandLine: 'sqlite3 -json app.db' }, rows), rows.replace(pair, markerText('assignment', 1)));
  });

  it('a one-line result list with an env file: a password in a neighbouring file stays masked', () => {
    const [own, neighbour] = [opaqueValue(), opaqueValue()];
    const text = `Found 2\n${JSON.stringify([{ File: '/w/.env', LineContent: `DB_PASSWORD=${own}` }, { File: '/w/c.yaml', LineContent: `db_password: ${neighbour}` }])}`;
    assert.equal(answer('grep_search', {}, text), text.replace(own, markerText('assignment', 1)).replace(neighbour, markerText('assignment', 2)));
  });
});

describe('B-2181: a credential in a database client\'s name and value columns is masked, whatever else the result holds', () => {
  const h = home();
  const answer = (text: string, command = 'sqlite3 -json app.db') => {
    const base = recorded('agy', 'read_file', 'x');
    const { out, events } = run('agy', h, { ...base, result: text, toolCall: { ...base.toolCall, name: 'run_command', args: { CommandLine: command } } });
    return { text: out ? out.overwrite_result : text, codes: events.map((e: Row) => e.code ?? e.event) };
  };
  const J = JSON.stringify;
  const forms: [string, (secret: string, token: string) => string][] = [
    ['key, value', (s, t) => J([{ key: 'API_KEY', value: s }, { key: 'note', value: `see ${t}` }])],
    ['value, key', (s, t) => J([{ value: s, key: 'API_KEY' }, { key: 'note', value: `see ${t}` }])],
    ['name, value', (s, t) => J([{ name: 'DB_PASSWORD', value: s }, { name: 'note', value: t }])],
    ['Variable_name, Value', (s, t) => J([{ Variable_name: 'api_key', Value: s }, { Variable_name: 'x', Value: t }])],
    ['option_name, option_value', (s, t) => J([{ option_id: 1, option_name: 'API_KEY', option_value: s }, { option_id: 2, option_name: 'x', option_value: t }])],
    ['name, setting', (s, t) => J([{ name: 'api_key', setting: s, unit: null }, { name: 'x', setting: t, unit: null }])],
    ['name, setting: a value that holds "pwd" like a name', (s, t) => J([{ name: 'api_key', setting: s }, { note: t }])],
    ['settingKey, settingValue', (s, t) => J([{ settingKey: 'API_KEY', settingValue: s }, { settingKey: 'x', settingValue: t }])],
    ['a long column between them', (s, t) => J([{ key: 'API_KEY', about: 'a b '.repeat(200), value: s }, { note: t }])],
    ['nested', (s, t) => J({ rows: [{ data: { key: 'API_KEY', tags: [{ key: 'x' }], value: s } }], note: t })],
    ['an array for each row', (s, t) => J([['API_KEY', s], ['note', t]])],
    ['an array for each row, id first', (s, t) => J({ columns: ['id', 'key', 'value'], rows: [[1, 'API_KEY', s], [2, 'note', t]] })],
    ['one JSON object per line', (s, t) => `${J({ Variable_name: 'API_KEY', Value: s })}\n${J({ Variable_name: 'x', Value: t })}`],
    ['two results', (s, t) => `${J([{ config_key: 'API_KEY', config_value: s }])}\n${J([{ config_key: 'x', config_value: t }])}`],
    ['a result cut off', (s, t) => `${J([{ note: t }, { config_key: 'API_KEY', config_value: s }]).slice(0, -2)},"about":"cut he`],
    ['a result cut off in the value', (s, t) => `[${J({ note: t })},{"config_key":"API_KEY","config_value":"${s}`],
    ['rows in a JSON column', (s, t) => J([{ rows: J([{ Variable_name: 'API_KEY', Value: s }]), note: t }])],
  ];
  for (const [form, make] of forms) {
    it(form, () => {
      const [secret, token] = [form.includes('"pwd"') ? `a${opaqueValue()}Xpwd7` : opaqueValue(), ghToken()];
      const raw = make(secret, token);
      const { text } = answer(raw);
      assert.equal(text.replace(/#\d+»/g, '#n»'), raw.replace(secret, markerText('assignment', 1)).replace(token, markerText('github-token', 1)).replace(/#\d+»/g, '#n»'),
        'only the two values change');
    });
  }

  it('a pair does not end the second scan early: a short password masked before stays masked', () => {
    const [secret, short] = [opaqueValue(), `p4${crypto.randomBytes(3).toString('hex')}`];
    for (const pair of [{ key: 'API_KEY', value: secret }, { Variable_name: 'API_KEY', Value: secret }]) {
      const { text } = answer(J([pair, { env: `DB_PASSWORD=${short}\nX=1234567` }]));
      assert.ok(!text.includes(secret) && !text.includes(short), text);
      JSON.parse(text);
    }
  });

  it('a value with escapes or a partly masked value is masked whole; the JSON stays valid', () => {
    const [secret, token] = [`${opaqueValue()}/a+b=`, ghToken()];
    const escaped = `[{"key":"API_KEY","value":"${secret.replace('/', '\\/')}"},{"Variable_name":"TOKEN","Value":"v1.${secret};${token}"}]`;
    const { text } = answer(escaped);
    assert.ok(!text.includes(secret.slice(0, 24)) && !text.includes(token), text);
    assert.deepEqual(JSON.parse(text).map((row: Row) => /^«redacted:[^»]*»$/.test(row.value ?? row.Value)), [true, true]);
  });

  it('a row in which another masked value takes the escape of a quote with it: its pair is still found', () => {
    const [secret, other] = [opaqueValue(), opaqueValue()];
    const { text } = answer(`${J({ about: `secret: ${other}"x"`, name: 'API_KEY', setting: secret })}\n${J({ name: 'a', setting: 'b' })}`);
    assert.ok(!text.includes(secret) && !text.includes(other), text);
  });

  it('ordinary pairs stay readable, also beside a masked token', () => {
    const pairs = [['color', 'blue'], ['theme', 'solarized-dark-v2-2026'], ['site_url', 'https://app.example.com/v2/home'], ['build_sha', opaqueValue()],
      ['max_tokens', '1234567890123456789'], ['password_reset_url', 'https://app.example.com/reset?id=1'], ['API_KEY', 'your-api-key-here'], ['API_KEY', '${API_KEY}'],
      ['token', 'changeme'], ['password_policy', 'at least 12 characters, 1 digit'], ['key', opaqueValue()]];
    const token = ghToken();
    for (const [name, value] of [['key', 'value'], ['Variable_name', 'Value'], ['name', 'setting']]) {
      const raw = J([...pairs.map(([k, v]) => ({ [name]: k, [value]: v })), { note: token }]);
      assert.equal(answer(raw).text, raw.replace(token, markerText('github-token', 1)), name);
    }
    const arrays = J([...pairs, ['note', token]]);
    assert.equal(answer(arrays).text, arrays.replace(token, markerText('github-token', 1)));
  });

  it('only a database client\'s result is read this way: other commands are judged as before', () => {
    const raw = J([{ key: 'API_KEY', value: opaqueValue() }]);
    assert.equal(answer(raw, 'cat settings.json').text, raw);
  });

  it('4 MiB of rows, brackets, quotes or escapes is checked within the deadline', () => {
    const size = 4 * 1024 * 1024 - 10;
    const fill = (unit: string) => unit.repeat(Math.floor(size / unit.length));
    const inputs = [`[${fill('{"key":"color","value":"blue"},')}1]`, `[${fill('["color","blue"],')}1]`, fill('{"key":'), fill('['), fill('"'), fill('\\"'), fill('"a\\'), `"${fill('\\n')}"`];
    for (const text of inputs) assert.ok(!answer(text).codes.includes('deadline'), text.slice(0, 20));
  });

  /** A JSON column in a JSON column …; its escapes grow by a fixed number of characters for each level. */
  const nestedColumns = (size: number) => {
    for (let text = '[{"k":"color","v":"blue"}]'; ;) {
      const next = `["${text.replaceAll('\\', '\\u005c').replaceAll('"', '\\u0022')}\\""]`;
      if (next.length > size) return text;
      text = next;
    }
  };

  it('a crafted table cell cannot hide the result or fill the memory: the shipped hook in 384 MB of heap', () => {
    const size = 4 * 1024 * 1024 - 10;
    const fill = (unit: string) => unit.repeat(Math.floor(size / unit.length));
    const inputs = { 'columns in columns, 1.5 MB': nestedColumns(1.5 * 1024 * 1024), 'columns in columns, 4 MB': nestedColumns(size), 'escapes that JSON does not have': `[${fill('"\\x",')}1]`,
      'the same in lists': fill('["\\x",'), 'strings cut after a backslash': fill('["\\\n'), 'open lists': fill('['), 'open objects': fill('{'), 'a column of quotes': `["${fill('\\"').slice(0, -10)}"]`,
      'a long name, then colons': `{"\\n${'x'.repeat(size / 2)}"${':'.repeat(size / 2 - 10)}`, 'a long name, then strings': `{"\\n${'x'.repeat(size / 2)}":${'"a"'.repeat(size / 6 - 10)}` };
    for (const [name, result] of Object.entries(inputs)) {
      const base = recorded('agy', 'read_file', 'x');
      const input = J({ ...base, result, toolCall: { ...base.toolCall, name: 'run_command', args: { CommandLine: 'psql -c x' } } });
      const { status, stdout } = spawnSync(process.execPath, ['--max-old-space-size=384', path.join(BUNDLE, 'native-hook.js'), '--harness', 'agy', '--home', h.home],
        { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      assert.deepEqual([status, stdout.slice(0, 200)], [0, ALLOW_TOKEN], name);
    }
  });

  it('columns in columns are read five deep; below that the result is still answered, and a token in it masked', () => {
    const [secret, token] = [opaqueValue(), ghToken()];
    const held = (levels: number) => Array.from({ length: levels }).reduce((inner: string) => J([{ j: inner }]), J([{ key: 'API_KEY', value: secret }, { note: token }]));
    for (const [levels, shown] of [[0, false], [5, false], [9, true]] as [number, boolean][]) {
      const { text, codes } = answer(held(levels));
      assert.deepEqual([text.includes(secret), text.includes(token), codes], [shown, false, ['model_secret_redacted']], `${levels} levels`);
    }
  });

  it('the deadline counts while pairs are read: the result is withheld, never shown half read', () => {
    const base = recorded('agy', 'read_file', 'x');
    const result = J([...Array.from({ length: 50_000 }, () => ['a', 'b']), ['API_KEY', opaqueValue()]]);
    const deps = createNativeHookDeps({ harness: 'agy', home: h.home });
    let now = 0;
    const slow = { ...deps, clock: () => { now += 100; return now; } };
    const stdout = runNativeHook(J({ ...base, result, toolCall: { ...base.toolCall, name: 'run_command', args: { CommandLine: 'psql -c x' } } }), slow);
    assert.deepEqual(JSON.parse(stdout.slice(ALLOW_TOKEN.length)), { overwrite_result: withheldText('deadline') });
  });

  it('a name or value with escapes, valid or not, is read as before', () => {
    const [secret, token] = [opaqueValue(), ghToken()];
    for (const [name, value] of [['API\\u005fKEY', secret], ['API_KEY', `${secret}\\/x`], ['API_KEY', `${secret}\\x`], ['API_KEY', `${secret}\\u00`]]) {
      const { text } = answer(`{"note":"${token}"}\n{"Variable_name":"${name}","Value":"${value}"}`);
      assert.ok(!text.includes(secret), `${name} ${value.slice(secret.length)}`);
    }
  });
});
