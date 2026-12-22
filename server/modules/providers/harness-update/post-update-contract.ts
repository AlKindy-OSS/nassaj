import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { appConfigDb, auditLogDb, getConnection } from '@/modules/database/index.js';
import { resolveBwrapPath } from '@/services/isolation/provider-cage.js';

import { getHarnessDescriptor } from './descriptors.js';
import { isHarnessLeased } from './lease.js';
import { runHarnessUpdateCommand } from './run-command.js';

type Probe = { commands: string[][]; mount: (binary: string) => string[] | null };
const probes = new Map<string, Probe>([
  ['codex', { commands: [[], ['exec'], ['exec', 'resume']], mount: mountBinary }],
  ['claude', { commands: [[]], mount: mountBinary }],
  ['opencode', { commands: [[], ['run']], mount: mountBinary }],
  ['antigravity', { commands: [[], ['acp']], mount: mountBinary }],
  ['dsh', { commands: [[], ['acp']], mount: mountDshPackage }],
]);

function mountBinary(binary: string): string[] {
  return ['--ro-bind', binary, '/agent', '/agent'];
}

function mountDshPackage(binary: string): string[] | null {
  const offset = binary.lastIndexOf('/node_modules/@deepseek-ai/dsh/');
  if (offset < 1) return null;
  return ['--ro-bind', binary.slice(0, offset) + '/node_modules', '/node_modules',
    '--ro-bind', process.execPath, '/node', '/node', binary.slice(offset)];
}

/** Probe the CLI parser in a fresh networkless namespace. No host home, prompt or fallback. */
export async function probeContract(provider: string, cage: string | null, binary: string, run = runHarnessUpdateCommand) {
  const probe = probes.get(provider);
  if (!probe || !cage || !isAbsolute(cage) || !isAbsolute(binary)) return null;
  const launch = probe.mount(binary);
  if (!launch) return null;
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--chdir', '/tmp', ...launch];
  const features: string[] = [];
  for (const sub of probe.commands) {
    const result = await run(cage, [...args, ...sub, '--help'], {
      env: { PATH: '/bin:/usr/bin', HOME: '/tmp', LANG: 'C', NO_COLOR: '1' }, cwd: '/', timeoutMs: 8000,
    });
    if (result.code !== 0 || result.timedOut) return null;
    const help = result.stdout + result.stderr;
    if (!/usage:|--help/i.test(help)) return null;
    const flags = help.match(/--[a-z][a-z-]*|\b(?:resume|session|acp|tools|mcp|permissions?)\b/gi) ?? [];
    features.push(sub.join(' ') + ':' + [...new Set(flags)].sort().join(','));
  }
  return features.join('|');
}

/** Detect parser surface changes. This is not proof of a successful live conversation. */
export async function checkUpdatedHarness(provider: string): Promise<void> {
  const descriptor = getHarnessDescriptor(provider);
  if (!descriptor || !probes.has(provider)) return;
  let surface: string | null = null;
  try {
    surface = await probeContract(provider, resolveBwrapPath(), realpathSync(descriptor.resolveBinary()));
  } catch { /* Missing executable or namespace support is inconclusive. */ }
  if (isHarnessLeased(provider)) surface = null;
  const key = 'maintenance_contract:' + provider;
  getConnection().transaction(() => {
    const previous = appConfigDb.getStrict(key);
    const fingerprint = surface && createHash('sha256').update(surface).digest('hex');
    const changed = fingerprint && previous && previous !== fingerprint;
    if (fingerprint) appConfigDb.set(key, fingerprint);
    auditLogDb.recordStrict(surface ? 'harness_contract_checked' : 'harness_contract_unavailable', { metadata: { provider } });
    if (changed) auditLogDb.recordStrict('harness_contract_changed', { metadata: { provider } });
  })();
}
