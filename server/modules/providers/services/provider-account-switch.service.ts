/**
 * provider-account-switch: a member's account for one credential unit changed (B-2133).
 *
 * Called after the change is saved. The switch is already true at that point, so a failure here is
 * logged and never reaches the caller: at worst the old model list lives until its own expiry.
 */
import type { LLMProvider } from '@/shared/types.js';

import { providerModelsService } from './provider-models.service.js';

/** The provider whose model list each grantable credential unit decides. */
const PROVIDER_OF_UNIT: Readonly<Record<string, LLMProvider>> = Object.freeze({
  claude: 'claude',
  codex: 'codex',
  gemini: 'antigravity',
  opencode: 'opencode',
  kimi: 'kimi',
  deepseek: 'deepseek',
  glm: 'glm',
});

/** The provider of a credential unit, or null for a unit without a model list of its own. */
export const providerOfCredentialUnit = (unit: string): LLMProvider | null =>
  (Object.hasOwn(PROVIDER_OF_UNIT, unit) ? PROVIDER_OF_UNIT[unit] : null);

/** Makes the member's next model list come from the account they now run on. Never rejects. */
export async function memberAccountChanged(userId: number, unit: string): Promise<void> {
  const provider = providerOfCredentialUnit(unit);
  if (!provider) return;
  try {
    await providerModelsService.providerAccountChanged(provider, userId);
  } catch (error) {
    console.error('[provider-account-switch] the old model list was not dropped', {
      userId, provider, error: error instanceof Error ? error.message : String(error),
    });
  }
}
