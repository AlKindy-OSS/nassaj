/**
 * B-1448 slice 2 — the terminal wait and the owner's "close N terminals and update".
 *
 * Shown while `autoActivation.state` is `waiting_terminals`. Everyone sees the
 * wait message; only the owner gets the action (the endpoint is owner-only).
 *
 * One reading at a time (owner, 2026-11-24): the status poll can lag behind a
 * close, because the activator keeps its last `waiting_terminals` reading until
 * its next check settles. While the poll still carries the set that was closed,
 * the close response is the newer server reading, so the result replaces the
 * wait message instead of sitting under a "waiting for N terminals" line. A
 * partial-close result stays beside a later wait only while both name the same
 * count of open terminals.
 *
 * The click never closes anything by
 * itself: it opens a confirmation that names the count and the holders and
 * warns that unsaved terminal work is lost. The confirm echoes the snapshot of
 * exactly that set; a changed set comes back for a fresh confirmation.
 */
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, AlertTriangle, CheckCircle2, Loader2, SquareTerminal } from 'lucide-react';

import { useOptionalAuth } from '../../auth/context/AuthContext';
import type { OpenTerminals } from '../updateJobClient';
import { closeTerminalsErrorKey, useCloseTerminals, type CloseTerminalsError } from '../useCloseTerminals';

interface CloseTerminalsActionProps {
  /** Extracted from statusUrl; the action is hidden without it. */
  jobId: string | null;
  /** The set the status poll shows now. */
  openTerminals: OpenTerminals | null;
  /** The poll's wait message for that set. */
  waitMessage: string;
}

const BASE = 'versionUpdate.closeTerminals';
/** The modal's own error-notice style: token contrast >= 4.5:1 in light and dark. */
const NOTICE = 'flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 '
  + 'dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-200';

function ErrorNotice({ error }: { error: CloseTerminalsError }) {
  const { t } = useTranslation('common');
  const key = closeTerminalsErrorKey(error);
  return (
    <div role="alert" className={NOTICE}>
      <AlertCircle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{t(`${BASE}.errors.${key}`, { code: error.code || String(error.status) })}</span>
    </div>
  );
}

interface ConfirmationProps {
  terminals: OpenTerminals | null;
  changed: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function Confirmation({ terminals, changed, busy, onConfirm, onCancel }: ConfirmationProps) {
  const { t } = useTranslation('common');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const count = terminals?.count ?? 0;

  // Move focus to the confirmation on open and again when the set changed, so
  // a screen reader reads the fresh list before the owner confirms again.
  useEffect(() => { headingRef.current?.focus(); }, [changed, terminals?.snapshot]);

  return (
    <div role="group" aria-labelledby="close-terminals-title" className="space-y-2 rounded-md border border-border bg-card p-3">
      <h4 id="close-terminals-title" ref={headingRef} tabIndex={-1} className="text-sm font-semibold text-foreground focus:outline-none">
        {t(`${BASE}.confirmTitle`)}
      </h4>
      {changed && <p role="alert" className="text-xs font-medium text-foreground">{t(`${BASE}.changed`)}</p>}
      <p className="text-xs text-muted-foreground">{t(`${BASE}.confirmMessage`, { count })}</p>
      {terminals?.usernames.length ? (
        <div className="text-xs text-foreground">
          <p className="font-medium">{t(`${BASE}.usersLabel`)}</p>
          <ul className="mt-1 list-disc space-y-0.5 ps-5">
            {terminals.usernames.map((name, index) => <li key={`${index}:${name}`}><bdi>{name}</bdi></li>)}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t(`${BASE}.noUsers`)}</p>
      )}
      <p className={NOTICE}>
        <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{t(`${BASE}.warning`)}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          aria-busy={busy || undefined}
          className="flex items-center gap-2 rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-red-700 dark:hover:bg-red-800"
        >
          {busy && <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />}
          <span>{busy ? t(`${BASE}.closing`) : t(`${BASE}.confirm`, { count })}</span>
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-md bg-muted px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
        >
          {t(`${BASE}.cancel`)}
        </button>
      </div>
    </div>
  );
}

type Translate = ReturnType<typeof useTranslation>['t'];

/**
 * The close outcome. B-1843: a stopped activator comes first: with it nothing
 * starts by itself, so "the update keeps waiting for them" would be false.
 */
function closeResultText(
  t: Translate,
  state: { closedCount: number; remainingCount: number; activationStarted: boolean },
): string {
  const closedLabel = t(`${BASE}.terminalsUnit`, { count: state.closedCount });
  if (!state.activationStarted) return t(`${BASE}.doneNotRunning`, { closedLabel });
  if (state.remainingCount > 0) return t(`${BASE}.doneRemaining`, { count: state.remainingCount, closedLabel });
  return t(`${BASE}.done`, { count: state.closedCount });
}

function WaitMessage({ text }: { text: string }) {
  return (
    <div
      role="status"
      className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 dark:border-blue-800/50 dark:bg-blue-950/30 dark:text-blue-200"
    >
      {text}
    </div>
  );
}

export function CloseTerminalsAction({ jobId, openTerminals, waitMessage }: CloseTerminalsActionProps) {
  const { t } = useTranslation('common');
  const auth = useOptionalAuth();
  const state = useCloseTerminals(jobId, openTerminals);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);

  // Cancelling returns focus to the button that opened the confirmation.
  useEffect(() => {
    if (wasConfirming.current && state.phase === 'idle') triggerRef.current?.focus();
    wasConfirming.current = state.phase === 'confirming' || state.phase === 'closing';
  }, [state.phase]);

  if (auth?.user?.role !== 'owner' || !jobId) return <WaitMessage text={waitMessage} />;

  const result = (
    <p role="status" className="flex items-center gap-2 text-xs font-medium text-foreground">
      <CheckCircle2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span>{closeResultText(t, state)}</span>
    </p>
  );

  // `done` lasts only while the poll still shows the closed set: it predates the close.
  if (state.phase === 'done') return result;

  if (state.phase === 'confirming' || state.phase === 'closing') {
    return (
      <div className="space-y-2">
        <WaitMessage text={waitMessage} />
        <Confirmation
          terminals={state.confirmSet}
          changed={state.changed}
          busy={state.phase === 'closing'}
          onConfirm={() => void state.confirm()}
          onCancel={state.cancel}
        />
        {state.error && <ErrorNotice error={state.error} />}
      </div>
    );
  }

  // A partial close stays in view only while the poll agrees on how many are still open.
  const resultAgrees = state.remainingCount > 0 && state.remainingCount === openTerminals?.count;
  return (
    <div className="space-y-2">
      <WaitMessage text={waitMessage} />
      {resultAgrees && result}
      {state.error && <ErrorNotice error={state.error} />}
      {openTerminals && (
        <button
          ref={triggerRef}
          type="button"
          onClick={state.open}
          className="flex items-center gap-2 rounded-md border border-border bg-muted px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          <SquareTerminal aria-hidden="true" className="h-3.5 w-3.5" />
          <span>{t(`${BASE}.button`, { count: openTerminals.count })}</span>
        </button>
      )}
    </div>
  );
}
