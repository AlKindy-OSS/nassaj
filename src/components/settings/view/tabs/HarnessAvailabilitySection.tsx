/**
 * HarnessAvailabilitySection — «الوكلاء المتاحون على هذا الخادم» (ADR-258 K3,
 * T-2231). Owner only, in the agent update center of the System tab.
 *
 * One switch per harness of the contract's closed list, and the default for new
 * conversations chosen among the enabled ones. Turning a harness off asks first
 * (fixed warning plus the features that depend on it); turning one on saves at
 * once. The server is the authority: its 400 reasons and 409 state are shown.
 * "Update all" in this section still lists every harness (owner decision).
 */
import { useState, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  OWNER_TOGGLEABLE_HARNESS_IDS,
  validateHarnessAvailabilityUpdate,
  type BodyAxisId,
} from '../../../../../shared/harness-availability.contract';
import { sortByHarnessOrder } from '../../../../../shared/harnessOrder';
import { cn } from '../../../../lib/utils';
import { Alert, AlertDescription } from '../../../../shared/view/ui';
import type { HarnessAvailabilitySnapshot } from '../../../../stores/harnessAvailabilityStore';
import { useAuth } from '../../../auth';
import { getProviderDisplayName } from '../../../chat/constants/providerCapabilities';
import { disabledOf } from '../../../harness-choice/harnessChoice';
import { harnessSaveFailureKey } from '../../../harness-choice/harnessSaveFailure';
import {
  useHarnessAvailability,
  type HarnessAvailabilityChange,
  type HarnessSaveFailure,
} from '../../hooks/useHarnessAvailability';
import SettingsGroup from '../SettingsGroup';
import SettingsRow from '../SettingsRow';
import SettingsToggle from '../SettingsToggle';
import StatusBadge from '../StatusBadge';

import HarnessAvailabilityConfirmDialog from './HarnessAvailabilityConfirmDialog';
import { HARNESS_DEPENDENT_FEATURES } from './harnessDependentFeatures';
import LocalModelsAvailabilityRow from './LocalModelsAvailabilityRow';

const NOTE_CLASS = 'text-[13px] leading-relaxed text-muted-foreground';
const SELECT_CLASS =
  'w-full touch-manipulation rounded-md border border-input bg-background px-3 py-2 pe-8 text-sm text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-56';

/** Why this harness's switch cannot be turned off now, or null (D9 invariants). */
function offRefusal(id: BodyAxisId, snapshot: HarnessAvailabilitySnapshot): HarnessSaveFailure | null {
  if (!snapshot.enabled.includes(id)) return null;
  const check = validateHarnessAvailabilityUpdate(
    { disabled: [...disabledOf(snapshot.enabled), id], defaultHarness: null, revision: snapshot.revision },
    snapshot.default,
  );
  return check.ok ? null : check.reason;
}

type UpdateControls = {
  name: string;
  version: ReactNode;
  details: ReactNode;
  action: ReactNode;
  panel: ReactNode;
};

type SectionProps = { updatesFor?: (id: BodyAxisId, enabled: boolean) => UpdateControls | undefined };

type RowProps = {
  updates?: UpdateControls;
  id: BodyAxisId;
  snapshot: HarnessAvailabilitySnapshot;
  busy: boolean;
  onToggle?: (id: BodyAxisId, next: boolean) => void;
};

function HarnessRow({ id, snapshot, busy, onToggle, updates }: RowProps) {
  const { t } = useTranslation('settings');
  const name = getProviderDisplayName(id);
  const on = snapshot.enabled.includes(id);
  const refusal = offRefusal(id, snapshot);
  return (
    <li className="min-w-0 space-y-2 py-3 last:pb-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h4 className="text-base font-semibold text-foreground"><bdi dir="ltr">{updates?.name ?? name}</bdi></h4>
            {snapshot.default === id && <StatusBadge tone="success">{t('harnessAvailability.isDefault')}</StatusBadge>}
            {updates?.version}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
            {updates?.details}
            {!updates && <span>{t(on ? 'harnessAvailability.state.on' : 'harnessAvailability.state.off')}</span>}
            {refusal && <span>{t(`harnessAvailability.reasons.${refusal}`)}</span>}
          </div>
        </div>
        {updates?.action}
        {onToggle && <div className="col-start-2 row-start-1 flex sm:col-start-3">
          <SettingsToggle
            checked={on}
            onChange={(next) => onToggle(id, next)}
            ariaLabel={t('harnessAvailability.toggleLabel', { name })}
            disabled={busy || Boolean(refusal)}
          />
        </div>}
      </div>
      {updates?.panel}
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
        {sortByHarnessOrder(snapshot.enabled).map((id) => (
          <option key={id} value={id}>{getProviderDisplayName(id)}</option>
        ))}
      </select>
    </SettingsRow>
  );
}

/** The switches in the one harness order (`shared/harnessOrder.ts`); the contract list keeps axis order. */
const HARNESS_ROWS = sortByHarnessOrder(OWNER_TOGGLEABLE_HARNESS_IDS);

function Body({ updatesFor, allowSwitch }: SectionProps & { allowSwitch: boolean }) {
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
      {allowSwitch && <SettingsGroup>
        <DefaultPicker
          snapshot={snapshot}
          busy={saving}
          onChange={(id) => {
            setFailure(null);
            void apply({ disabled: disabledOf(snapshot.enabled), defaultHarness: id });
          }}
        />
      </SettingsGroup>}
      <SettingsGroup as="ul" className="space-y-2">
        {HARNESS_ROWS.map((id) => (
          <HarnessRow updates={updatesFor?.(id, snapshot.enabled.includes(id))} key={id} id={id} snapshot={snapshot} busy={saving} onToggle={allowSwitch ? onToggle : undefined} />
        ))}
        <LocalModelsAvailabilityRow />
      </SettingsGroup>
      {failure && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertDescription>{t(harnessSaveFailureKey(failure))}</AlertDescription>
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

/** Admins see maintenance actions only. Provider availability is owner-managed. */
export default function HarnessAvailabilitySection(props: SectionProps) {
  const { user } = useAuth();
  if (user?.role === 'admin' && props.updatesFor) return <Body {...props} allowSwitch={false} />;
  if (user?.role !== 'owner') return null;
  return <Body {...props} allowSwitch />;
}
