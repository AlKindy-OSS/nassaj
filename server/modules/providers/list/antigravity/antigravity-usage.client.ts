import { execFile } from 'node:child_process';

import { beginHarnessLaunch } from '@/modules/providers/harness-update/spawn-admission.js';
import type { CredentialHandle } from '@/services/isolation/credential-choice.js';
import { isMemberActor } from '@/services/isolation/credential-actor.js';
import { resolveCatalogEnv } from '@/services/isolation/resolve-provider-env.js';
import { resolveHarnessBinary } from '@/shared/harness-binaries.js';

/** Run only inside the caller's quota permit. The owner was resolved once, never chain grants. */
export async function readAgyUsage(actor: string | number | null, handle: CredentialHandle): Promise<string | null> {
  if (!isMemberActor(actor) || handle.unit !== 'gemini') return null;
  const env = resolveCatalogEnv(actor, 'agy', process.env, handle);
  if (!env?.HOME) return null;
  let release: (() => void) | undefined;
  try {
    release = beginHarnessLaunch('antigravity');
    const binary = resolveHarnessBinary('antigravity');
    return await new Promise<string | null>((resolve) => {
      const child = execFile(binary, ['usage', '--json'], {
        env, cwd: env.HOME, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, encoding: 'utf8',
      }, (error, stdout) => resolve(error ? null : stdout));
      child.stdin?.end();
    });
  } catch {
    return null;
  } finally {
    release?.();
  }
}
