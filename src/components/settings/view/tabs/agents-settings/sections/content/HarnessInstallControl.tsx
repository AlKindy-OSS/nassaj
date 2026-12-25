import { useEffect, useMemo, useRef } from 'react';
import { ChevronDown, Download, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { HarnessInstallOffers, InstallableHarnessId } from '../../../../../../../../shared/harness-install.contract';
import type { HarnessSuppliedAck } from '../../../../../../../../shared/harness-update.contract';
import { harnessInstallErrorText } from '../../../../../../../hooks/harnessInstallErrors';
import type { HarnessInstallState } from '../../../../../../../hooks/useHarnessInstall';
import { isolateLtrRuns } from '../../../../../../../utils/isolateLtrRuns';
import { Button } from '../../../../../../../shared/view/ui';
import HarnessUpdateConfirmDialog from '../HarnessUpdateConfirmDialog';

type Props = {
  provider: InstallableHarnessId;
  state: HarnessInstallState;
  onStart: () => void;
};

/** Owner-only Install/Retry button, rendered inline at the end of the command row (T-2062). */
export function HarnessInstallButton({ provider, state, onStart }: Props) {
  const { t } = useTranslation('settings');
  const busy = state.status === 'starting' || state.status === 'running' || state.status === 'confirming';
  const failed = state.status === 'failed';
  const button = useRef<HTMLButtonElement>(null);
  // The browser drops the focus of a disabled button; give it back for the retry.
  useEffect(() => {
    if (failed && document.activeElement === document.body) button.current?.focus({ preventScroll: true });
  }, [failed]);
  return (
    <Button
      ref={button}
      type="button"
      size="sm"
      onClick={onStart}
      disabled={busy}
      aria-busy={busy}
      className="flex-shrink-0"
      data-testid={`harness-install-${provider}`}
    >
      {failed
        ? <RefreshCw className="me-2 h-4 w-4" aria-hidden />
        : <Download className="me-2 h-4 w-4" aria-hidden />}
      {failed
        ? t('harnessInstall.retry')
        : busy ? t('harnessInstall.installing') : t('harnessInstall.install')}
    </Button>
  );
}

/**
 * Full-width install feedback below the command row: progress, phase, error
 * and log tail (T-2062). Progress mirrors the update bar in HarnessVersionSection.
 */
export default function HarnessInstallProgress({ provider, state, system, onConfirm, onCancel }: Omit<Props, 'onStart'> & {
  /** The system of the offer: a few failures have another cause on Windows. */
  system?: HarnessInstallOffers['system'];
  /** Re-sends the install with the echoed acks (ADR-215 stage B pre-run warnings). */
  onConfirm?: (acks?: HarnessSuppliedAck[]) => void;
  onCancel?: () => void;
}) {
  const { t, i18n } = useTranslation('settings');
  // Stable identity: the dialog resets its checkboxes whenever `confirmation` changes.
  const confirmation = useMemo(() => ({ action: 'install' as const, required: state.required ?? [] }), [state.required]);
  const submitting = state.status === 'starting' && Boolean(state.required);
  const busy = state.status === 'starting' || state.status === 'running';
  const failed = state.status === 'failed';
  const phase = state.phase ?? 'queued';
  const isArabic = i18n.language?.startsWith('ar') ?? true;
  if (state.status === 'idle') return null;
  if (state.status === 'confirming' || submitting) {
    return (
      <HarnessUpdateConfirmDialog
        confirmation={confirmation}
        submitting={submitting}
        onConfirm={(acks) => onConfirm?.(acks)}
        onCancel={() => { if (!submitting) onCancel?.(); }}
        onRefresh={() => onConfirm?.()}
      />
    );
  }

  return (
    <div className="space-y-2" data-testid={`harness-install-progress-${provider}`}>
      {busy && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-[13px] text-foreground">
            <span aria-live="polite">{t(`harnessVersion.phase.${phase}`, { defaultValue: phase })}</span>
            <bdi dir="ltr" className="font-mono tabular-nums">{state.percent}%</bdi>
          </div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={state.percent}
            aria-label={t('harnessInstall.progress')}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${state.percent}%` }} />
          </div>
        </div>
      )}

      {state.status === 'busy-other' && (
        <p role="status" className="text-[13px] text-muted-foreground">
          {t('harnessInstall.otherOperation')}
        </p>
      )}
      {failed && <p role="alert" className="text-[13px] leading-relaxed text-destructive">{isolateLtrRuns(harnessInstallErrorText(state, isArabic, t, system))}</p>}

      {state.log.length > 0 && (
        <details className="rounded-md border border-border">
          <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-[13px] font-medium text-foreground">
            <ChevronDown className="h-4 w-4" aria-hidden />
            {t('harnessInstall.log')}
          </summary>
          <pre dir="ltr" aria-live="off" className="max-h-48 overflow-auto border-t border-border bg-muted p-3 text-start font-mono text-[13px] text-foreground">
            {state.log.slice(-200).join('\n')}
          </pre>
        </details>
      )}
    </div>
  );
}
