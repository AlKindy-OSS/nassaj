/**
 * PeerRelayBudgetSection — T-2214 (ADR-219 ح-1): the owner sets the maximum
 * spend (USD) of one turn that starts because another session sent a message.
 * Past the cap the turn stops. The value applies from the next such turn.
 *
 * Same save model as `PrestageSettingsSection` above it in the System tab: a
 * draft field plus an explicit Save button, inline validation, inline errors.
 */
import { Loader2, RefreshCw, Wallet } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalAuth } from '../../../auth/context/AuthContext';
import { Button, Input } from '../../../../shared/view/ui';
import {
  isValidTurnBudget, usePeerRelaySettings, type PeerRelayErrorCode,
} from '../../hooks/usePeerRelaySettings';
import SettingsCard from '../SettingsCard';
import SettingsGroup from '../SettingsGroup';
import SettingsRow from '../SettingsRow';
import SettingsSection from '../SettingsSection';

const AMOUNT_PATTERN = /^\d{1,3}(\.\d{1,2})?$/;

const ERROR_KEYS: Record<PeerRelayErrorCode, string> = {
  invalid: 'peerRelayBudget.errors.invalid',
  rate_limited: 'peerRelayBudget.errors.rateLimited',
  forbidden: 'peerRelayBudget.errors.forbidden',
  save_failed: 'peerRelayBudget.errors.saveFailed',
};

export default function PeerRelayBudgetSection({ viewerRole }: { viewerRole?: string } = {}) {
  const { t } = useTranslation('settings');
  const auth = useOptionalAuth();
  const isOwner = viewerRole ? viewerRole === 'owner' : auth?.user?.role === 'owner';
  const { settings, status, saveError, savedAt, save, reload } = usePeerRelaySettings(isOwner);
  const [amountText, setAmountText] = useState('');
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();

  useEffect(() => {
    if (settings) setAmountText(String(settings.turnBudgetUsd));
  }, [settings]);

  if (!isOwner) return null;

  const trimmed = amountText.trim();
  const amount = AMOUNT_PATTERN.test(trimmed) ? Number(trimmed) : Number.NaN;
  const valid = Boolean(settings) && isValidTurnBudget(amount, settings!);
  const saving = status === 'saving';
  const unchanged = Boolean(settings) && amount === settings!.turnBudgetUsd;
  const canSave = valid && !unchanged && !saving;
  const range = { min: settings?.minUsd ?? 0.5, max: settings?.maxUsd ?? 50 };

  return (
    <SettingsSection
      icon={Wallet}
      title={t('peerRelayBudget.title')}
      description={t('peerRelayBudget.description')}
    >
      <SettingsCard>
        {status === 'loading' && !settings ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {t('peerRelayBudget.loading')}
          </p>
        ) : settings ? (
          <div className="space-y-4">
            <SettingsGroup>
              <SettingsRow
                stacked
                label={<label htmlFor={inputId}>{t('peerRelayBudget.label')}</label>}
                description={<span id={hintId}>{t('peerRelayBudget.hint', { amount: settings.defaultUsd })}</span>}
              >
                <Input
                  id={inputId}
                  type="number"
                  min={settings.minUsd}
                  max={settings.maxUsd}
                  step={0.5}
                  inputMode="decimal"
                  dir="ltr"
                  className="max-w-40 text-start"
                  value={amountText}
                  disabled={saving}
                  aria-invalid={!valid}
                  aria-describedby={valid ? hintId : `${hintId} ${errorId}`}
                  onChange={event => setAmountText(event.target.value)}
                />
                {!valid && (
                  <span id={errorId} role="alert" className="mt-1.5 block text-[13px] text-danger">
                    {t('peerRelayBudget.rangeError', range)}
                  </span>
                )}
              </SettingsRow>
            </SettingsGroup>
            {saveError && (
              <p role="alert" className="text-sm text-danger">{t(ERROR_KEYS[saveError], range)}</p>
            )}
            {!saveError && savedAt > 0 && unchanged && (
              <p role="status" className="text-sm text-success">{t('peerRelayBudget.saved')}</p>
            )}
            <Button type="button" size="sm" disabled={!canSave} onClick={() => { void save(amount); }}>
              {saving ? t('peerRelayBudget.saving') : t('peerRelayBudget.save')}
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <p role="alert" className="text-sm text-danger">{t('peerRelayBudget.loadFailed')}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void reload()}>
              <RefreshCw className="me-2 h-4 w-4" aria-hidden="true" />
              {t('peerRelayBudget.retry')}
            </Button>
          </div>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
