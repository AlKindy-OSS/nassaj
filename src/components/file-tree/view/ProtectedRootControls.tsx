/**
 * ADR-244 (T-2162): the file panel's controls for a protected project root —
 * the identity-check action under the "protected folder" message, and the
 * compact banner while the root is open for reading.
 */
import { Loader2, LockOpen, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '../../../shared/view/ui';
import { formatUnlockTime } from '../utils/protectedRootUnlock';

export type ProtectedRootUnlockView = {
  /** The server's `unlockable` flag on the 403 refusal. */
  unlockable: boolean;
  busy: boolean;
  /** Epoch ms when the read-only unlock ends; null while locked. */
  unlockedUntil: number | null;
  /** A translated refusal to show next to the action. */
  errorMessage: string | null;
  onUnlock: () => void;
  onLock: () => void;
};

function UnlockError({ message }: { message: string | null }) {
  if (!message) return null;
  return <p role="alert" className="mt-2 text-xs text-destructive">{message}</p>;
}

/** The action under the protected-folder message; nothing unless the server allows an unlock. */
export function ProtectedRootUnlockAction({ view }: { view: ProtectedRootUnlockView }) {
  const { t } = useTranslation();
  if (!view.unlockable) return null;
  return (
    <div className="mt-4 flex flex-col items-center">
      <Button size="sm" variant="outline" onClick={view.onUnlock} disabled={view.busy}>
        {view.busy ? <Loader2 className="animate-spin" aria-hidden /> : <ShieldCheck aria-hidden />}
        {t('fileTree.unlockAction')}
      </Button>
      <UnlockError message={view.errorMessage} />
    </div>
  );
}

/** The read-only banner shown above the tree while the root is unlocked. */
export function ProtectedRootUnlockedBanner({ view }: { view: ProtectedRootUnlockView }) {
  const { t, i18n } = useTranslation();
  if (view.unlockedUntil === null) return null;
  return (
    <div className="mb-1">
      <div
        role="status"
        className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-xs text-amber-900 dark:text-amber-100"
      >
        <LockOpen className="h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <span className="min-w-0 flex-1 truncate">
          {t('fileTree.unlockedUntil', { time: formatUnlockTime(view.unlockedUntil, i18n.language) })}
        </span>
        <button
          type="button"
          onClick={view.onLock}
          disabled={view.busy}
          className="flex-shrink-0 rounded px-1.5 py-0.5 font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
        >
          {t('fileTree.lockNow')}
        </button>
      </div>
      <UnlockError message={view.errorMessage} />
    </div>
  );
}
