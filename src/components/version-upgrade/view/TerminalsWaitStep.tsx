/**
 * B-1448 slice 2 — the terminal wait as the dialog's current step, with the
 * owner's "close N terminals and update".
 *
 * Shown while `autoActivation.state` is `waiting_terminals`. Everyone sees the
 * wait; only the owner gets the action (the endpoint is owner-only).
 *
 * One reading at a time (owner, 2026-11-24): the status poll can lag behind a
 * close, because the activator keeps its last `waiting_terminals` reading until
 * its next check settles. While the poll still carries the set that was closed,
 * the close response is the newer server reading, so the result replaces the
 * wait (title and lines) instead of sitting under a "waiting for N terminals"
 * row. A partial-close result stays beside a later wait only while both name
 * the same count of open terminals.
 *
 * The click never closes anything by
 * itself: it opens a confirmation that names the count and the holders and
 * warns that unsaved terminal work is lost. The confirm echoes the snapshot of
 * exactly that set; a changed set comes back for a fresh confirmation.
 */
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

import { useOptionalAuth } from '../../auth/context/AuthContext';
import type { OpenTerminals } from '../updateJobClient';
import { closeTerminalsErrorKey, useCloseTerminals, type CloseTerminalsError } from '../useCloseTerminals';

import { CurrentStepRow } from './CurrentStepRow';
import { UpdateNotice } from './UpdateNotice';
import { DANGER_BUTTON, DETAIL_TEXT, STEP_BUTTON } from './updateStyles';

interface TerminalsWaitStepProps {
  /** Extracted from statusUrl; the action is hidden without it. */
  jobId: string | null;
  /** The set the status poll shows now. */
  openTerminals: OpenTerminals | null;
  /** The step's own name, shown once a close result replaced the wait. */
  stepName: string;
  /** The step's elapsed time. */
  aside: ReactNode;
  /** No step follows this row. */
  isLast: boolean;
}

const BASE = 'versionUpdate.closeTerminals';

function ErrorNotice({ error }: { error: CloseTerminalsError }) {
  const { t } = useTranslation('common');
  const key = closeTerminalsErrorKey(error);
  return (
    <UpdateNotice tone="danger" role="alert">
      {t(`${BASE}.errors.${key}`, { code: error.code || String(error.status) })}
    </UpdateNotice>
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
    <div role="group" aria-labelledby="close-terminals-title" className="mt-2 space-y-2 rounded-md border border-border bg-card p-3">
      <h4 id="close-terminals-title" ref={headingRef} tabIndex={-1} className="text-sm font-semibold leading-6 text-foreground focus:outline-none">
        {t(`${BASE}.confirmTitle`)}
      </h4>
      {changed && <p role="alert" className="text-[13px] font-medium leading-6 text-foreground">{t(`${BASE}.changed`)}</p>}
      <p className={DETAIL_TEXT}>{t(`${BASE}.confirmMessage`, { count })}</p>
      {terminals?.usernames.length ? (
        <div className="text-[13px] leading-6 text-foreground">
          <p className="font-medium">{t(`${BASE}.usersLabel`)}</p>
          <ul className="list-disc ps-5">
            {terminals.usernames.map((name, index) => <li key={`${index}:${name}`}><bdi>{name}</bdi></li>)}
          </ul>
        </div>
      ) : (
        <p className={DETAIL_TEXT}>{t(`${BASE}.noUsers`)}</p>
      )}
      <UpdateNotice tone="danger">{t(`${BASE}.warning`)}</UpdateNotice>
      <div className="flex flex-wrap gap-2">
        <button
          data-keep-fill
          type="button"
          onClick={onConfirm}
          disabled={busy}
          aria-busy={busy || undefined}
          className={DANGER_BUTTON}
        >
          {busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
          <span>{busy ? t(`${BASE}.closing`) : t(`${BASE}.confirm`, { count })}</span>
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className={STEP_BUTTON}>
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

/** Whose terminals hold the update, what happens next, and which close by themselves. */
function WaitLines({ terminals }: { terminals: OpenTerminals | null }) {
  const { t, i18n } = useTranslation('common');
  const detached = terminals?.detached && terminals.detachedClosesAt !== null
    ? t('versionUpdate.autoActivate.detachedTerminals', {
      count: terminals.detached,
      time: new Date(terminals.detachedClosesAt).toLocaleTimeString(i18n.language, {
        hour: 'numeric', minute: '2-digit', numberingSystem: 'latn',
      }),
    })
    : null;
  return (
    <div role="status">
      {terminals?.usernames.length ? (
        <p className={DETAIL_TEXT}>
          <bdi>{t('versionUpdate.wait.terminalsUsers', { users: terminals.usernames.join(', ') })}</bdi>
        </p>
      ) : null}
      <p className={DETAIL_TEXT}>{t('versionUpdate.wait.terminalsBody')}</p>
      {detached && <p className={DETAIL_TEXT}>{detached}</p>}
    </div>
  );
}

/** The current step while open terminals hold the update back. */
export function TerminalsWaitStep({ jobId, openTerminals, stepName, aside, isLast }: TerminalsWaitStepProps) {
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

  const waitTitle = t('versionUpdate.wait.terminalsTitle', { count: openTerminals?.count ?? 0 });
  const row = (title: string, children: ReactNode) => (
    <CurrentStepRow tone="wait" title={title} aside={aside} isLast={isLast}>{children}</CurrentStepRow>
  );
  if (auth?.user?.role !== 'owner' || !jobId) return row(waitTitle, <WaitLines terminals={openTerminals} />);

  const result = <UpdateNotice tone="success" role="status">{closeResultText(t, state)}</UpdateNotice>;
  // `done` lasts only while the poll still shows the closed set: it predates the close.
  if (state.phase === 'done') return row(stepName, result);
  if (state.phase === 'confirming' || state.phase === 'closing') {
    return row(waitTitle, (
      <>
        <WaitLines terminals={openTerminals} />
        <Confirmation
          terminals={state.confirmSet}
          changed={state.changed}
          busy={state.phase === 'closing'}
          onConfirm={() => void state.confirm()}
          onCancel={state.cancel}
        />
        {state.error && <ErrorNotice error={state.error} />}
      </>
    ));
  }

  // A partial close stays in view only while the poll agrees on how many are still open.
  const resultAgrees = state.remainingCount > 0 && state.remainingCount === openTerminals?.count;
  return row(waitTitle, (
    <>
      <WaitLines terminals={openTerminals} />
      {resultAgrees && result}
      {state.error && <ErrorNotice error={state.error} />}
      {openTerminals && (
        <button ref={triggerRef} type="button" onClick={state.open} className={`${STEP_BUTTON} mt-2`}>
          {t(`${BASE}.button`, { count: openTerminals.count })}
        </button>
      )}
    </>
  ));
}
