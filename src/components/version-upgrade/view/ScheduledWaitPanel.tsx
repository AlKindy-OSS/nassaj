/**
 * ScheduledWaitPanel — T-1912 «ما يراه المالك» — autoActivation.state === 'waiting_scheduled'.
 *
 * The body of the current step while the auto-activator holds a `restart_queued`
 * job's safe restart because a scheduled message is due within the configured
 * window (the step's row carries the title). Displays:
 *  - How many messages are due, and when the earliest one is due (local time)
 *  - A note that the hold is capped at one hour
 *  - "Update now" — skip ONLY this job's scheduled-message hold; live sessions
 *    and every other restart gate still apply
 *  - Once the owner skipped the wait: the confirmation alone, since the
 *    "deferred until sent" lines would contradict it (B-1448)
 *
 * Contract (server/, already implemented for T-1912):
 *   POST /api/system/update/jobs/:id/skip-scheduled-wait
 *     → 200 { jobId, state, scheduledOverride: true }
 *     → 404 update_job_not_found, 403 owner_identity_unavailable
 *     → 409 { code: 'update_not_overridable' } once the job leaves
 *       restart_queued/auto-activation or is not the owner's own job
 */

import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";

import { authenticatedFetch } from "../../../utils/api";
import type { ScheduledDueSoon } from "../updateJobClient";

import { UpdateNotice } from "./UpdateNotice";
import { DETAIL_TEXT, STEP_BUTTON } from "./updateStyles";

interface ScheduledWaitPanelProps {
  dueSoon: ScheduledDueSoon;
  /** Extracted from statusUrl: `/api/system/update/jobs/<id>` last segment. */
  jobId: string | null;
  /** True once the owner has already skipped this job's scheduled wait. */
  overridden: boolean;
  /** Called after a successful skip so the parent can mark the job overridden. */
  onOverridden: () => void;
}

function formatTime(earliestAt: string | null, locale: string): string {
  if (!earliestAt) return '';
  const parsed = Date.parse(earliestAt);
  if (Number.isNaN(parsed)) return '';
  try {
    return new Date(parsed).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(parsed).toLocaleTimeString();
  }
}

/**
 * Minutes from now until `earliestAt`, unclamped: <= 0 means the message is
 * already due (or due this instant), which the caller renders as "due now"
 * instead of a misleading "in 1 minute".
 */
function minutesUntil(earliestAt: string | null): number | null {
  if (!earliestAt) return null;
  const parsed = Date.parse(earliestAt);
  if (Number.isNaN(parsed)) return null;
  return Math.ceil((parsed - Date.now()) / 60_000);
}

export function ScheduledWaitPanel({
  dueSoon,
  jobId,
  overridden,
  onOverridden,
}: ScheduledWaitPanelProps) {
  const { t, i18n } = useTranslation('common');
  const [skipping, setSkipping] = useState(false);
  const [skipError, setSkipError] = useState<string | null>(null);

  const handleSkip = useCallback(async () => {
    if (!jobId || skipping) return;
    setSkipping(true);
    setSkipError(null);
    try {
      const response = await authenticatedFetch(
        `/api/system/update/jobs/${jobId}/skip-scheduled-wait`,
        { method: 'POST' },
      );
      if (response.ok) {
        onOverridden();
        return;
      }
      let code = 'unknown';
      try {
        const data = await response.json() as Record<string, unknown>;
        if (typeof data.code === 'string') code = data.code;
      } catch { /* ignore */ }
      if (response.status === 409 && code === 'update_not_overridable') {
        setSkipError(t('versionUpdate.errors.overrideNotAllowed'));
      } else if (response.status === 401 || response.status === 403) {
        setSkipError(t('versionUpdate.errors.authorization'));
      } else {
        setSkipError(t('versionUpdate.errors.connection'));
      }
    } catch {
      setSkipError(t('versionUpdate.errors.connection'));
    } finally {
      setSkipping(false);
    }
  }, [jobId, onOverridden, skipping, t]);

  const time = formatTime(dueSoon.earliestAt, i18n.language);
  const minutes = minutesUntil(dueSoon.earliestAt);
  const dueNow = minutes !== null && minutes <= 0;

  // `minutesLabel` is pre-pluralized on its own count (t() picks the right
  // Arabic CLDR form: zero/one/two/few/many/other) so the outer `message`
  // key only ever pluralizes on `count` (scheduled-message count), never on
  // two independent counts at once.
  const message = dueNow
    ? t('versionUpdate.scheduledWait.messageDueNow', { count: dueSoon.count, time })
    : minutes !== null && time
      ? t('versionUpdate.scheduledWait.message', {
        count: dueSoon.count,
        minutesLabel: t('versionUpdate.scheduledWait.minutesUnit', { count: minutes }),
        time,
      })
      : t('versionUpdate.scheduledWait.messageNoTime', { count: dueSoon.count });

  const panelProps = {
    role: 'status',
    'aria-live': 'polite',
    'aria-label': t('versionUpdate.scheduledWait.panelAriaLabel'),
    className: 'space-y-1',
  } as const;

  if (overridden) {
    return (
      <div {...panelProps}>
        <UpdateNotice tone="success">{t('versionUpdate.scheduledWait.overridden')}</UpdateNotice>
      </div>
    );
  }

  return (
    <div {...panelProps}>
      {/* Message: count + earliest due time, then the cap on the hold */}
      <p className={DETAIL_TEXT}>{message}</p>
      <p className={DETAIL_TEXT}>{t('versionUpdate.scheduledWait.capNote')}</p>

      {skipError && <UpdateNotice tone="danger" role="alert">{skipError}</UpdateNotice>}

      {/* Update now — skip the wait */}
      {jobId && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1">
          <button
            type="button"
            onClick={() => void handleSkip()}
            disabled={skipping}
            aria-busy={skipping || undefined}
            className={STEP_BUTTON}
          >
            {skipping && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            <span>{t('versionUpdate.buttons.updateNow')}</span>
          </button>
          <p className={DETAIL_TEXT}>{t('versionUpdate.scheduledWait.overrideHint')}</p>
        </div>
      )}
    </div>
  );
}
