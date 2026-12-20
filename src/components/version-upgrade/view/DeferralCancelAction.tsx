/**
 * Cancel a deferred update (T-1730 §3.3) while it waits in `awaiting_sessions`.
 *
 * Contract (server/):
 *   POST /api/system/update/jobs/:id/cancel
 *     → 200/204 on success
 *     → 409 { code: 'update_not_cancellable' } if state ≠ awaiting_sessions
 */

import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

import { authenticatedFetch } from '../../../utils/api';

import { UpdateNotice } from './UpdateNotice';
import { QUIET_BUTTON } from './updateStyles';

interface DeferralCancelActionProps {
  /** Extracted from statusUrl: `/api/system/update/jobs/<id>` last segment. */
  jobId: string | null;
  /** Called after a successful cancel so the parent can reset its state. */
  onCancelled: () => void;
}

/** i18n key for a refused cancel. */
function cancelErrorKey(status: number, code: string): string {
  if (status === 409 && code === 'update_not_cancellable') return 'versionUpdate.errors.cancelNotAllowed';
  if (status === 401 || status === 403) return 'versionUpdate.errors.authorization';
  return 'versionUpdate.errors.connection';
}

/** The footer's "Cancel update" for a deferred job, with its refusal line. */
export function DeferralCancelAction({ jobId, onCancelled }: DeferralCancelActionProps) {
  const { t } = useTranslation('common');
  const [cancelling, setCancelling] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const handleCancel = useCallback(async () => {
    if (!jobId || cancelling) return;
    setCancelling(true);
    setErrorKey(null);
    try {
      const response = await authenticatedFetch(`/api/system/update/jobs/${jobId}/cancel`, { method: 'POST' });
      if (response.ok) {
        onCancelled();
        return;
      }
      const data = await response.json().catch(() => ({})) as Record<string, unknown>;
      setErrorKey(cancelErrorKey(response.status, typeof data.code === 'string' ? data.code : 'unknown'));
    } catch {
      setErrorKey('versionUpdate.errors.connection');
    } finally {
      setCancelling(false);
    }
  }, [cancelling, jobId, onCancelled]);

  if (!jobId) return null;
  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={() => void handleCancel()}
        disabled={cancelling}
        aria-busy={cancelling || undefined}
        className={`${QUIET_BUTTON} -ms-2`}
      >
        {cancelling && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
        {t('versionUpdate.buttons.cancelDeferred')}
      </button>
      {errorKey && <UpdateNotice tone="danger" role="alert">{t(errorKey)}</UpdateNotice>}
    </div>
  );
}
