/**
 * HarnessAvailabilitySection — «الوكلاء المتاحون على هذا الخادم» (ADR-258 K3,
 * T-2231). Owner only, in the agent update center of the System tab.
 *
 * One switch per harness of the contract's closed list, and the default for new
 * conversations chosen among the enabled ones. Turning a harness off asks first
 * (fixed warning plus the features that depend on it); turning one on saves at
 * once. The server is the authority: its 400 reasons and 409 state are shown.
 * "Update all" in the section above still lists every harness (owner decision).
 */
import { useState } from 'react';
import { AlertTriangle, Power } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  OWNER_TOGGLEABLE_HARNESS_IDS,
  validateHarnessAvailabilityUpdate,
  type BodyAxisId,
} from '../../../../../shared/harness-availability.contract';
import { cn } from '../../../../lib/utils';
import { Alert, AlertDescription } from '../../../../shared/view/ui';
import type { HarnessAvailabilitySnapshot } from '../../../../stores/harnessAvailabilityStore';
import { useAuth } from '../../../auth';
import { getProviderDisplayName } from '../../../chat/constants/providerCapabilities';
import {
  useHarnessAvailability,
  type HarnessAvailabilityChange,
  type HarnessSaveFailure,
} from '../../hooks/useHarnessAvailability';
import SettingsGroup from '../SettingsGroup';
import SettingsRow from '../SettingsRow';
import SettingsSection from '../SettingsSection';
import SettingsToggle from '../SettingsToggle';
import StatusBadge from '../StatusBadge';

import HarnessAvailabilityConfirmDialog from './HarnessAvailabilityConfirmDialog';
import { HARNESS_DEPENDENT_FEATURES } from './harnessDependentFeatures';

const NOTE_CLASS = 'text-[13px] leading-relaxed text-muted-foreground';
const SELECT_CLASS =
  'w-full touch-manipulation rounded-md border border-input bg-background px-3 py-2 pe-8 text-sm text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-56';

/** The `disabled` list the server stores: the closed list minus `enabled`. */
const disabledOf = (enabled: readonly string[]) => OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => !enabled.includes(id));

/** Why this harness's switch cannot be turned off now, or null (D9 invariants). */
function offRefusal(id: BodyAxisId, snapshot: HarnessAvailabilitySnapshot): HarnessSaveFailure | null {
  if (!snapshot.enabled.includes(id)) return null;
  const check = validateHarnessAvailabilityUpdate(
    { disabled: [...disabledOf(snapshot.enabled), id], defaultHarness: null, revision: snapshot.revision },
    snapshot.default,
  );
  return check.ok ? null : check.reason;
}

type RowProps = {
  id: BodyAxisId;
  snapshot: HarnessAvailabilitySnapshot;
  busy: boolean;
  onToggle: (id: BodyAxisId, next: boolean) => void;
};

function HarnessRow({ id, snapshot, busy, onToggle }: RowProps) {
  const { t } = useTranslation('settings');
  const name = getProviderDisplayName(id);
  const on = snapshot.enabled.includes(id);
  const refusal = offRefusal(id, snapshot);
  return (
    <li>
      <SettingsRow
        label={(
          <span className="flex flex-wrap items-center gap-2">
            <bdi dir="ltr">{name}</bdi>
            {snapshot.default === id && <StatusBadge tone="success">{t('harnessAvailability.isDefault')}</StatusBadge>}
          </span>
        )}
        description={(
          <>
            <span>{t(on ? 'harnessAvailability.state.on' : 'harnessAvailability.state.off')}</span>
            {refusal && <span className="block">{t(`harnessAvailability.reasons.${refusal}`)}</span>}
          </>
        )}
      >
        <SettingsToggle
          checked={on}
          onChange={(next) => onToggle(id, next)}
          ariaLabel={t('harnessAvailability.toggleLabel', { name })}
          disabled={busy || Boolean(refusal)}
        />
      </SettingsRow>
    </li>
  );
}

type DefaultPickerProps = {
  snapshot: HarnessAvailabilitySnapshot;
  busy: boolean;
  onChange: (id: BodyAxisId) => void;
};

function DefaultPicker({ snapshot, busy, onChange }: DefaultPickerProps) {
  const { t } = useTranslation('settings');
  return (
    <SettingsRow label={t('harnessAvailability.defaultLabel')} description={t('harnessAvailability.defaultHelp')}>
      <select
        value={snapshot.default ?? ''}
        disabled={busy}
        aria-label={t('harnessAvailability.defaultLabel')}
        onChange={(event) => onChange(event.target.value as BodyAxisId)}
        className={cn(SELECT_CLASS, busy && 'cursor-not-allowed opacity-50')}
      >
        {snapshot.enabled.map((id) => (
          <option key={id} value={id}>{getProviderDisplayName(id)}</option>
        ))}
      </select>
    </SettingsRow>
  );
}

/** The plain-language line for a failed save. */
function failureKey(failure: HarnessSaveFailure): string {
  return failure === 'last_enabled' || failure === 'default_disabled'
    ? `harnessAvailability.reasons.${failure}`
    : `harnessAvailability.errors.${failure}`;
}

function Body() {
  const { t } = useTranslation('settings');
  const { snapshot, saving, save } = useHarnessAvailability();
  const [pendingOff, setPendingOff] = useState<BodyAxisId | null>(null);
  const [failure, setFailure] = useState<HarnessSaveFailure | null>(null);

  const apply = async (change: HarnessAvailabilityChange) => {
    setPendingOff(null);
    setFailure(await save(change));
  };
  const onToggle = (id: BodyAxisId, next: boolean) => {
    setFailure(null);
    if (!next) {
      setPendingOff(id);
      return;
    }
    void apply({ disabled: disabledOf(snapshot.enabled).filter((other) => other !== id), defaultHarness: snapshot.default });
  };

  return (
    <div className="space-y-4">
      {snapshot.error && snapshot.source !== 'live' && (
        <p className={NOTE_CLASS}>{t('harnessAvailability.errors.readFailed')}</p>
      )}
      <SettingsGroup>
        <DefaultPicker
          snapshot={snapshot}
          busy={saving}
          onChange={(id) => {
            setFailure(null);
            void apply({ disabled: disabledOf(snapshot.enabled), defaultHarness: id });
          }}
        />
      </SettingsGroup>
      <SettingsGroup as="ul">
        {OWNER_TOGGLEABLE_HARNESS_IDS.map((id) => (
          <HarnessRow key={id} id={id} snapshot={snapshot} busy={saving} onToggle={onToggle} />
        ))}
      </SettingsGroup>
      {failure && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertDescription>{t(failureKey(failure))}</AlertDescription>
        </Alert>
      )}
      {pendingOff && (
        <HarnessAvailabilityConfirmDialog
          name={getProviderDisplayName(pendingOff)}
          dependents={HARNESS_DEPENDENT_FEATURES[pendingOff] ?? []}
          busy={saving}
          onCancel={() => setPendingOff(null)}
          onConfirm={() => void apply({
            disabled: OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id === pendingOff || !snapshot.enabled.includes(id)),
            defaultHarness: snapshot.default,
          })}
        />
      )}
    </div>
  );
}

/** Owner-only section; renders nothing for anyone else. */
export default function HarnessAvailabilitySection() {
  const { user } = useAuth();
  const { t } = useTranslation('settings');
  if (user?.role !== 'owner') return null;
  return (
    <SettingsSection
      boxed
      icon={Power}
      title={t('harnessAvailability.title')}
      description={t('harnessAvailability.description')}
    >
      <Body />
    </SettingsSection>
  );
}
