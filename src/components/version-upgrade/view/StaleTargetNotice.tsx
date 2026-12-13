import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

import type { StaleTarget } from '../updateJobReplace';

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
      className="space-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-950 dark:border-amber-700/50 dark:bg-amber-950/30 dark:text-amber-100"
    >
      <p id="stale-target-title" className="font-semibold">
        {t('versionUpdate.staleTarget.title', versions)}
      </p>
      <p className={`text-xs leading-relaxed ${ACTIVATION_BEGAN.has(reason ?? '') ? 'font-medium' : ''}`}>{detail}</p>
      {message && <p role="alert" className="text-xs font-medium text-red-700 dark:text-red-300">{message}</p>}
      <div className="flex flex-wrap gap-2 pt-1">
        {stale.replaceable.ok && (
          <button data-keep-fill
            type="button"
            onClick={onReplace}
            disabled={busy}
            aria-busy={busy || undefined}
            className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-400"
          >
            {busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {t('versionUpdate.staleTarget.replace', { version: stale.latestVersion })}
          </button>
        )}
        <button
          type="button"
          onClick={onContinue}
          disabled={busy}
          className="rounded-md bg-muted px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
        >
          {t('versionUpdate.staleTarget.continue', { version: stale.pendingVersion })}
        </button>
      </div>
    </section>
  );
}
