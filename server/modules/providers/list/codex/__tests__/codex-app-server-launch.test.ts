/**
 * B-2038 stage 3, reviewer condition I-2 — the App Server child of a run is
 * launched exactly as `codex exec` is for the same run:
 *
 *   mode × CODEX_ALLOW_FULL_ACCESS × CODEX_WORKSPACE_NETWORK × local/cloud
 *
 * For every row the INSTALLED @openai/codex-sdk is run against a recorder binary
 * (it writes its argv and env and exits), and compared with what the App Server
 * transport builds: the same `--config` lines in the same order (mcp_servers={},
 * developer_instructions, multi-agent keys, docs roots, local overrides, effort,
 * network, web search, approval policy), the same sandbox / model / cwd as thread
 * params, the same env plus only the remote-control lever, and the B-395 tag.
 * Also: the remote-control read rule (r7 §3, four cases) and the hook-trust rule.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { Codex } from '@openai/codex-sdk';

// eslint-disable-next-line boundaries/no-unknown -- the B-395 tag name the run env carries.
import { PROCESS_TAG_ENV_VAR } from '@/services/session-process-monitor.js';
import { codexLocalConfig } from '@/services/isolation/apply-codex-local-engine-env.js';

import {
  CODEX_REMOTE_CONTROL_LEVER,
  codexAppServerArgs,
  codexAppServerEnv,
  codexAppServerInput,
  codexHookTrustProblem,
  codexThreadParams,
  remoteControlVerdict,
} from '../codex-app-server-launch.js';
import { codexEffectivePermissionMode, codexRelayServerName, composeCodexLaunchConfig, composeCodexRelayThreadConfig } from '../codex-launch-config.js';
import { codexMultiAgentConfig } from '../codex-multi-agent.js';

// eslint-disable-next-line boundaries/no-unknown -- the run's own mappers, as queryCodex calls them.
const { mapPermissionModeToCodexOptions, resolveCodexNetworkAccess, resolveCodexDocsWritableRoots } = await import('@/openai-codex.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b2038-launch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const RECORDER = path.join(root, 'recorder');
fs.writeFileSync(RECORDER, `#!${process.execPath}\nrequire('fs').writeFileSync(process.env.RECORD_FILE, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n`, { mode: 0o755 });

const MODES = ['default', 'acceptEdits', 'bypassPermissions'] as const;
const FLAGS = [undefined, 'true'] as const;
const ENGINES = ['cloud', 'local'] as const;
const LOCAL = codexLocalConfig({ connectOrigin: 'http://127.0.0.1:18080', contextWindow: 32768 } as never);

/** The run's options as queryCodexOwned builds them for one row. */
function runFor(mode: string, fullAccess: string | undefined, network: string | undefined, engine: string) {
  const env = { ...(fullAccess ? { CODEX_ALLOW_FULL_ACCESS: fullAccess } : {}), ...(network ? { CODEX_WORKSPACE_NETWORK: network } : {}) };
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(mode, env);
  const networkAccessEnabled = sandboxMode === 'workspace-write' ? resolveCodexNetworkAccess({}, env) : undefined;
  const config = composeCodexLaunchConfig({
    multiAgentConfig: codexMultiAgentConfig(null, true),
    developerInstructions: 'Nassaj runtime "quoted" line\nsecond line',
    sandboxMode,
    docsWritableRoots: sandboxMode === 'workspace-write' ? resolveCodexDocsWritableRoots(root) : [],
    localConfig: engine === 'local' ? LOCAL : null,
  });
  const threadOptions = {
    workingDirectory: root, skipGitRepoCheck: true, sandboxMode, approvalPolicy,
    model: engine === 'local' ? 'nassaj_local/gpt-oss-20b' : 'gpt-6.1-sol', webSearchEnabled: false, webSearchMode: 'disabled',
    ...(networkAccessEnabled === true ? { networkAccessEnabled: true } : {}), modelReasoningEffort: 'high',
  };
  const runEnv = { PATH: '/usr/bin:/bin', HOME: root, CODEX_HOME: path.join(root, '.codex'), [PROCESS_TAG_ENV_VAR]: 'pe-row' };
  return { config, threadOptions, runEnv };
}

/** What the installed SDK actually spawns for this run (argv and env). */
async function sdkLaunch(run: ReturnType<typeof runFor>, resumeId: string | null) {
  const record = path.join(root, `record-${Math.random().toString(16).slice(2)}.json`);
  const codex = new Codex({ codexPathOverride: RECORDER, env: { ...run.runEnv, RECORD_FILE: record }, config: run.config });
  const thread = resumeId ? codex.resumeThread(resumeId, run.threadOptions) : codex.startThread(run.threadOptions);
  for await (const event of (await thread.runStreamed('hello')).events) void event;
  const recorded = JSON.parse(fs.readFileSync(record, 'utf8')) as { argv: string[]; env: Record<string, string> };
  delete recorded.env.RECORD_FILE;
  return recorded;
}

const valuesAfter = (argv: string[], flag: string) => argv.flatMap((arg, index) => (arg === flag ? [argv[index + 1]] : []));

describe('I-2: the App Server child is launched as `codex exec` is', () => {
  for (const mode of MODES) for (const full of FLAGS) for (const net of FLAGS) for (const engine of ENGINES) {
    it(`${mode} · full-access=${full ?? 'unset'} · network=${net ?? 'unset'} · ${engine}`, async () => {
      const run = runFor(mode, full, net, engine);
      const resumeId = engine === 'local' ? '01000000-0000-7000-8000-000000000001' : null;
      const sdk = await sdkLaunch(run, resumeId);
      const argv = codexAppServerArgs(run.config, run.threadOptions);
      const params = codexThreadParams(run.threadOptions, resumeId);
      assert.deepEqual(valuesAfter(argv, '--config'), valuesAfter(sdk.argv, '--config'), 'the same config lines, in order');
      assert.ok(valuesAfter(argv, '--config').includes('mcp_servers={}'));
      assert.deepEqual([params.sandbox, params.model, params.cwd],
        [valuesAfter(sdk.argv, '--sandbox')[0], valuesAfter(sdk.argv, '--model')[0], valuesAfter(sdk.argv, '--cd')[0]]);
      assert.equal(params.approvalPolicy, run.threadOptions.approvalPolicy, 'the mapped approval policy, unchanged');
      assert.equal(params.threadId ?? null, resumeId);
      assert.equal('config' in params, false, 'nothing is added to the thread unless the run has the relay');
      const { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: originator, ...sdkEnv } = sdk.env;
      assert.equal(originator, 'codex_sdk_ts', 'the only env key the SDK adds itself');
      assert.deepEqual(codexAppServerEnv(run.runEnv), { ...sdkEnv, ...CODEX_REMOTE_CONTROL_LEVER });
      assert.equal(codexAppServerEnv(run.runEnv)[PROCESS_TAG_ENV_VAR], 'pe-row');
    });
  }
});

describe('entry rules', () => {
  it('r7 §3: remote control is off only on a disabled read or the managed -32600', () => {
    assert.equal(remoteControlVerdict({ status: 'disabled' }), 'disabled');
    assert.equal(remoteControlVerdict({ readErrorCode: -32600, allowRemoteControl: false }), 'disabled');
    assert.equal(remoteControlVerdict({ readErrorCode: -32603, allowRemoteControl: false }), 'refused', 'another read error, even after a disabled notification');
    assert.equal(remoteControlVerdict({ status: 'connecting' }), 'refused');
    assert.equal(remoteControlVerdict({ readErrorCode: -32600, allowRemoteControl: true }), 'refused');
  });

  it('I-1: every expected nassaj hook must be listed AND trusted by the run process', () => {
    const home = '/m/.codex';
    const hook = (key: string, trustStatus: string, command = 'x # nassaj-service-gate') => ({
      key, currentHash: `h-${key}`, trustStatus, enabled: true, sourcePath: `${home}/hooks.json`, command,
    });
    const list = (...hooks: object[]) => ({ data: [{ hooks }] });
    const expected = [{ key: 'a', hash: 'h-a' }];
    assert.equal(codexHookTrustProblem(list(hook('a', 'trusted')), home, expected), null);
    assert.match(codexHookTrustProblem(list(hook('a', 'untrusted')), home, expected) ?? '', /not trusted/u);
    assert.match(codexHookTrustProblem(list(hook('a', 'modified')), home, expected) ?? '', /not trusted/u);
    assert.match(codexHookTrustProblem(list(), home, expected) ?? '', /not loaded/u);
    assert.match(codexHookTrustProblem(list(hook('a', 'trusted'), hook('b', 'untrusted')), home, expected) ?? '', /\(b\)/u);
    assert.equal(codexHookTrustProblem(list(hook('b', 'untrusted', 'true # member-own')), home, []), null, 'a member hook is the member\'s');
  });

  it('ADR-134 A2: the thread config is exactly one server with exactly two tools; argv keeps mcp_servers={}', () => {
    const relay = { url: 'http://127.0.0.1:4100/mcp', token: 'nprt_x', toolNames: ['list_sessions', 'send_message'] };
    assert.deepEqual(composeCodexRelayThreadConfig(relay, codexRelayServerName(['private_one'])), { mcp_servers: { nassaj_relay: {
      url: relay.url, http_headers: { Authorization: 'Bearer nprt_x' }, enabled_tools: ['list_sessions', 'send_message'],
      default_tools_approval_mode: 'approve', startup_timeout_sec: 5, tool_timeout_sec: 30, required: false,
    } } });
    const { config, threadOptions } = runFor('default', undefined, undefined, 'cloud');
    const lines = valuesAfter(codexAppServerArgs(config, threadOptions), '--config').filter(line => line!.startsWith('mcp_servers'));
    assert.deepEqual(lines, ['mcp_servers={}']);
  });

  it('ADR-280 §5: the effective mode is read from the sandbox and approval values', () => {
    const mode = (name: string, full?: string) => {
      const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(name, full ? { CODEX_ALLOW_FULL_ACCESS: full } : {});
      return codexEffectivePermissionMode(sandboxMode, approvalPolicy);
    };
    assert.deepEqual(MODES.map(name => mode(name)), ['default', 'acceptEdits', 'acceptEdits'], 'without the flag bypass is capped');
    assert.deepEqual(MODES.map(name => mode(name, 'true')), ['default', 'bypassPermissions', 'bypassPermissions']);
    assert.equal(codexEffectivePermissionMode('read-only', 'never'), 'default');
  });

  it('input: text joins as the SDK prompt does; images are native local images', () => {
    assert.deepEqual(codexAppServerInput('hi'), [{ type: 'text', text: 'hi', text_elements: [] }]);
    assert.deepEqual(codexAppServerInput([{ type: 'text', text: 'a' }, { type: 'local_image', path: '/i.png' }, { type: 'text', text: 'b' }]),
      [{ type: 'text', text: 'a\n\nb', text_elements: [] }, { type: 'localImage', path: '/i.png' }]);
    assert.deepEqual(codexAppServerInput([{ type: 'text', text: '' }, { type: 'local_image', path: '/i.png' }]),
      [{ type: 'localImage', path: '/i.png' }], 'an image-only turn sends no empty prompt');
  });
});
