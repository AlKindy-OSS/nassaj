/**
 * ADR-273 §3.8 — the usage of each credential in the picker's list, read only while that list is
 * open. Claude has its own route; every other provider answers through its quota options.
 */
import { useEffect, useState } from 'react';

import { accountTraitsOf } from '../../../shared/harness-capabilities.contract';
import { authenticatedFetch } from '../../utils/api';
import type { ClaudeUsage } from '../quick-settings-panel/claudeUsageTypes';
import {
  resolveQuotaWindows, resolveWindowLength, type ProviderQuotaPayload,
} from '../quick-settings-panel/providerQuotaHelpers';

/** `label` is an i18n key of the `settings` namespace. */
export type UsageFigure = { label: string; value?: number; percent: number };
export type CredentialUsage = ReadonlyMap<string, UsageFigure[]>;

type ClaudeRow = { credentialId?: string; availability?: string; usage?: ClaudeUsage | null };
type QuotaRow = { credentialId?: string; quota?: ProviderQuotaPayload | null };

function claudeFigures({ availability, usage }: ClaudeRow): UsageFigure[] {
  if (!usage || availability === 'unknown') return [];
  return [
    { label: 'credentialGrants.switcher.session', percent: usage.session?.utilization },
    { label: 'credentialGrants.switcher.weekly', percent: usage.weeklyAllModels?.utilization },
  ].filter((figure): figure is UsageFigure => typeof figure.percent === 'number');
}

function quotaFigures({ quota }: QuotaRow): UsageFigure[] {
  if (!quota || !Array.isArray(quota.windows)) return [];
  return resolveQuotaWindows(quota, Date.now()).map((window) => {
    const length = resolveWindowLength(window.windowSeconds);
    return length
      ? { label: `providerQuota.length.${length.kind}`, value: length.value ?? undefined, percent: window.usedPercent }
      : { label: 'providerQuota.windowGeneric', percent: window.usedPercent };
  });
}

async function readUsage(provider: string): Promise<CredentialUsage> {
  const route = accountTraitsOf(provider)?.usageRoute ?? 'quota';
  const response = await authenticatedFetch(`/api/providers/${encodeURIComponent(provider)}/${route}/options`);
  if (!response.ok) return new Map();
  const payload = (await response.json()) as { options?: ClaudeRow[]; credentials?: QuotaRow[] };
  const rows: Array<[string | undefined, UsageFigure[]]> = route === 'usage'
    ? (payload.options ?? []).map((row) => [row.credentialId, claudeFigures(row)])
    : (payload.credentials ?? []).map((row) => [row.credentialId, quotaFigures(row)]);
  return new Map(rows.filter((row): row is [string, UsageFigure[]] => typeof row[0] === 'string'));
}

/** Null until the answer is in; a failed read answers with no figures. */
export function useCredentialUsage(provider: string | null, enabled: boolean): CredentialUsage | null {
  const [state, setState] = useState<{ provider: string; usage: CredentialUsage } | null>(null);
  useEffect(() => {
    if (!enabled || !provider) return undefined;
    let current = true;
    void readUsage(provider).catch((): CredentialUsage => new Map()).then((usage) => {
      if (current) setState({ provider, usage });
    });
    return () => { current = false; };
  }, [provider, enabled]);
  return state && state.provider === provider ? state.usage : null;
}
