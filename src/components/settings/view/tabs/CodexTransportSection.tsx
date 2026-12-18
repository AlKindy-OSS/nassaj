/**
 * CodexTransportSection — «طريقة تشغيل Codex» (B-2038 stage 3, owner 2026-12-17:
 * «خليه مفعل افتراضيا»). Owner only, in the System tab right after the harness
 * switch (ADR-258). One switch: on = the App Server transport (the default),
 * off = the earlier `codex exec` path. The change applies to the next turn.
 */
import { AlertTriangle, Loader2, RefreshCw, Workflow } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Alert, AlertDescription, Button } from '../../../../shared/view/ui';
import { useAuth } from '../../../auth';
import { useCodexTransport, type CodexTransportErrorCode } from '../../hooks/useCodexTransport';
import SettingsGroup from '../SettingsGroup';
import SettingsRow from '../SettingsRow';
import SettingsSection from '../SettingsSection';
import SettingsToggle from '../SettingsToggle';
import StatusBadge from '../StatusBadge';

const NOTE_CLASS = 'text-[13px] leading-relaxed text-muted-foreground';

const ERROR_KEYS: Record<CodexTransportErrorCode, string> = {
  forbidden: 'codexTransport.errors.forbidden',
  rate_limited: 'codexTransport.errors.rateLimited',
  save_failed: 'codexTransport.errors.saveFailed',
};

function Body() {
  const { t } = useTranslation('settings');
  const { setting, status, saveError, save, reload } = useCodexTransport(true);

  if (!setting) {
    if (status === 'load_error') {
      return (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-sm text-danger">{t('codexTransport.errors.loadFailed')}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void reload()}>
            <RefreshCw className="me-2 h-4 w-4" aria-hidden="true" />
            {t('codexTransport.retry')}
          </Button>
        </div>
      );
    }
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        {t('codexTransport.loading')}
      </p>
    );
  }

  const on = setting.transport === 'app-server';
  return (
    <div className="space-y-4">
      <SettingsGroup>
        <SettingsRow
          label={(
            <span className="flex flex-wrap items-center gap-2">
              <span>{t('codexTransport.toggleLabel')}</span>
              {setting.transport === setting.default && <StatusBadge tone="success">{t('codexTransport.isDefault')}</StatusBadge>}
            </span>
          )}
          description={t(on ? 'codexTransport.state.on' : 'codexTransport.state.off')}
        >
          <SettingsToggle
            checked={on}
            onChange={(next) => void save(next ? 'app-server' : 'sdk')}
            ariaLabel={t('codexTransport.toggleLabel')}
            disabled={status === 'saving'}
          />
        </SettingsRow>
      </SettingsGroup>
      <p className={NOTE_CLASS}>{t('codexTransport.note')}</p>
      {saveError && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertDescription>{t(ERROR_KEYS[saveError])}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/** Owner-only section; renders nothing for anyone else. */
export default function CodexTransportSection() {
  const { user } = useAuth();
  const { t } = useTranslation('settings');
  if (user?.role !== 'owner') return null;
  return (
    <SettingsSection boxed icon={Workflow} title={t('codexTransport.title')} description={t('codexTransport.description')}>
      <Body />
    </SettingsSection>
  );
}
