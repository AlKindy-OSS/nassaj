import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

import type { StaleTarget } from '../updateJobReplace';

import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './updateStyles';

/** Reasons that mean the old version's activation already began (ADR-253 F7). */
const ACTIVATION_BEGAN = new Set(['activation_started', 'restart_claimed', 'in_flight_restart']);

interface StaleTargetNoticeProps {
  stale: StaleTarget;
  /** A replacement request is in flight. */
  busy: boolean;
  /** Outcome of the last refused replacement, already translated; null when none. */
  message: string | null;
  onReplace: () => void;
  onContinue: () => void;
}

/**
 * ADR-253: a pending update to an older version while a newer release is out.
 * "Update to <latest>" appears only when the server says the old job can be
 * replaced; every button names the exact version it acts on (ADR-159).
 */
export function StaleTargetNotice({ stale, busy, message, onReplace, onContinue }: StaleTargetNoticeProps) {
  const { t } = useTranslation('common');
  const versions = { pending: stale.pendingVersion, latest: stale.latestVersion };
  const reason = stale.replaceable.reason;
  const detail = stale.replaceable.ok
    ? t('versionUpdate.staleTarget.canReplace', versions)
    : t(`versionUpdate.staleTarget.reasons.${reason ?? 'changed'}`, {
      ...versions,
      defaultValue: t('versionUpdate.staleTarget.reasons.unknown', { ...versions, code: reason ?? '' }),
    });

  return (
    <section
      data-stale-target
      aria-labelledby="stale-target-title"
      className="mx-6 mb-3 space-y-1 rounded-lg bg-warning/10 px-3 py-2 text-sm leading-6 text-foreground"
    >
      <p id="stale-target-title" className="font-semibold">
        {t('versionUpdate.staleTarget.title', versions)}
      </p>
      <p className={`text-[13px] leading-6 ${ACTIVATION_BEGAN.has(reason ?? '') ? 'font-medium' : 'text-muted-foreground'}`}>{detail}</p>
      {message && <p role="alert" className="text-[13px] font-medium leading-6 text-danger">{message}</p>}
      <div className="flex flex-wrap gap-2 pt-1">
        {stale.replaceable.ok && (
          <button data-keep-fill
            type="button"
            onClick={onReplace}
            disabled={busy}
            aria-busy={busy || undefined}
            className={PRIMARY_BUTTON}
          >
            {busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {t('versionUpdate.staleTarget.replace', { version: stale.latestVersion })}
          </button>
        )}
        <button
          type="button"
          onClick={onContinue}
          disabled={busy}
          className={SECONDARY_BUTTON}
        >
          {t('versionUpdate.staleTarget.continue', { version: stale.pendingVersion })}
        </button>
      </div>
    </section>
  );
}
