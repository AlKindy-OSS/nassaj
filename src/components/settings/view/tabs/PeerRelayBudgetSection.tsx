import { Loader2, RefreshCw, Wallet } from 'lucide-react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import {
  PEER_TURN_MIN_MINUTES, PEER_TURN_MAX_MINUTES,
} from '../../../../../shared/peer-relay-settings.contract';
import { useOptionalAuth } from '../../../auth/context/AuthContext';
import { Button, Input } from '../../../../shared/view/ui';
import {
  usePeerRelayDraft, usePeerRelaySettings, type PeerRelayErrorCode,
} from '../../hooks/usePeerRelaySettings';
import SettingsCard from '../SettingsCard';
import SettingsGroup from '../SettingsGroup';
import SettingsRow from '../SettingsRow';
import SettingsSection from '../SettingsSection';

type Relay = ReturnType<typeof usePeerRelaySettings>;
type Settings = NonNullable<Relay['settings']>;
type FieldProps = { settings: Settings; draft: ReturnType<typeof usePeerRelayDraft>; saving: boolean };
const fieldClass = 'min-h-11 max-w-40 text-start text-base sm:min-h-0 sm:text-sm';

const ERROR_KEYS: Record<PeerRelayErrorCode, string> = {
  invalid: 'peerRelayBudget.errors.invalid',
  rate_limited: 'peerRelayBudget.errors.rateLimited',
  forbidden: 'peerRelayBudget.errors.forbidden',
  save_failed: 'peerRelayBudget.errors.saveFailed',
};

function BudgetField({ settings, draft, saving }: FieldProps) {
  const { t } = useTranslation('settings');
  const id = useId();
  const hint = useId();
  const error = useId();
  return (
    <SettingsRow stacked label={<label htmlFor={id}>{t('peerRelayBudget.label')}</label>}
      description={<span id={hint}>{t('peerRelayBudget.hint', { amount: settings.defaultUsd })}</span>}>
      <Input
        id={id} type="number" min={settings.minUsd} max={settings.maxUsd} step={0.5}
        inputMode="decimal" dir="ltr" className={fieldClass} value={draft.amountText}
        disabled={saving} aria-invalid={!draft.validBudget}
        aria-describedby={draft.validBudget ? hint : `${hint} ${error}`}
        onChange={event => draft.setAmountText(event.target.value)}
      />
      {!draft.validBudget && (
        <span id={error} role="alert" className="mt-1.5 block text-[13px] text-danger">
          {t('peerRelayBudget.rangeError', { min: settings.minUsd, max: settings.maxUsd })}
        </span>
      )}
    </SettingsRow>
  );
}

function DurationField({ settings, draft, saving }: FieldProps) {
  const { t } = useTranslation('settings');
  const id = useId();
  const hint = useId();
  const error = useId();
  return (
    <fieldset disabled={saving} className="min-w-0 pb-2.5 text-sm" aria-describedby={hint}>
      <legend className="pt-2.5 text-[15px] font-medium leading-relaxed">{t('peerRelayBudget.duration')}</legend>
      <div className="flex flex-wrap gap-x-5">
        {(['limited', 'unlimited'] as const).map(mode => (
          <label key={mode} className="flex min-h-11 cursor-pointer items-center gap-2">
            <input type="radio" name={id} value={mode} checked={draft.unlimited === (mode === 'unlimited')}
              className="size-4 accent-primary focus-visible:outline-offset-2 focus-visible:outline-ring"
              onChange={() => draft.setUnlimited(mode === 'unlimited')} />
            {t(`peerRelayBudget.${mode}`)}
          </label>
        ))}
      </div>
      {!draft.unlimited && (
        <div className="mb-2 space-y-1">
          <label className="block" htmlFor={id}>{t('peerRelayBudget.minutes')}</label>
          <Input id={id} inputMode="numeric" dir="ltr" className={fieldClass}
            value={draft.minutesText} onChange={event => draft.setMinutes(event.target.value)}
            aria-invalid={!draft.validDuration} aria-describedby={draft.validDuration ? undefined : error} />
          {!draft.validDuration && (
            <p id={error} role="alert" className="text-[13px] text-danger">
              {t('peerRelayBudget.minutesError', { min: PEER_TURN_MIN_MINUTES, max: PEER_TURN_MAX_MINUTES })}
            </p>
          )}
        </div>
      )}
      <p id={hint} className="max-w-lg text-[13px] leading-relaxed text-muted-foreground">
        {settings.overriddenByEnv ? <ServerLimit ms={settings.effectiveTurnMaxMs} /> : t('peerRelayBudget.nextRun')}
        {draft.unlimited && <> {t('peerRelayBudget.safeguards')}</>}
      </p>
    </fieldset>
  );
}

function ServerLimit({ ms }: { ms: Settings['effectiveTurnMaxMs'] }) {
  const { t } = useTranslation('settings');
  const value = ms == null ? t('peerRelayBudget.unlimited')
    : ms % 60_000 === 0 ? t('peerRelayBudget.activeMinutes', { value: ms / 60_000 })
      : t('peerRelayBudget.activeSeconds', { value: ms / 1000 });
  return <>{t('peerRelayBudget.override', { value })}</>;
}

function LimitsForm({ settings, relay }: { settings: Settings; relay: Relay }) {
  const { t } = useTranslation('settings');
  const { status, saveError, savedAt, save } = relay;
  const draft = usePeerRelayDraft(settings);
  const saving = status === 'saving';
  const canSave = draft.validBudget && draft.validDuration && !draft.unchanged && !saving;
  return (
    <div className="space-y-4">
      <SettingsGroup>
        <BudgetField settings={settings} draft={draft} saving={saving} />
        {settings.turnMaxMinutes !== undefined && <DurationField settings={settings} draft={draft} saving={saving} />}
      </SettingsGroup>
      {saveError && <p role="alert" className="text-sm text-danger">{t(ERROR_KEYS[saveError])}</p>}
      {!saveError && savedAt > 0 && draft.unchanged && (
        <p role="status" className="text-sm text-success">{t('peerRelayBudget.saved')}</p>
      )}
      <Button type="button" size="lg" disabled={!canSave}
        onClick={() => { void save(draft.amount, draft.minutes); }}>
        {saving ? t('peerRelayBudget.saving') : t('peerRelayBudget.save')}
      </Button>
    </div>
  );
}

/** Owner-only spending and duration limits for each turn started by another session. */
export default function PeerRelayBudgetSection({ viewerRole }: { viewerRole?: string } = {}) {
  const { t } = useTranslation('settings');
  const auth = useOptionalAuth();
  const isOwner = viewerRole ? viewerRole === 'owner' : auth?.user?.role === 'owner';
  const relay = usePeerRelaySettings(isOwner);
  if (!isOwner) return null;
  return (
    <SettingsSection icon={Wallet} title={t('peerRelayBudget.title')} description={t('peerRelayBudget.description')}>
      <SettingsCard>
        {relay.settings ? <LimitsForm settings={relay.settings} relay={relay} /> : relay.status === 'load_error' ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="alert" className="text-sm text-danger">{t('peerRelayBudget.loadFailed')}</p>
            <Button type="button" size="lg" variant="outline" onClick={() => void relay.reload()}>
              <RefreshCw className="me-2 h-4 w-4" aria-hidden="true" />
              {t('peerRelayBudget.retry')}
            </Button>
          </div>
        ) : (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {t('peerRelayBudget.loading')}
          </p>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
