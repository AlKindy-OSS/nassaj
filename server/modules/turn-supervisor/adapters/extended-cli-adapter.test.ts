// T-1873: harness CLIs resolve to sandbox stubs, never the host's installs.
import '../../../shared/__tests__/stub-harness-binaries.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { TurnAdapterRegistry } from './registry.js';
import {
  createExtendedCliAdapter, extendedCliAdapterInternals, isSpawnOnlyOpenCodeModel,
} from './extended-cli-adapter.js';
import type { EphemeralRoleHome, IsolatedCliProcessSpec } from './isolated-cli-cage.js';

const ROLE: EphemeralRoleHome = Object.freeze({
  id: 'role-test', directory: '/var/tmp/nassaj-turn-supervisor-roles/role-test',
  home: '/var/tmp/nassaj-turn-supervisor-roles/role-test/home',
  xdgConfig: '/var/tmp/nassaj-turn-supervisor-roles/role-test/config',
  xdgData: '/var/tmp/nassaj-turn-supervisor-roles/role-test/data',
  xdgState: '/var/tmp/nassaj-turn-supervisor-roles/role-test/state',
  xdgCache: '/var/tmp/nassaj-turn-supervisor-roles/role-test/cache',
  manifestPath: '/manifest',
});

const output = {
  opencode: `${JSON.stringify({ type: 'text', part: { type: 'text', text: 'opencode answer' } })}\n`,
} as const;

describe('extended CLI mechanical adapters', () => {
  for (const provider of ['opencode'] as const) {
    it(`${provider} pins, cages and capture-only executes`, async () => {
      let spec: IsolatedCliProcessSpec | undefined;
      let cleaned = false;
      const adapter = createExtendedCliAdapter(provider, {
        executableProbe: async () => true,
        versionProbe: async () => 'opencode v2.6.7',
        opencodeCapabilityProbe: async () => true,
        resolveEnv: () => ({ PROVIDER_SECRET: 'server-only' }),
        createRoleHome: async () => ROLE,
        cleanupRoleHome: async (role) => { assert.equal(role, ROLE); cleaned = true; },
        spawnCapture: async (input) => {
          spec = input;
          assert.equal(input.role, ROLE);
          return { code: 0, stdout: output[provider], stderr: '' };
        },
      });
      const registry = new TurnAdapterRegistry([adapter]);
      const probe = await registry.probe({ provider, userId: 7 });
      assert.equal(probe.available, true);
      assert.ok(probe.capability);
      const events: unknown[] = [];
      const result = await registry.invoke({
        capability: probe.capability!, model: 'pinned-model', prompt: 'user request',
        hiddenContext: ['private role'], persist: false, effects: [],
        writer: { capture(event) { events.push(event); } },
      });
      assert.equal(result.text, `${provider} answer`);
      assert.equal(cleaned, true);
      assert.equal(spec?.cwd, process.cwd());
      assert.equal(
        spec?.env.PROVIDER_SECRET,
        undefined,
        'the governed OpenCode launcher strips inherited secret-shaped variables',
      );
      assert.deepEqual(events, [{ type: 'text', text: `${provider} answer` }, { type: 'complete' }]);

      const args = spec?.args ?? [];
      assert.equal(args.some((arg) => ['--continue', '-c', '--resume', '-r', '--session', '--session-id'].includes(arg)), false);
      assert.ok(args.includes('--standalone')); assert.ok(args.includes('supervisor'));
      const config = JSON.parse(String(spec?.env.OPENCODE_CONFIG_CONTENT));
      assert.deepEqual(config.agents.supervisor.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
      assert.match(config.agents.supervisor.system, /private role/u);
      assert.equal(spec?.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    });
  }

  it('fails closed without a reported version or a successful prior probe', async () => {
    const common = {
      executableProbe: async () => true, versionProbe: async () => '',
      opencodeCapabilityProbe: async () => true, resolveEnv: () => ({}),
      createRoleHome: async () => ROLE, cleanupRoleHome: async () => {},
      spawnCapture: async () => ({ code: 0, stdout: 'answer', stderr: '' }),
    };
    const cell = createExtendedCliAdapter('opencode', common);
    assert.equal(await cell.probe({ provider: 'opencode', userId: 1 }), false);
    await assert.rejects(cell.invoke({
      provider: 'opencode', userId: 1, model: 'x', prompt: 'x', persist: false,
      writer: { capture() {} },
    }), /not pinned and probed/u);
  });

  it('ADR-152 A1 §3.5: with the default (gated) env an unlinked member\'s cell does not probe', async () => {
    for (const provider of ['opencode'] as const) {
      const options = {
        binary: '/fake/bin', executableProbe: async () => true,
        versionProbe: async () => 'opencode v2.6.7',
        opencodeCapabilityProbe: async () => true,
      };
      assert.equal(await createExtendedCliAdapter(provider, options).probe({ provider, userId: 1 }), false, provider);
      // Control: the same cell probes once an env resolves (the gate is the only difference).
      assert.equal(await createExtendedCliAdapter(provider, { ...options, resolveEnv: () => ({}) })
        .probe({ provider, userId: 1 }), true, `${provider} control`);
    }
  });

  it('requires a supported OpenCode release and a successful capability probe', async () => {
    const make = (versionProbe: () => Promise<string>, executableProbe = async () => true, capable = true) =>
      createExtendedCliAdapter('opencode', {
        binary: '/fake/opencode', executableProbe, versionProbe, opencodeCapabilityProbe: async () => capable,
        resolveEnv: () => ({}),
        createRoleHome: async () => ROLE, cleanupRoleHome: async () => {},
        spawnCapture: async () => ({ code: 0, stdout: 'answer', stderr: '' }),
      });
    for (const version of ['opencode v2.6.7', '2.0.0']) {
      assert.equal(await make(async () => version).probe({ provider: 'opencode', userId: 1 }), true, version);
    }
    for (const version of ['', '1.18.32', 'opencode v1.19.6', '3.0.0', 'usage 2.6.7']) {
      assert.equal(await make(async () => version).probe({ provider: 'opencode', userId: 1 }), false, version);
    }
    const missing = make(async () => 'opencode v2.6.7', async () => false);
    assert.equal(await missing.probe({ provider: 'opencode', userId: 1 }), false);
    const incapable = make(async () => 'opencode v2.6.7', async () => true, false);
    assert.equal(await incapable.probe({ provider: 'opencode', userId: 1 }), false, 'capability probe fails closed');
    await assert.rejects(incapable.invoke({
      provider: 'opencode', userId: 1, model: 'x', prompt: 'x', persist: false, writer: { capture() {} },
    }), /not pinned and probed/u);
  });

  it('opencode capability: the resolved supervisor agent must have every tool off and deny *', () => {
    const { opencodeAgentIsToolless, OPENCODE_RUN_FLAGS, opencodeSpec } = extendedCliAdapterInternals;
    const deny = { action: '*', resource: '*', effect: 'deny' };
    const allow = { ...deny, effect: 'allow' };
    const doc = (permissions: object[], id = 'supervisor') =>
      JSON.stringify([{ id, mode: 'primary', system: extendedCliAdapterInternals.ROLE_SYSTEM, permissions }]);
    assert.equal(opencodeAgentIsToolless(doc([allow, deny, { ...deny, action: 'browser' }])), true);
    assert.equal(opencodeAgentIsToolless(doc([deny, allow])), false);
    assert.equal(opencodeAgentIsToolless(doc([deny, { ...allow, action: 'read' }])), false);
    assert.equal(opencodeAgentIsToolless(doc([deny], 'other')), false);
    assert.equal(opencodeAgentIsToolless(doc([])), false);
    assert.equal(opencodeAgentIsToolless('no json at all'), false);
    const args = opencodeSpec({ binary: 'o', cwd: '/', env: {}, model: 'm', prompt: 'p', system: 's' }).args;
    for (const flag of OPENCODE_RUN_FLAGS) assert.ok(args.includes(flag), `cell uses ${flag}`);
    // B-1785: the prompt follows end-of-options, so `--version`/`-c` stay message text.
    assert.deepEqual(args.slice(-2), ['--', 'p']);
    const flagged = opencodeSpec({ binary: 'o', cwd: '/', env: {}, model: 'm', prompt: '--continue', system: 's' }).args;
    assert.deepEqual(flagged.slice(-2), ['--', '--continue']);
  });

  it('never falls back on effects, cancellation, launch failure, or empty response', async () => {
    const controller = new AbortController(); controller.abort();
    const adapter = createExtendedCliAdapter('opencode', {
      executableProbe: async () => true, versionProbe: async () => 'opencode v2.6.7',
      opencodeCapabilityProbe: async () => true, resolveEnv: () => ({}),
      createRoleHome: async () => ROLE, cleanupRoleHome: async () => {},
      spawnCapture: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    assert.equal(await adapter.probe({ provider: 'opencode', userId: 1 }), true);
    const base = { provider: 'opencode' as const, userId: 1, model: 'x', prompt: 'x', persist: false as const, writer: { capture() {} } };
    await assert.rejects(adapter.invoke({ ...base, effects: [{}] }), /deny effects/u);
    await assert.rejects(adapter.invoke({ ...base, signal: controller.signal }), /aborted before launch/u);
    await assert.rejects(adapter.invoke(base), /no final assistant/u);
  });

  /** An opencode cell under `env` that records whether it created a role home or spawned. */
  async function probedOpencodeCell(env: NodeJS.ProcessEnv, stderr = '', code = 0) {
    const seen = { spawned: false, roleCreated: false, model: '' };
    const adapter = createExtendedCliAdapter('opencode', {
      env, executableProbe: async () => true, versionProbe: async () => 'opencode v2.6.7',
      opencodeCapabilityProbe: async () => true,
      resolveEnv: () => ({}), turnSecrets: () => ['grantor-deepseek-key-0001'],
      createRoleHome: async () => { seen.roleCreated = true; return ROLE; }, cleanupRoleHome: async () => {},
      spawnCapture: async (input) => {
        seen.spawned = true;
        seen.model = input.args[input.args.indexOf('--model') + 1] ?? '';
        return { code, stdout: output.opencode, stderr };
      },
    });
    assert.equal(await adapter.probe({ provider: 'opencode', userId: 1 }), true);
    const invoke = (model: string) => adapter.invoke({
      provider: 'opencode', userId: 1, model, prompt: 'x', persist: false, writer: { capture() {} },
    });
    return { seen, invoke };
  }

  const FLAG_ON = { NASSAJ_OPENCODE_SPAWN_VENDORS: '1' };
  const refused = (error: { code?: string }) => error.code === 'credential_unavailable';

  for (const model of ['qwen-plan/qwen3-coder-plus', 'deepseek/deepseek-v4-pro', 'moonshot/kimi-k2.6']) {
    it(`B-1550: with the spawn-vendor flag on the cell refuses ${model} before any role home or spawn`, async () => {
      const { seen, invoke } = await probedOpencodeCell(FLAG_ON);
      await assert.rejects(invoke(model), refused);
      assert.equal(seen.spawned, false);
      assert.equal(seen.roleCreated, false);
    });
  }

  it('T-1906: qwen-plan/* is refused with the spawn-vendor flag off too', async () => {
    const { seen, invoke } = await probedOpencodeCell({});
    await assert.rejects(invoke('qwen-plan/qwen3-coder-plus'), refused);
    assert.equal(seen.spawned, false);
  });

  it('B-1550: flag off keeps moonshot/* and deepseek/* on the legacy cell path', async () => {
    for (const model of ['deepseek/deepseek-v4-pro', 'moonshot/kimi-k2.6']) {
      const { seen, invoke } = await probedOpencodeCell({});
      assert.equal((await invoke(model)).text, 'opencode answer');
      assert.equal(seen.model, model);
    }
  });

  it('B-1550: other models are unchanged with the unified flag on', async () => {
    for (const model of ['opencode/default', 'glm/glm-5', 'anthropic/claude-x']) {
      const { seen, invoke } = await probedOpencodeCell(FLAG_ON);
      assert.equal((await invoke(model)).text, 'opencode answer');
      assert.equal(seen.model, model);
    }
  });

  it('isSpawnOnlyOpenCodeModel follows the flag for vendors and not for qwen-plan', () => {
    assert.equal(isSpawnOnlyOpenCodeModel('deepseek/deepseek-v4-pro', FLAG_ON), true);
    assert.equal(isSpawnOnlyOpenCodeModel(' moonshot/kimi-k3', FLAG_ON), true);
    // B-1551 M2: any case and opencode's models.dev aliases never reach the cell.
    for (const model of ['Moonshot/kimi-k3', 'moonshotai/kimi-k2.6', 'MoonshotAI-CN/kimi-k3', 'DEEPSEEK/deepseek-v4-pro']) {
      assert.equal(isSpawnOnlyOpenCodeModel(model, FLAG_ON), true, model);
      assert.equal(isSpawnOnlyOpenCodeModel(model, {}), false, `${model}: flag off`);
    }
    assert.equal(isSpawnOnlyOpenCodeModel('deepseek/deepseek-v4-pro', {}), false);
    assert.equal(isSpawnOnlyOpenCodeModel('qwen-plan/qwen3-coder-plus', {}), true);
    assert.equal(isSpawnOnlyOpenCodeModel('opencode/default', FLAG_ON), false);
    assert.equal(isSpawnOnlyOpenCodeModel(undefined, FLAG_ON), false);
  });

  it('T4: a failed launch redacts every turn key from stderr before bounding it', async () => {
    const stderr = `boom grantor-deepseek-key-0001 and sk-sp-abcdefghijklmnop ${'x'.repeat(600)}`;
    const { invoke } = await probedOpencodeCell({}, stderr, 1);
    await assert.rejects(invoke('opencode/default'), (error: Error & { code?: string }) => {
      assert.equal(error.code, 'remote_error');
      assert.doesNotMatch(error.message, /grantor-deepseek-key-0001|sk-sp-abcdefghijklmnop/u);
      assert.ok(error.message.length < 600);
      return true;
    });
  });
});
