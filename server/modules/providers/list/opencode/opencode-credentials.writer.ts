/**
 * opencode-credentials.writer — T-866/B2: a user's API key in OpenCode's own credential store,
 * in the data dir resolved through the central isolation seam (resolveOpenCodeDataHomeForUser
 * → resolveProviderEnv). For a signed-in user that is always their own
 * `~/.nassaj-users/<userId>/.local/share/opencode/` (ADR-152 A1).
 *
 * ADR-268 §4: the installed generation picks the store. Gen 1 reads `auth.json` at every turn
 * (`opencode-auth-file.ts`); gen 2 keeps keys in its database, written only through its CLI,
 * and `auth.json` stays current as the rollback copy. An installed major this release does not
 * launch keeps the gen-1 behaviour (auth.json only). Either store refuses to replace or remove
 * a login nassaj did not create (B-377).
 */

import { assertNotClaudeSubscriptionToken } from '@/modules/providers/shared/credentials/subscription-token-guard.js';
import type {
  IProviderCredentialWriter,
  ProviderCredentialStatus,
  ProviderCredentialWriterCapability,
} from '@/shared/interfaces.js';
import { AppError, resolveOpenCodeBinaryPath } from '@/shared/utils.js';

import type { OpenCodeCredentialTarget, OpenCodeCredentials } from './adapter/opencode-adapter.js';
import { OPENCODE_AUTH_FILE_CREDENTIALS, readAuthFileKey } from './opencode-auth-file.js';
import { resolveOpenCodeDataHomeForUser } from './opencode-home.js';

/**
 * Internal targets this writer accepts — the opencode provider ids whose keys
 * we support configuring from the app. 'anthropic' is the default target.
 *
 * 'glm' (GL-1 / ADR-062, OCC-2 mode (a)) is the id of opencode's *custom*
 * provider that carries GLM via api.z.ai — on the OpenAI-compatible coding-plan
 * wire since B-221 (2026-07-27); see OPENCODE_GLM_NPM in
 * services/isolation/opencode-config-material.js. It is deliberately NOT
 * 'anthropic' — that id collides with opencode's built-in provider. Its key is
 * written as an ordinary `{ glm: { type: 'api', key } }` entry into the very
 * same per-user, cage-covered `<dataHome>/auth.json`; no new file is created.
 * The target name is unchanged by the wire switch, so existing keys keep working.
 */
export const OPENCODE_CREDENTIAL_TARGETS = Object.freeze([
  'anthropic',
  'openai',
  'openrouter',
  'glm',
]);

const DEFAULT_TARGET = 'anthropic';

/** The credential store of the installed generation and the binary that manages it. */
export type InstalledOpenCodeCredentials = { credentials: OpenCodeCredentials; binary: string | null };

/**
 * The installed binary (null when not installed) and its generation's credential store. The
 * version gate and its runner load lazily: the provider registry builds this writer, and both
 * modules reach back into that registry.
 */
async function installedCredentials(): Promise<InstalledOpenCodeCredentials> {
  const [{ resolveOpenCodeAdapter }, { defaultRunVersion }, { openCodeCredentialsFor }] = await Promise.all([
    import('./opencode-version-gate.js'),
    import('@/modules/providers/harness-update/run-command.js'),
    import('./adapter/credentials.js'),
  ]);
  let binary: string | null = null;
  try {
    binary = resolveOpenCodeBinaryPath();
  } catch {
    binary = null;
  }
  const { adapter } = await resolveOpenCodeAdapter({
    resolveBinary: () => {
      if (!binary) throw new Error('opencode is not installed');
      return binary;
    },
    runVersion: defaultRunVersion,
  });
  return { credentials: adapter ? openCodeCredentialsFor(adapter) : OPENCODE_AUTH_FILE_CREDENTIALS, binary };
}

export class OpenCodeCredentialsWriter implements IProviderCredentialWriter {
  constructor(private readonly resolveCredentials: () => Promise<InstalledOpenCodeCredentials> = installedCredentials) {}

  getWriterCapability(): ProviderCredentialWriterCapability {
    return { method: 'native_file', targets: OPENCODE_CREDENTIAL_TARGETS };
  }

  /** Validates and defaults the target; unknown targets are a 400. */
  private resolveTarget(target?: string): string {
    if (target === undefined || target === '') {
      return DEFAULT_TARGET;
    }
    if (!OPENCODE_CREDENTIAL_TARGETS.includes(target)) {
      throw new AppError(`Unsupported opencode credential target "${target}".`, {
        code: 'INVALID_CREDENTIAL_TARGET',
        statusCode: 400,
      });
    }
    return target;
  }

  /**
   * The user's resolved opencode data home.
   *
   * Every write lands in the REQUESTER's own tree, whatever their role: opencode
   * is always isolated (ADR-152 A1), so no member's key is ever written into a
   * file another member's spawn reads, and no role may write another's tree.
   *
   * ── B-1251 (`honorGrants: false`) ─────────────────────────────────────────
   *
   * `resolveOpenCodeDataHomeForUser` defaults to honoring credential grants,
   * which is right for a SPAWN (a grantee's turn runs on the grantor's store
   * through a grant home) and wrong for every act here. A member holding a grant
   * would otherwise write their personal vendor key into the GRANTOR's store —
   * overwriting the grantor's own entry for that target — and "remove my key"
   * would remove the grantor's. Reads follow the same tree so the status a
   * member sees describes the store their save and delete touch.
   */
  private dataHome(userId: string | number | null | undefined): string {
    return resolveOpenCodeDataHomeForUser(userId ?? null, { honorGrants: false });
  }

  /** The member's target and the installed generation's store. */
  private async targetOf(
    userId: string | number | null | undefined,
    target?: string,
  ): Promise<{ at: OpenCodeCredentialTarget; credentials: OpenCodeCredentials }> {
    const resolvedTarget = this.resolveTarget(target);
    const dataHome = this.dataHome(userId);
    const { credentials, binary } = await this.resolveCredentials();
    return { at: { dataHome, binary, target: resolvedTarget }, credentials };
  }

  async setApiKey(
    userId: string | number | null | undefined,
    apiKey: string,
    target?: string,
  ): Promise<ProviderCredentialStatus> {
    if (typeof apiKey !== 'string' || apiKey.trim() === '') {
      throw new AppError('API key is required and must not be empty.', {
        code: 'INVALID_API_KEY',
        statusCode: 400,
      });
    }
    // B-1252: a personal Claude subscription token is not an API key and must
    // never be written into opencode's store (its `anthropic` target most of
    // all). Refused BEFORE any path resolution or store read, so a rejected
    // paste leaves no trace at all.
    assertNotClaudeSubscriptionToken(apiKey, 'opencode');
    const { at, credentials } = await this.targetOf(userId, target);
    await credentials.setKey(at, apiKey.trim());
    return { provider: 'opencode', configured: true };
  }

  async deleteApiKey(
    userId: string | number | null | undefined,
    target?: string,
  ): Promise<ProviderCredentialStatus> {
    const { at, credentials } = await this.targetOf(userId, target);
    await credentials.deleteKey(at);
    return { provider: 'opencode', configured: false };
  }

  /**
   * ADR-200 S6: the target's API key, or null, for the fan-out ownership check
   * and re-read verify. Read from auth.json on both generations (gen 2 keeps it
   * current as the rollback copy), never from OpenCode's database. A login
   * record (`type` other than `api`) reads as null: it is never a key.
   */
  async readApiKey(
    userId: string | number | null | undefined,
    target?: string,
  ): Promise<string | null> {
    return readAuthFileKey(this.dataHome(userId), this.resolveTarget(target));
  }

  async isConfigured(
    userId: string | number | null | undefined,
    target?: string,
  ): Promise<boolean> {
    const { at, credentials } = await this.targetOf(userId, target);
    return credentials.isConfigured(at);
  }
}
