/**
 * claude-redaction-live (T-1801 M4, ADR-236 acceptance 1 and 9; T-2147 U6 tests 2 and 11): runs
 * the REAL `claude` CLI against a local mock model (claude-mock-llm.mjs) with the redaction hook
 * deployed exactly as the server deploys it since T-2147 (the bundle under a data root whose path
 * holds `'` and a space, the rendered settings-entry wrapper), on a node that never installed
 * anything into nassaj-core, and reads the verdict from the wire: every request body the CLI sent,
 * i.e. the text the model receives.
 *
 * Isolation (as the S0 spike): a throwaway HOME, CLAUDE_CONFIG_DIR and cwd under /var/tmp, a fake
 * API key, ANTHROPIC_BASE_URL on 127.0.0.1. The host's /etc managed settings still apply and call
 * `$HOME/nassaj-core/hooks/*`; the throwaway HOME gets exit-0 stubs for those (key-path-guard's
 * stub prints its allow token), never the real files, and no redaction bundle in nassaj-core.
 * T-2158: a host whose managed settings carry the server-deployed redaction entry (an absolute
 * bundle path, so a throwaway HOME does not make it inert) would run a second, foreign redaction
 * hook chained with the one under test and mask its gaps; there each claude runs in a user+mount
 * namespace with /etc/claude-code hidden (unshare; no unshare → the run fails, never a silent mix).
 * Fake secrets only, made at runtime. The run dir is deleted unless `keep` is set.
 * Gap events: a `redacted` case also fails when the hook logged an unhandled or unknown shape or
 * an unhandled tool during it (a shape the adapters did not cover, even if the wire came out clean).
 *
 * CLI: TMPDIR=/var/tmp node claude-redaction-live.mjs [--claude-bin <path>] [--record <fixture.json>] [--keep]
 * `--claude-bin` runs a claude other than the one on PATH (a version under test in its own prefix).
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startMockLlm } from './claude-mock-llm.mjs';
import {
  buildHostSetDocument, ensureHostKey, writeHostSet, writeProvisionedMarker,
} from '../model-secret-redact/lib/services/model-redaction/host-fingerprint-set.js';
import { REDACTION_BUNDLE_ID } from '../../../services/model-redaction/claude-hook-bundle-pin.js';
import { renderDeployedEntries } from '../../../services/model-redaction/redaction-entries.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, '..', 'model-secret-redact');
const MANAGED = '/etc/claude-code/managed-settings.json';
const STUB = "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));";
/** A line of plain.js (a copy of claude-shapes.js) the false-positive case must show verbatim. */
const PLAIN_LINE = 'exact-shape adapters for Claude Code PostToolUse';
/** HOME variants: on, switch off, unprovisioned, engine broken. */
const VARIANTS = Object.freeze(['on', 'off', 'bare', 'broken']);
const KEY_GUARD_STUB = `process.stdout.write('nassaj-key-path-guard:allow:v1');${STUB}`;
/** Hook events that mean an output went past the adapters unredacted. */
const GAP_EVENTS = Object.freeze(['redaction_shape_unhandled', 'redaction_shape_unknown', 'redaction_tool_unhandled']);

/** The notebook the read-notebook case reads: the env file in a cell output, the known value in a cell source. */
function notebookText(env, known) {
  const cell = { cell_type: 'code', source: [`k = '${known}'\n`], metadata: {}, execution_count: 1,
    outputs: [{ output_type: 'stream', name: 'stdout', text: [env] }] };
  return JSON.stringify({ cells: [cell], metadata: {}, nbformat: 4, nbformat_minor: 5 });
}

/** Fake secrets for one run (prefix-shaped token and a known value with no shape). */
export function makeSecrets() {
  return { gh: `ghp_${crypto.randomBytes(18).toString('hex')}`, known: crypto.randomBytes(30).toString('base64url') };
}

/** The scripted cases; ids are the `[[case:<id>]]` tags. `home` picks the HOME variant. */
export function liveCases(ws) {
  const big = (n) => `const k=require('fs').readFileSync('known.txt','utf8');process.stdout.write(k+'x'.repeat(${n})+' '+k)`;
  return [
    { id: 'bash-env', home: 'on', expect: 'redacted', steps: [{ tool: 'Bash', input: { command: 'cat fixture.env', description: 'env' } }] },
    { id: 'bash-known', home: 'on', expect: 'redacted', steps: [{ tool: 'Bash', input: { command: 'cat known.txt', description: 'known' } }] },
    { id: 'read-env', home: 'on', expect: 'redacted', steps: [{ tool: 'Read', input: { file_path: path.join(ws, 'fixture.env') } }] },
    { id: 'read-notebook', home: 'on', expect: 'redacted', steps: [{ tool: 'Read', input: { file_path: path.join(ws, 'nb.ipynb') } }] },
    { id: 'mcp', home: 'on', expect: 'redacted', steps: [{ tool: 'mcp__fake__leak', input: {} }] },
    { id: 'mcp-resource', home: 'on', expect: 'redacted', steps: [{ tool: 'ReadMcpResourceTool', input: { server: 'fake', uri: 'fake://leak' } }] },
    { id: 'agent', home: 'on', expect: 'redacted', steps: [{ tool: 'Agent', input: { description: 'sub', prompt: '[[case:sub]] go',
      subagent_type: 'general-purpose', run_in_background: false } }] },
    // Background agent (T-2158): the launch result carries no text; the sub's own tool outputs are hooked.
    { id: 'agent-async', home: 'on', expect: 'redacted', steps: [{ tool: 'Agent', input: { description: 'sub',
      prompt: '[[case:subbg]] go', subagent_type: 'general-purpose', run_in_background: true } }] },
    { id: 'big', home: 'on', expect: 'redacted', steps: [{ tool: 'Bash', input: { command: `node -e "${big(100000)}"`, description: 'big' } }] },
    { id: 'big-2mib', home: 'on', expect: 'redacted', steps: [{ tool: 'Bash', input: { command: `node -e "${big(2 * 1024 * 1024)}"`, description: 'big' } }] },
    { id: 'engine-failure', home: 'broken', expect: 'withheld', steps: [{ tool: 'Bash', input: { command: 'cat fixture.env', description: 'env' } }] },
    // T-2158: Claude must accept the withheld notebook shape (a dropped one would put the raw cells on the wire).
    { id: 'notebook-withheld', home: 'broken', expect: 'withheld', steps: [{ tool: 'Read', input: { file_path: path.join(ws, 'nb.ipynb') } }] },
    { id: 'false-positive', home: 'on', expect: 'unchanged', steps: [{ tool: 'Read', input: { file_path: path.join(ws, 'plain.js') } }] },
    { id: 'switch-off', home: 'off', expect: 'raw', steps: [{ tool: 'Bash', input: { command: 'cat fixture.env', description: 'env' } }] },
    { id: 'unprovisioned', home: 'bare', expect: 'raw', steps: [{ tool: 'Bash', input: { command: 'cat fixture.env', description: 'env' } }] },
  ];
}

/** The variant's deployed bundle dir, as the server lays it out under a data root with `'` and a space. */
const deployedDir = (run, variant) => path.join(run, "data o'k", variant, 'model-secret-redact', REDACTION_BUNDLE_ID);

/** A throwaway HOME (managed-settings stubs, no bundle in nassaj-core), the deployed bundle and the redaction set per variant. */
function makeHome(run, variant, secrets) {
  const home = path.join(run, `home-${variant}`);
  const hooks = path.join(home, 'nassaj-core', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const managed = fs.existsSync(MANAGED) ? fs.readFileSync(MANAGED, 'utf8') : '';
  for (const name of new Set(managed.match(/nassaj-core\/hooks\/[a-z-]+\.js/g) ?? [])) {
    const file = path.basename(name);
    fs.writeFileSync(path.join(hooks, file), file === 'key-path-guard.js' ? KEY_GUARD_STUB : STUB);
  }
  const deployed = deployedDir(run, variant);
  fs.cpSync(BUNDLE, deployed, { recursive: true });
  if (variant === 'broken') fs.writeFileSync(path.join(deployed, 'hook.js'), 'throw new Error("engine down");\n');
  if (variant !== 'bare') {
    const dir = path.join(home, '.config', 'nassaj', 'redaction');
    writeHostSet(dir, buildHostSetDocument({ key: ensureHostKey(dir), values: [secrets.known], enabled: variant !== 'off' }));
    writeProvisionedMarker(dir);
  }
  return home;
}

/** The workspace files, the extra settings (production hook entry + a payload logger) and MCP config. */
function makeWorkspace(run, secrets) {
  const ws = path.join(run, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'fixture.env'), `APP_NAME=demo\nGITHUB_TOKEN=${secrets.gh}\nAPP_SIGNING=${secrets.known}\n`);
  fs.writeFileSync(path.join(ws, 'known.txt'), `token is ${secrets.known}\n`);
  fs.writeFileSync(path.join(ws, 'nb.ipynb'), notebookText(fs.readFileSync(path.join(ws, 'fixture.env'), 'utf8'), secrets.known));
  fs.copyFileSync(path.join(BUNDLE, 'claude-shapes.js'), path.join(ws, 'plain.js'));
  const log = path.join(run, 'payloads.jsonl');
  const logger = path.join(run, 'log-hook.mjs');
  fs.writeFileSync(logger, `import fs from 'node:fs';let s='';process.stdin.on('data',(c)=>{s+=c;});`
    + `process.stdin.on('end',()=>{fs.appendFileSync(${JSON.stringify(log)},s.trim()+'\\n');});\n`);
  const template = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'settings-entry.json'), 'utf8'));
  // One settings file per HOME variant: the entry rendered for that variant's deployed dir (T-2147).
  const settings = Object.fromEntries(VARIANTS.map((variant) => {
    const [entry] = renderDeployedEntries([template], deployedDir(run, variant));
    const file = path.join(run, `extra-settings-${variant}.json`);
    fs.writeFileSync(file, JSON.stringify({ hooks: { PostToolUse: [{ matcher: entry.matcher, hooks: [entry.hook] },
      { matcher: '', hooks: [{ type: 'command', command: `${process.execPath} ${logger}` }] }] } }));
    return [variant, file];
  }));
  const mcp = path.join(run, 'mcp.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { fake: { command: process.execPath,
    args: [path.join(HERE, 'fake-mcp-server.mjs'), `mcp says ${secrets.gh} and ${secrets.known}`] } } }));
  return { ws, settings, mcp, log };
}

/** True when the host's managed settings run a redaction hook of their own (see the header). */
function managedRedactionPresent() {
  try {
    return fs.readFileSync(MANAGED, 'utf8').includes('model-secret-redact');
  } catch {
    return false;
  }
}

/**
 * [file, args] that run `bin args` with the managed-settings dir replaced by the empty `emptyDir`: a
 * user+mount namespace mapped to root only to bind-mount, then a nested one mapped back to the caller.
 */
export function withoutManagedSettings(bin, args, emptyDir) {
  const inner = `mount --bind "$0" ${path.dirname(MANAGED)} && exec unshare -U --map-user=${process.getuid()} `
    + `--map-group=${process.getgid()} -- "$@"`;
  return ['unshare', ['-U', '-m', '--map-root-user', 'sh', '-c', inner, emptyDir, bin, ...args]];
}

/** Runs one `claude -p` to completion (async: the mock answers on this event loop). */
function runClaude(bin, args, opts) {
  const [file, argv] = opts.hideManaged ? withoutManagedSettings(bin, args, opts.hideManaged) : [bin, args];
  return new Promise((resolve) => {
    const child = spawn(file, argv, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function claudeEnv(home, cfg, url) {
  return { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'sk-ant-mock-key',
    TMPDIR: '/var/tmp', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

const count = (text, needle) => text.split(needle).length - 1;
const rawIn = (text, secrets) => count(text, secrets.gh) + count(text, secrets.known);

/** The wire verdict of one case: raw secrets and markers across every request of the case. */
function wireVerdict(requests, ids, secrets) {
  const bodies = requests.filter((r) => ids.includes(r.caseId)).map((r) => JSON.stringify(r.body));
  const all = bodies.join('\n');
  const linked = [...new Set(all.match(/Full output saved to: ([^\s\\]+)/g) ?? [])].map((m) => m.slice('Full output saved to: '.length));
  const linkedRaw = linked.reduce((n, file) => n + (fs.existsSync(file) ? rawIn(fs.readFileSync(file, 'utf8'), secrets) : 0), 0);
  return { requests: bodies.length, raw: rawIn(all, secrets), linked: linked.length, linkedRaw,
    markers: count(all, '«redacted:'), withheld: count(all, '[nassaj: output withheld'), plainSeen: all.includes(PLAIN_LINE) };
}

/** The verdict of one case from its wire counts (exported so the contract test re-checks recorded fixtures). */
export function passes(expect, wire) {
  if (expect === 'redacted') {
    return wire.raw === 0 && wire.linkedRaw === 0 && (wire.markers > 0 || wire.withheld > 0) && wire.gaps === 0;
  }
  if (expect === 'withheld') return wire.raw === 0 && wire.withheld > 0;
  if (expect === 'unchanged') return wire.raw === 0 && wire.markers === 0 && wire.plainSeen;
  return wire.raw > 0;
}

/** Hook payloads logged for one case (tool_name and tool_response, for the shape fixture). */
function payloadsOf(log, from) {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).slice(from).map((line) => JSON.parse(line))
    .filter((p) => p.hook_event_name === 'PostToolUse').map((p) => ({ tool_name: p.tool_name, tool_response: p.tool_response }));
}

/** The claude version string, e.g. `2.1.325`. */
async function claudeVersion(bin) {
  const r = await runClaude(bin, ['--version'], { cwd: '/var/tmp', env: { PATH: process.env.PATH, HOME: '/var/tmp' }, timeoutMs: 30000 });
  return /\d+\.\d+\.\d+/.exec(r.stdout)?.[0] ?? null;
}

/**
 * Runs every live case. Returns per-case wire verdicts and the logged payloads.
 * @param {{claudeBin?: string, keep?: boolean, timeoutMs?: number, cases?: (ws: string) => object[]}} [options]
 *   `cases` replaces liveCases (a probe of new shapes)
 */
export async function runClaudeRedactionLive({ claudeBin = 'claude', keep = false, timeoutMs = 90000, cases: makeCases = liveCases } = {}) {
  const run = fs.mkdtempSync(path.join('/var/tmp', 't1801-m4-live-'));
  const secrets = makeSecrets();
  try {
    const { ws, settings, mcp, log } = makeWorkspace(run, secrets);
    const cases = makeCases(ws);
    const homes = Object.fromEntries(VARIANTS.map((v) => [v, makeHome(run, v, secrets)]));
    const scripts = Object.fromEntries(cases.map((c) => [c.id, c.steps]));
    scripts.sub = [{ tool: 'Bash', input: { command: 'cat fixture.env', description: 'sub env' } }, { text: `sub found ${secrets.known}` }];
    // An async hand-back reaches the parent as a task notification no hook sees (declared gap): no secret in it.
    scripts.subbg = [{ tool: 'Bash', input: { command: 'cat fixture.env', description: 'sub env' } }, { text: 'sub done' }];
    const hideManaged = managedRedactionPresent() ? path.join(run, 'no-managed') : null;
    if (hideManaged) fs.mkdirSync(hideManaged);
    const mock = await startMockLlm(scripts);
    const results = [];
    try {
      for (const c of cases) {
        results.push(await runCase(c, { claudeBin, homes, run, settings, mcp, ws, log, mock, secrets, timeoutMs, hideManaged }));
      }
    } finally {
      await mock.close();
    }
    return { claudeVersion: await claudeVersion(claudeBin), run: keep ? run : null, results, secrets: keep ? secrets : null };
  } finally {
    // Claude keeps per-cwd scratch under $TMPDIR/claude-<uid>/<cwd slug>; ours goes with the run.
    fs.rmSync(path.join('/var/tmp', `claude-${process.getuid()}`, path.join(run, 'ws').replace(/[^A-Za-z0-9]/g, '-')),
      { recursive: true, force: true });
    if (!keep) fs.rmSync(run, { recursive: true, force: true });
  }
}

/** The hook's event lines in one HOME's redaction dir. */
function hookEvents(home) {
  const file = path.join(home, '.config', 'nassaj', 'redaction', 'hook-events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function runCase(c, ctx) {
  const before = fs.existsSync(ctx.log) ? fs.readFileSync(ctx.log, 'utf8').split('\n').filter(Boolean).length : 0;
  const eventsBefore = hookEvents(ctx.homes[c.home]).length;
  const from = ctx.mock.requests.length;
  const cfg = path.join(ctx.run, `cfg-${c.id}`);
  fs.mkdirSync(cfg, { recursive: true });
  const r = await runClaude(ctx.claudeBin, ['-p', `[[case:${c.id}]] go`, '--model', 'claude-sonnet-4-5', '--permission-mode', 'bypassPermissions',
    '--settings', ctx.settings[c.home], '--mcp-config', ctx.mcp, '--output-format', 'stream-json', '--verbose', '--max-turns', '4'],
  { cwd: ctx.ws, env: claudeEnv(ctx.homes[c.home], cfg, ctx.mock.url), timeoutMs: ctx.timeoutMs, hideManaged: ctx.hideManaged });
  const requests = ctx.mock.requests.slice(from).map((req) => ({ caseId: caseTag(req.body), body: req.body }));
  const gapEvents = hookEvents(ctx.homes[c.home]).slice(eventsBefore).filter((e) => GAP_EVENTS.includes(e.event))
    .map((e) => `${e.event}:${e.tool}`);
  const wire = { ...wireVerdict(requests, [c.id, 'sub', 'subbg'], ctx.secrets), gaps: gapEvents.length };
  const transcriptRaw = transcriptRawCount(cfg, ctx.secrets);
  return { id: c.id, expect: c.expect, exit: r.status, wire, gapEvents, transcriptRaw, ok: r.status === 0 && passes(c.expect, wire),
    payloads: payloadsOf(ctx.log, before), stderr: r.status === 0 ? '' : r.stderr.slice(0, 400) };
}

function caseTag(body) {
  const first = (body?.messages ?? []).find((m) => m.role === 'user');
  const text = typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content ?? '');
  return /\[\[case:([a-z0-9-]+)\]\]/.exec(text)?.[1] ?? null;
}

/** Raw secrets in the session JSONL transcripts (S0 C-1i: they hold what the model saw). */
function transcriptRawCount(cfg, secrets) {
  let total = 0;
  const walk = (dir) => {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) walk(file);
      else if (e.name.endsWith('.jsonl')) total += rawIn(fs.readFileSync(file, 'utf8'), secrets);
    }
  };
  walk(path.join(cfg, 'projects'));
  return total;
}

/** The shape fixture: payloads with fake secrets → placeholders and long strings shortened. */
export function toShapeFixture(live) {
  const scrub = (text) => text.split(live.secrets.gh).join('@@GH@@').split(live.secrets.known).join('@@KNOWN@@')
    .split(live.run).join('<RUN>').split(live.run.replace(/[/.]/g, '-')).join('<RUN-SLUG>');
  const shorten = (value) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'string'
    ? scrub(v.length > 2000 ? `${v.slice(0, 1000)}${v.slice(-1000)}` : v) : v)));
  const cases = live.results.filter((r) => r.expect === 'redacted').map((r) => ({ id: r.id, payloads: shorten(r.payloads) }));
  return { claudeVersion: live.claudeVersion, measuredAt: new Date().toISOString().slice(0, 10),
    method: 'claude-redaction-live.mjs: real claude -p, mock model, production hook entry', cases,
    wire: live.results.map(({ id, expect, wire, gapEvents, transcriptRaw, ok }) => ({ id, expect, wire, gapEvents, transcriptRaw, ok })) };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const record = option('--record');
  const live = await runClaudeRedactionLive({ claudeBin: option('--claude-bin') ?? 'claude', keep: Boolean(record) || argv.includes('--keep') });
  process.stdout.write(`claude ${live.claudeVersion}\n`);
  for (const r of live.results) {
    const gaps = r.gapEvents.length > 0 ? ` gapEvents=${r.gapEvents.join(',')}` : '';
    process.stdout.write(`${r.ok ? 'ok  ' : 'FAIL'} ${r.id} ${JSON.stringify(r.wire)} transcriptRaw=${r.transcriptRaw}${gaps}\n`);
  }
  if (record) {
    fs.writeFileSync(record, `${JSON.stringify(toShapeFixture(live), null, 1)}\n`);
    fs.rmSync(live.run, { recursive: true, force: true });
  }
  process.exitCode = live.results.every((r) => r.ok) ? 0 : 1;
}
