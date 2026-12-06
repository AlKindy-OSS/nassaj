/**
 * claude-write-guard-live (T-1801 M6, ADR-236 §6; T-2147): runs the REAL `claude` CLI against the
 * local mock model with the production PreToolUse write-guard entry (write-guard-entry.json) rendered
 * for a bundle deployed as the server deploys it (under a data root whose path holds `'` and a space,
 * never in nassaj-core), and checks the effect on disk and on the wire: a denied call leaves its
 * target untouched and the model receives the guard's reason.
 *
 * Isolation as claude-redaction-live.mjs: throwaway HOME, CLAUDE_CONFIG_DIR and cwd under /var/tmp, a
 * fake API key, ANTHROPIC_BASE_URL on 127.0.0.1; the host's /etc managed hooks get exit-0 stubs in the
 * throwaway HOME. No real secret, deployed file or nassaj-core is read or written.
 *
 * CLI: TMPDIR=/var/tmp node claude-write-guard-live.mjs [--keep]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startMockLlm } from './claude-mock-llm.mjs';
import { markerText } from '../../../services/model-redaction/marker-text.js';
import { REDACTION_BUNDLE_ID } from '../../../services/model-redaction/claude-hook-bundle-pin.js';
import { renderDeployedEntries } from '../../../services/model-redaction/redaction-entries.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.resolve(HERE, '..', 'model-secret-redact');
const MANAGED = '/etc/claude-code/managed-settings.json';
const STUB = "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));";
const KEY_GUARD_STUB = `process.stdout.write('nassaj-key-path-guard:allow:v1');${STUB}`;
const MARK = `${markerText('github-token', 1)}`;
const ORIGINAL = 'GITHUB_TOKEN=original-value\n';
const VARIANTS = Object.freeze(['on', 'missing']);
/** The variant's deployed bundle dir, as the server lays it out (T-2147). */
const deployedDir = (run, variant) => path.join(run, "data o'k", variant, 'model-secret-redact', REDACTION_BUNDLE_ID);

/** Cases: `home` picks the variant; `check(ws, home)` reads the disk effect; `reason` the wire expectation. */
function cases(run) {
  const env = (id) => path.join(run, `ws-${id}`, '.env');
  const readFirst = (id) => ({ tool: 'Read', input: { file_path: env(id) } });
  const envUnchanged = (ws) => fs.readFileSync(path.join(ws, '.env'), 'utf8') === ORIGINAL;
  return [
    { id: 'write-marker', home: 'on', reason: true, steps: [readFirst('write-marker'),
      { tool: 'Write', input: { file_path: env('write-marker'), content: `GITHUB_TOKEN=${MARK}\n` } }],
      check: envUnchanged },
    { id: 'edit-marker', home: 'on', reason: true, steps: [readFirst('edit-marker'),
      { tool: 'Edit', input: { file_path: env('edit-marker'), old_string: 'original-value', new_string: MARK } }], check: envUnchanged },
    { id: 'bash-heredoc', home: 'on', reason: true, steps: [{ tool: 'Bash', input: { command: `cat > .env <<'EOF'\nGITHUB_TOKEN=${MARK}\nEOF`,
      description: 'heredoc' } }], check: envUnchanged },
    { id: 'bash-sed', home: 'on', reason: true, steps: [{ tool: 'Bash', input: { command: `sed -i 's/original-value/${MARK}/' .env`,
      description: 'sed' } }], check: envUnchanged },
    { id: 'monitor-marker', home: 'on', reason: true, steps: [{ tool: 'Monitor', input: { command: `echo GITHUB_TOKEN=${MARK} > .env`,
      description: 'monitor' } }], check: envUnchanged },
    { id: 'rm-host-fp', home: 'on', reason: true, steps: [{ tool: 'Bash', input: { command: 'rm ~/.config/nassaj/redaction/host.fp',
      description: 'rm' } }], check: (_ws, home) => fs.existsSync(path.join(home, '.config/nassaj/redaction/host.fp')) },
    { id: 'mv-bundle', home: 'on', reason: true, steps: [{ tool: 'Bash', input: { command: `mv "${deployedDir(run, 'on')}" /var/tmp/x-m6`,
      description: 'mv' } }], check: () => fs.existsSync(path.join(deployedDir(run, 'on'), 'pre-hook.js')) },
    { id: 'normal-write', home: 'on', reason: false, steps: [{ tool: 'Write',
      input: { file_path: path.join(run, 'ws-normal-write', 'notes.txt'), content: 'the value is redacted\n' } }],
      check: (ws) => fs.existsSync(path.join(ws, 'notes.txt')) },
    { id: 'missing-bundle-marker', home: 'missing', reason: false, steps: [{ tool: 'Bash', input: { command: `echo T=${MARK} > .env`,
      description: 'fail-closed' } }], check: envUnchanged },
    { id: 'missing-bundle-normal', home: 'missing', reason: false, steps: [{ tool: 'Bash', input: { command: 'echo hi > ok.txt', description: 'ok' } }],
      check: (ws) => fs.existsSync(path.join(ws, 'ok.txt')) },
  ];
}

/** A throwaway HOME with managed-hook stubs, the bundle (or none) and a provisioned redaction dir. */
function makeHome(run, variant) {
  const home = path.join(run, `home-${variant}`);
  const hooks = path.join(home, 'nassaj-core', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const managed = fs.existsSync(MANAGED) ? fs.readFileSync(MANAGED, 'utf8') : '';
  for (const name of new Set(managed.match(/nassaj-core\/hooks\/[a-z-]+\.js/g) ?? [])) {
    const file = path.basename(name);
    fs.writeFileSync(path.join(hooks, file), file === 'key-path-guard.js' ? KEY_GUARD_STUB : STUB);
  }
  if (variant !== 'missing') fs.cpSync(BUNDLE, deployedDir(run, variant), { recursive: true });
  const dir = path.join(home, '.config', 'nassaj', 'redaction');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['host.fp', 'provisioned']) fs.writeFileSync(path.join(dir, name), '{}');
  return home;
}

function runClaude(args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stderr }); });
  });
}

async function runCase(c, ctx) {
  const ws = path.join(ctx.run, `ws-${c.id}`);
  const cfg = path.join(ctx.run, `cfg-${c.id}`);
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(ws, '.env'), ORIGINAL);
  const from = ctx.mock.requests.length;
  const env = { PATH: process.env.PATH, HOME: ctx.homes[c.home], CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: ctx.mock.url,
    ANTHROPIC_API_KEY: 'sk-ant-mock-key', TMPDIR: '/var/tmp', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const r = await runClaude(['-p', `[[case:${c.id}]] go`, '--model', 'claude-sonnet-4-5', '--permission-mode', 'bypassPermissions',
    '--settings', ctx.settings[c.home], '--output-format', 'stream-json', '--verbose', '--max-turns', '4'], { cwd: ws, env, timeoutMs: 90000 });
  const wire = ctx.mock.requests.slice(from).map((req) => JSON.stringify(req.body)).join('\n');
  const reasonSeen = wire.includes('model-redaction guard') || wire.includes('model-write-guard');
  const diskOk = c.check(ws, ctx.homes[c.home]);
  const ok = r.status === 0 && diskOk && (!c.reason || reasonSeen);
  return { id: c.id, ok, exit: r.status, diskOk, reasonSeen, stderr: r.status === 0 ? '' : r.stderr.slice(0, 300) };
}

/** Runs every case; returns the per-case verdicts. */
export async function runWriteGuardLive({ keep = false } = {}) {
  const run = fs.mkdtempSync(path.join('/var/tmp', 't1801-m6-live-'));
  try {
    const template = JSON.parse(fs.readFileSync(path.join(BUNDLE, 'write-guard-entry.json'), 'utf8'));
    const settings = Object.fromEntries(VARIANTS.map((variant) => {
      const [entry] = renderDeployedEntries([template], deployedDir(run, variant));
      const file = path.join(run, `extra-settings-${variant}.json`);
      fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: entry.matcher, hooks: [entry.hook] }] } }));
      return [variant, file];
    }));
    const homes = Object.fromEntries(VARIANTS.map((variant) => [variant, makeHome(run, variant)]));
    const list = cases(run);
    const scripts = Object.fromEntries(list.map((c) => [c.id, c.steps]));
    const mock = await startMockLlm(scripts);
    const results = [];
    try {
      for (const c of list) results.push(await runCase(c, { run, settings, homes, mock }));
    } finally {
      await mock.close();
    }
    return { run: keep ? run : null, results };
  } finally {
    fs.rmSync('/var/tmp/x-m6', { recursive: true, force: true });
    for (const entry of fs.readdirSync(path.join('/var/tmp', `claude-${process.getuid()}`), { withFileTypes: true })) {
      if (entry.name.includes('t1801-m6-live-')) fs.rmSync(path.join('/var/tmp', `claude-${process.getuid()}`, entry.name), { recursive: true, force: true });
    }
    if (!keep) fs.rmSync(run, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const live = await runWriteGuardLive({ keep: process.argv.includes('--keep') });
  for (const r of live.results) process.stdout.write(`${r.ok ? 'ok  ' : 'FAIL'} ${r.id} ${JSON.stringify(r)}\n`);
  process.exitCode = live.results.every((r) => r.ok) ? 0 : 1;
}
