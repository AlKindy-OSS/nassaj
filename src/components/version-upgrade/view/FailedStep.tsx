import { useTranslation } from 'react-i18next';

import { automaticReturnI18nArgs, type UpdateJobSnapshot, type UpdateJobState } from '../updateJobClient';

import { CurrentStepRow } from './CurrentStepRow';
import { ManifestDriftList } from './ManifestDriftList';
import { UpdateTerminalLog } from './UpdateTerminalLog';
import { DETAIL_TEXT } from './updateStyles';

interface FailedStepProps {
  job: UpdateJobSnapshot;
  /** The step the server named as failing; null when it named none. */
  failedPhase: UpdateJobState | null;
  /** What the failure means for the installed version, when the header does not already say it. */
  statusLine: string | null;
  /** The job is still settling (a rollback in flight), so its log may still grow. */
  live: boolean;
}

/**
 * The step that failed, with the reason the server gave and the terminal
 * output open under it. Without a named step the reason itself is the title.
 */
export function FailedStep({ job, failedPhase, statusLine, live }: FailedStepProps) {
  const { t } = useTranslation('common');
  const code = job.errorCode || 'unknown';
  // ADR-283: after an automatic return one plain sentence replaces the generic reason, hint and status.
  const returned = job.automaticReturn ? automaticReturnI18nArgs(job.automaticReturn) : null;
  // Fall back to the generic "unknown" entry when the code has no key of its own.
  const reason = returned
    ? t(returned.key, returned.params)
    : t(`versionUpdate.errorCodes.${code}.title`, { defaultValue: t('versionUpdate.errorCodes.unknown.title') });
  // B-1448: an unmapped code is still named, never hidden behind "unexpected".
  // {code} goes to BOTH lookups: with no errorCode the key IS unknown.hint (M1).
  const hint = t(`versionUpdate.errorCodes.${code}.hint`, {
    code, defaultValue: t('versionUpdate.errorCodes.unknown.hint', { code }),
  });
  const stepName = failedPhase ? t(`versionUpdate.phases.${failedPhase}.name`) : null;
  return (
    <CurrentStepRow
      tone="failed"
      title={stepName ?? reason}
      aside={<span className="shrink-0 text-[13px] leading-6 text-danger">{t('versionUpdate.stepFailed')}</span>}
      isLast
    >
      <div role="alert">
        {stepName && <p className="text-[13px] font-medium leading-6 text-foreground">{reason}</p>}
        {!returned && <p className={DETAIL_TEXT}>{hint}</p>}
        {job.message && <p className={DETAIL_TEXT}><bdi>{job.message}</bdi></p>}
        {!returned && statusLine && <p className={DETAIL_TEXT}>{statusLine}</p>}
        {job.manifestDrift && <ManifestDriftList drift={job.manifestDrift} />}
      </div>
      {job.statusUrl && (
        <div className="mt-2">
          <UpdateTerminalLog statusUrl={job.statusUrl} live={live} defaultOpen />
        </div>
      )}
    </CurrentStepRow>
  );
}
