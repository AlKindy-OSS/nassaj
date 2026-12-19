/**
 * HarnessChoiceList — one row per agent with a radio for "the default agent of
 * new chats" and, when `onToggle` is given, a switch for "enabled on this
 * server" (T-2237). Shared by the onboarding step (both controls) and the
 * one-time post-update prompt (radio only).
 *
 * Native radios inside a fieldset: arrow keys move the choice, and the legend
 * names the group for assistive technology.
 */
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import type { BodyAxisId, HarnessAvailabilityInvalidReason } from '../../../shared/harness-availability.contract';
import { cn } from '../../lib/utils';
import { getProviderDisplayName } from '../chat/constants/providerCapabilities';
import SessionProviderLogo from '../llm-logo-provider/SessionProviderLogo';
import SettingsToggle from '../settings/view/SettingsToggle';
import StatusBadge from '../settings/view/StatusBadge';

type HarnessChoiceListProps = {
  /** The rows, already in the shared display order. */
  ids: readonly BodyAxisId[];
  enabled: readonly BodyAxisId[];
  defaultHarness: BodyAxisId | null;
  /** Visible name of the radio group. */
  legend: string;
  busy?: boolean;
  onDefaultChange: (id: BodyAxisId) => void;
  /** Present: each row also gets its enable switch. */
  onToggle?: (id: BodyAxisId, next: boolean) => void;
  /** Why a row's switch cannot be turned off now. */
  offRefusalOf?: (id: BodyAxisId) => HarnessAvailabilityInvalidReason | null;
};

type RowProps = Omit<HarnessChoiceListProps, 'ids' | 'legend'> & { id: BodyAxisId; groupName: string };

function HarnessChoiceRow({ id, groupName, enabled, defaultHarness, busy, onDefaultChange, onToggle, offRefusalOf }: RowProps) {
  const { t } = useTranslation('settings');
  const name = getProviderDisplayName(id);
  const on = enabled.includes(id);
  const refusal = onToggle ? offRefusalOf?.(id) ?? null : null;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2">
      <label className={cn('flex min-h-11 min-w-0 flex-1 items-center gap-3', on ? 'cursor-pointer' : 'opacity-60')}>
        <input
          type="radio"
          name={groupName}
          value={id}
          checked={defaultHarness === id}
          disabled={!on || busy}
          onChange={() => onDefaultChange(id)}
          className="h-4 w-4 shrink-0 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        />
        <SessionProviderLogo provider={id} className="h-5 w-5 shrink-0" />
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
            <bdi dir="ltr">{name}</bdi>
            {defaultHarness === id && <StatusBadge tone="success">{t('harnessAvailability.isDefault')}</StatusBadge>}
          </span>
          {refusal && (
            <span className="mt-0.5 block text-[13px] leading-relaxed text-muted-foreground">
              {t(`harnessAvailability.reasons.${refusal}`)}
            </span>
          )}
        </span>
      </label>
      {onToggle && (
        <SettingsToggle
          checked={on}
          onChange={(next) => onToggle(id, next)}
          ariaLabel={t('harnessAvailability.toggleLabel', { name })}
          disabled={busy || Boolean(refusal)}
        />
      )}
    </li>
  );
}

export default function HarnessChoiceList({ ids, legend, ...row }: HarnessChoiceListProps) {
  const groupName = useId();
  return (
    <fieldset className="min-w-0">
      <legend className="mb-2 text-sm font-medium text-foreground">{legend}</legend>
      <ul className="divide-y divide-border rounded-lg border border-border bg-card">
        {ids.map((id) => <HarnessChoiceRow key={id} id={id} groupName={groupName} {...row} />)}
      </ul>
    </fieldset>
  );
}
