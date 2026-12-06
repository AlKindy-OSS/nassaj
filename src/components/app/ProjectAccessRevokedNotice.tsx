import { Info, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

type ProjectAccessRevokedNoticeProps = {
  /** Display names captured before the projects left the list. */
  names: string[];
  onDismiss: () => void;
};

/** Quotes each name and joins with the language's list comma (Arabic uses «،»). */
function formatNames(names: string[], language: string): string {
  const separator = /^(ar|fa|ur)\b/.test(language) ? '، ' : ', ';
  return names.map((name) => `"${name}"`).join(separator);
}

/**
 * Non-blocking shell notice after an access revoke (T-2123 / ADR-233): says
 * which project(s) left the member's list, since the app has just sent them
 * home without asking. A polite live region; it stays until dismissed.
 */
export default function ProjectAccessRevokedNotice({ names, onDismiss }: ProjectAccessRevokedNoticeProps) {
  const { t, i18n } = useTranslation('common');
  if (names.length === 0) return null;

  const message = names.length === 1
    ? t('projectAccessRevoked.single', { name: names[0] })
    : t('projectAccessRevoked.multiple', { names: formatNames(names, i18n.language) });

  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-lg border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-md"
    >
      <Info aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <p className="min-w-0 flex-1 break-words leading-relaxed">{message}</p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('projectAccessRevoked.dismiss')}
        className="relative -m-1 flex h-8 w-8 shrink-0 after:absolute after:-inset-1.5 after:content-[''] items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
