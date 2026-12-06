import { useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  knownGuardGapCodes, knownGuardNames, knownWarningCodes, type GuardGapCode, type SessionWarningCode,
} from '../../../../../shared/model-redaction-coverage';
import { Tooltip } from '../../../../shared/view/ui';
import { api } from '../../../../utils/api';

type ModelRedactionWarningBadgeProps = {
  provider: string | undefined;
  sessionId: string | undefined;
  /** True while this session's turn runs; the badge asks again when it ends. */
  running?: boolean;
  /** How often to ask again (switch, list or hook changes); default one minute. */
  pollMs?: number;
};

const DEFAULT_POLL_MS = 60_000;

/** `missing`: the Codex guards this server's nassaj-core lacks (fleet lag). */
type SessionWarnings = { codes: SessionWarningCode[]; gaps: GuardGapCode[]; missing: string[] };
const NONE: SessionWarnings = { codes: [], gaps: [], missing: [] };

/**
 * Asks the server which warnings apply to this session (the server resolves the
 * provider from its own record), again when a turn starts or ends and on a slow poll. A
 * failed request keeps the last answer: the badge reports a known weakness, it
 * does not guess one. `gaps` (T-2128 item 3) are the tool inputs no guard checks.
 */
function useSessionWarnings(
  provider: string | undefined, sessionId: string | undefined, running: boolean, pollMs: number,
): SessionWarnings {
  const [codes, setCodes] = useState<SessionWarnings>(NONE);
  useEffect(() => setCodes(NONE), [sessionId]);
  useEffect(() => {
    if (!provider || !sessionId) return undefined;
    let cancelled = false;
    const ask = async () => {
      try {
        const response = await api.modelRedaction.sessionWarning(provider, sessionId);
        const body = response.ok ? await response.json() : null;
        if (!cancelled && body) {
          setCodes({
            codes: knownWarningCodes(body.warnings), gaps: knownGuardGapCodes(body.guardGaps), missing: knownGuardNames(body.missingGuards),
          });
        }
      } catch {
        /* offline or refused: keep the last answer */
      }
    };
    void ask();
    const timer = window.setInterval(() => void ask(), pollMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [provider, sessionId, running, pollMs]);
  return codes;
}

/**
 * Session header badge (T-1801 M5, ADR-236): visible when secrets in this session
 * may reach the model (a best-effort or unprotected agent, an unprovisioned,
 * stale or failed secret list, an inactive Claude hook, an unverified Claude
 * version), or when some tool input runs with no nassaj guard check (T-2128 item 3,
 * ADR-236 decision 3: Codex write_stdin, agy run_workflow/swarm/task input). The
 * reasons sit in the tooltip and, for screen readers, in a visually hidden list
 * inside an always-mounted polite live region.
 */
export default function ModelRedactionWarningBadge({
  provider, sessionId, running = false, pollMs = DEFAULT_POLL_MS,
}: ModelRedactionWarningBadgeProps) {
  const { t } = useTranslation('common');
  const { codes, gaps, missing } = useSessionWarnings(provider, sessionId, running, pollMs);
  // The live region stays mounted so a warning that appears later is announced (T6).
  return (
    <div role="status" aria-live="polite" className="flex shrink-0 items-center">
      {(codes.length > 0 || gaps.length > 0) && <BadgeContent codes={codes} gaps={gaps} missing={missing} t={t} />}
    </div>
  );
}

type Translate = (key: string, options?: Record<string, string>) => string;
type BadgeContentProps = SessionWarnings & { t: Translate };
type ReasonGroup = { title: string; reasons: string[] };

/** The tooltip groups: redaction reasons, then guard gaps; an empty group is left out. */
function reasonGroups({ codes, gaps, missing, t }: BadgeContentProps): ReasonGroup[] {
  const guards = missing.join(', ');
  return [
    { title: t('modelRedactionWarning.title'), reasons: codes.map((code) => t(`modelRedactionWarning.reasons.${code}`)) },
    { title: t('modelRedactionWarning.guardGaps.title'), reasons: gaps.map((gap) => t(`modelRedactionWarning.guardGaps.reasons.${gap}`, { guards })) },
  ].filter((group) => group.reasons.length > 0);
}

function BadgeContent({ codes, gaps, missing, t }: BadgeContentProps) {
  const groups = reasonGroups({ codes, gaps, missing, t });
  const short = t(codes.length > 0 ? 'modelRedactionWarning.short' : 'modelRedactionWarning.guardGaps.short');
  const details = (
    <div className="space-y-2">
      {groups.map((group) => (
        <div key={group.title} className="space-y-1">
          <div className="font-medium">{group.title}</div>
          <ul className="list-disc space-y-0.5 ps-4">
            {group.reasons.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
        </div>
      ))}
    </div>
  );

  return (
    <div className="flex items-center" data-testid="model-redaction-warning">
      <Tooltip content={details} position="bottom" tapToToggle multiline keyboard>
        <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">{short}</span>
          <span className="sr-only sm:hidden">{short}</span>
        </span>
      </Tooltip>
      <div className="sr-only">
        {groups.map((group) => (
          <div key={group.title}>
            {group.title}
            <ul>{group.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
          </div>
        ))}
      </div>
    </div>
  );
}
