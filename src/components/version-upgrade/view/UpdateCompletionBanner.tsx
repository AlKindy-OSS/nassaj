import { AlertTriangle, CheckCircle2, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { automaticReturnI18nArgs, type AutomaticReturn } from "../updateJobClient";

interface UpdateCompletionBannerProps {
  targetVersion: string;
  /** Set when the server returned from that version by itself instead of completing. */
  automaticReturn?: AutomaticReturn;
  onDismiss: () => void;
}

/**
 * The success signal a closed/away update dialog never showed (owner defect,
 * a fleet node, 2026-09). Mounted at the app shell so it survives the
 * modal being closed across the restart; see `useUpdateCompletionNotice`.
 */
export function UpdateCompletionBanner({ targetVersion, automaticReturn, onDismiss }: UpdateCompletionBannerProps) {
  const { t } = useTranslation('common');

  const returned = automaticReturn ? automaticReturnI18nArgs(automaticReturn) : null;
  const Icon = returned ? AlertTriangle : CheckCircle2;

  return (
    <div
      role="status"
      className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${returned
        ? "border-warning/40 bg-card text-foreground shadow-md"
        : "border-green-200 bg-green-50 text-green-800 dark:border-green-800/50 dark:bg-green-950/30 dark:text-green-200"}`}
    >
      <Icon
        aria-hidden="true"
        className={`mt-0.5 h-4 w-4 shrink-0 ${returned ? "text-warning" : "text-green-600 dark:text-green-400"}`}
      />
      <p className="min-w-0 flex-1">
        {returned
          ? t(returned.key, returned.params)
          : t('versionUpdate.completionNotice.message', { version: targetVersion })}
      </p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t(returned ? 'versionUpdate.automaticReturn.dismiss' : 'versionUpdate.completionNotice.dismiss')}
        className={`shrink-0 rounded-md p-1 ${returned
          ? "text-muted-foreground hover:bg-accent hover:text-foreground"
          : "text-green-700 hover:bg-green-100 dark:text-green-300 dark:hover:bg-green-900/40"}`}
      >
        <X aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
