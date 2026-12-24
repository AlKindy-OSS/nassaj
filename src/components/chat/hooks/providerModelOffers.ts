/**
 * providerModelOffers.ts — B-2133: what a provider's last model reads allow the pickers to offer.
 *
 * Two lists, never one. The CATALOG (live, else the server's or the embedded fallback) is what the
 * sanitizer and the engine guard judge a model id against, so it must be complete. The OFFER is
 * what a member may pick, and a fallback list is months old: it is never offered as if it were live,
 * but with a notice, and for Antigravity only as its default.
 */
import {
  PROVIDER_FALLBACK_MODELS,
  type FallbackCatalogProvider,
} from '../../../constants/providerModelFallbacks';
import type { LLMProvider, ProviderModelsCacheInfo, ProviderModelsDefinition } from '../../../types/app';

/** `loading`: nothing current yet. `failed`: the last read brought no current list. */
export type ProviderModelStatus = 'loading' | 'ready' | 'failed';

export type ProviderModelsEntry = {
  status: ProviderModelStatus;
  /** The last list the provider itself gave, for the account in use. */
  live?: ProviderModelsDefinition;
  /** Known ids to judge against while there is no live list. */
  fallback?: ProviderModelsDefinition;
  cache?: ProviderModelsCacheInfo;
};

export type ProviderModelsMap = Partial<Record<LLMProvider, ProviderModelsDefinition>>;

/**
 * Providers whose fallback list is reduced to its default, a word the harness resolves itself.
 * The others keep their rows beside the notice: aliases such as Claude's `sonnet` stay true, and
 * a concrete default could be as outdated as the rows below it.
 */
const DEFAULT_ONLY_FALLBACK: ReadonlySet<string> = new Set(['antigravity']);

export const embeddedModels = (provider: LLMProvider): ProviderModelsDefinition =>
  PROVIDER_FALLBACK_MODELS[provider as FallbackCatalogProvider];

/** True when a provider's fallback list is reduced to its default choice. */
export const offersDefaultOnly = (provider: string): boolean => DEFAULT_ONLY_FALLBACK.has(provider);

/** The rows of a list that may be offered while that list is not known to be current. */
export function offeredFallback(
  provider: LLMProvider,
  fallback: ProviderModelsDefinition | undefined,
): ProviderModelsDefinition | undefined {
  if (!offersDefaultOnly(provider)) return fallback;
  const { OPTIONS, DEFAULT } = fallback ?? embeddedModels(provider);
  const option = OPTIONS.find(({ value }) => value === DEFAULT);
  // The description names the model behind the default, which is exactly what is not known now.
  return { OPTIONS: [{ value: DEFAULT, label: option?.label ?? DEFAULT }], DEFAULT };
}

type ChosenAccount = { shown: boolean; modelsProvider: string | null; models: ProviderModelsDefinition | null };

/** ADR-273: the offered lists, with the one of the chosen account in the place of the default's. */
export function offersOfAccount(offered: ProviderModelsMap, choice: ChosenAccount | null | undefined): ProviderModelsMap {
  if (!choice?.shown || !choice.modelsProvider || !choice.models) return offered;
  const provider = choice.modelsProvider as LLMProvider;
  return { ...offered, [provider]: choice.models.degraded ? offeredFallback(provider, choice.models) : choice.models };
}

/** The complete list ids are judged against; undefined until a first answer. */
export const catalogOf = (entry: ProviderModelsEntry): ProviderModelsDefinition | undefined => entry.live ?? entry.fallback;

/** What a member may pick now. */
export const offerOf = (provider: LLMProvider, entry: ProviderModelsEntry): ProviderModelsDefinition | undefined =>
  entry.live ?? offeredFallback(provider, entry.fallback);
