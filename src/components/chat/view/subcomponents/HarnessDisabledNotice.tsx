import { PowerOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** FSI/PDI isolation: a Latin name inside an Arabic sentence keeps its own direction. */
const isolate = (text: string) => `⁨${text}⁩`;

/**
 * ADR-258 D6: the read-only notice for a conversation whose harness the owner
 * turned off, or that cannot start on Windows yet, in place of (or above) the composer. See `harnessComposerMode`.
 */
type HarnessDisabledNoticeProps = { providerName: string; notReadyOnWindows?: boolean };

export default function HarnessDisabledNotice({ providerName, notReadyOnWindows = false }: HarnessDisabledNoticeProps) {
  const { t } = useTranslation('chat');
  return (
    <div className="px-2 sm:px-4">
      <div
        role="status"
        data-harness-disabled-notice
        className="mx-auto mb-2 flex max-w-4xl items-start gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
      >
        <PowerOff className="mt-0.5 h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1 leading-relaxed">
          <p>{t(notReadyOnWindows ? 'harnessDisabled.windowsNotice' : 'harnessDisabled.notice', { provider: isolate(providerName) })}</p>
          <p className="text-muted-foreground">{t('harnessDisabled.next')}</p>
        </div>
      </div>
    </div>
  );
}
