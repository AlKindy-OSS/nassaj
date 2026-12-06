import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Eye } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Alert, AlertDescription, Button, ConfirmDialog } from '../../../../../shared/view/ui';
import { useProjectVisibility } from '../../../hooks/useProjectVisibility';
import type {
  ProjectVisibilityFailure,
  ProjectVisibilityMode,
  ProjectVisibilityUpdate,
} from '../../../hooks/useProjectVisibility';
import SettingsCard from '../../SettingsCard';
import SettingsSection from '../../SettingsSection';

import ProjectVisibilityPreviewDialog from './ProjectVisibilityPreviewDialog';
import type { ProjectVisibilityPreviewChoice } from './ProjectVisibilityPreviewDialog';

const MODES: ProjectVisibilityMode[] = ['all', 'members'];

const NOTE_CLASS = 'text-[13px] leading-relaxed text-muted-foreground';

type ProjectVisibilitySectionProps = {
  /** Only the owner may change the mode; an admin sees it read-only. */
  isOwner: boolean;
};

/**
 * «ظهور المشاريع للأعضاء» (T-2123 / ADR-233) at the top of the Users tab.
 *
 * The radios show the server's mode, not a draft: choosing the other option
 * opens a confirmation (impact preview for 'members', a plain confirm for
 * 'all') and the radio moves only once the server accepts.
 */
export default function ProjectVisibilitySection({ isOwner }: ProjectVisibilitySectionProps) {
  const { t } = useTranslation('settings');
  const groupName = useId();
  const { state, isLoading, loadFailed, refresh, save } = useProjectVisibility();

  const [pending, setPending] = useState<ProjectVisibilityMode | null>(null);
  const [previewKey, setPreviewKey] = useState(0);
  const [staleNotice, setStaleNotice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ProjectVisibilityFailure | null>(null);

  const locked = Boolean(state?.locked);
  const platform = Boolean(state?.platform);
  const canEdit = isOwner && Boolean(state?.canChange) && !locked && !platform;
  const isFallback = state?.source === 'fallback';

  const radioRefs = useRef(new Map<ProjectVisibilityMode, HTMLInputElement>());
  /** The radio whose choice opened the dialog; focus returns there once it closes. */
  const [restoreFocusTo, setRestoreFocusTo] = useState<ProjectVisibilityMode | null>(null);

  const closeDialogs = useCallback(() => {
    if (pending) setRestoreFocusTo(pending);
    setPending(null);
    setStaleNotice(false);
  }, [pending]);

  // Runs after the dialog unmounted (and after its own focus handling), so the
  // trigger radio wins over the body or a stale opener.
  useEffect(() => {
    if (pending || !restoreFocusTo) return;
    radioRefs.current.get(restoreFocusTo)?.focus();
    setRestoreFocusTo(null);
  }, [pending, restoreFocusTo]);

  const submit = useCallback(
    async (update: ProjectVisibilityUpdate) => {
      setBusy(true);
      setError(null);
      const result = await save(update);
      if (result.ok) {
        setBusy(false);
        closeDialogs();
        return;
      }
      if (result.reason === 'stale' && update.planHash !== undefined) {
        // The impact changed since the preview was computed: show the new one
        // (the preview reopens, so focus stays with it rather than the radio).
        setPending(null);
        await refresh();
        setBusy(false);
        setStaleNotice(true);
        setPreviewKey((key) => key + 1);
        setPending('members');
        return;
      }
      setBusy(false);
      closeDialogs();
      setError(result.reason);
    },
    [closeDialogs, refresh, save],
  );

  /** A switch to 'members' carries the preview choices and the plan it was based on. */
  const submitMembers = (choice: ProjectVisibilityPreviewChoice) =>
    void submit({ mode: 'members', ...choice, planHash: state?.planHash });

  const choose = (mode: ProjectVisibilityMode) => {
    if (!canEdit || !state || mode === state.mode) return;
    setError(null);
    setStaleNotice(false);
    setPending(mode);
  };

  return (
    <SettingsSection
      boxed
      icon={Eye}
      title={t('users.visibility.title')}
      description={t('users.visibility.membersHint')}
    >
      {isLoading && !state ? (
        <p className={NOTE_CLASS}>{t('users.visibility.loading')}</p>
      ) : !state ? (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertDescription>{t('users.visibility.loadFailed')}</AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-3">
          {isFallback && (
            <SettingsCard tone="warning">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex min-w-0 flex-1 items-start gap-2 text-[13px] leading-relaxed text-foreground">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
                  <span>{t('users.visibility.fallback')}</span>
                </p>
                {canEdit && (
                  <Button type="button" size="sm" disabled={busy} onClick={() => void submit({ mode: state.mode })}>
                    {t('users.visibility.repair')}
                  </Button>
                )}
              </div>
            </SettingsCard>
          )}

          <div
            role="radiogroup"
            aria-label={t('users.visibility.title')}
            aria-disabled={!canEdit || undefined}
            className="space-y-2"
          >
            {MODES.map((mode) => (
              <label
                key={mode}
                className={
                  canEdit
                    ? 'flex min-h-10 cursor-pointer items-center gap-3 text-sm text-foreground'
                    : 'flex min-h-10 items-center gap-3 text-sm text-muted-foreground'
                }
              >
                <input
                  ref={(node) => {
                    if (node) radioRefs.current.set(mode, node);
                    else radioRefs.current.delete(mode);
                  }}
                  type="radio"
                  name={groupName}
                  value={mode}
                  checked={state.mode === mode}
                  disabled={!canEdit || busy}
                  onChange={() => choose(mode)}
                  className="h-4 w-4 shrink-0 accent-primary"
                />
                <span>{t(mode === 'all' ? 'users.visibility.modeAll' : 'users.visibility.modeMembers')}</span>
              </label>
            ))}
          </div>

          {state.envInvalid ? (
            <p className={NOTE_CLASS}>{t('users.visibility.envInvalid')}</p>
          ) : (
            locked && <p className={NOTE_CLASS}>{t('users.visibility.locked')}</p>
          )}
          {!locked && platform && <p className={NOTE_CLASS}>{t('users.visibility.platform')}</p>}
          {!isOwner && <p className={NOTE_CLASS}>{t('users.visibility.adminReadOnly')}</p>}

          {error && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertDescription>{t(`users.visibility.errors.${error}`)}</AlertDescription>
            </Alert>
          )}
        </div>
      )}
      {loadFailed && state && (
        <p className={`mt-2 ${NOTE_CLASS}`}>{t('users.visibility.refreshFailed')}</p>
      )}

      {pending === 'members' && state && (
        <ProjectVisibilityPreviewDialog
          key={previewKey}
          impact={state.impact}
          notice={staleNotice ? t('users.visibility.errors.stale') : undefined}
          busy={busy}
          onConfirm={submitMembers}
          onCancel={closeDialogs}
        />
      )}

      {pending === 'all' && (
        <ConfirmDialog
          title={t('users.visibility.confirmAll.title')}
          message={t('users.visibility.confirmAll.message')}
          confirmLabel={t('users.visibility.confirmAll.confirm')}
          cancelLabel={t('users.visibility.cancel')}
          onConfirm={() => void submit({ mode: 'all' })}
          onCancel={closeDialogs}
        />
      )}
    </SettingsSection>
  );
}
