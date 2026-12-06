import type { MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Info, X } from 'lucide-react';

import type { DeepLinkFailure } from './useMentionDeepLink';

type Props = {
  failure: DeepLinkFailure | null;
  statusRef: MutableRefObject<HTMLDivElement | null>;
  onDismiss: () => void;
};

/**
 * ADR-238 §6 failure states. Focus lands here (the chat header shows no
 * session title to focus), so the message is read once and the user stays in
 * the session that opened.
 */
export default function MentionDeepLinkStatus({ failure, statusRef, onDismiss }: Props) {
  const { t } = useTranslation('chat');
  if (!failure) return null;
  return (
    <div
      ref={statusRef}
      role="status"
      tabIndex={-1}
      className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:mx-0"
    >
      <Info className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1">{t(`mentionNotifications.deepLink.${failure}`)}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('mentionNotifications.deepLink.dismiss')}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
