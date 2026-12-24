/**
 * ModelListNotice.tsx — B-2133: says that a provider's model list did not load, with a way to try
 * again. One notice for every place that offers models: the new-chat picker, the composer's
 * switcher and the /models panel.
 */
import { useRef, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ProviderModelsDefinition } from '../../../../types/app';
import { isolateBidi } from '../../../quick-settings-panel/subscriptionHelpers';
import { offersDefaultOnly, type ProviderModelStatus } from '../../hooks/providerModelOffers';

type ModelListNoticeProps = {
  provider: string;
  /** The provider's name as the surrounding list shows it. */
  name: string;
  status: ProviderModelStatus | undefined;
  /** The rows offered meanwhile: they decide what the sentence can promise. */
  offered: ProviderModelsDefinition | undefined;
  onRetry: () => Promise<void>;
  /** Announces itself; off where the surface has one announcement for all its lists. */
  isLive?: boolean;
  className?: string;
};

export default function ModelListNotice({
  provider, name, status, offered, onRetry, isLive = true, className = '',
}: ModelListNoticeProps) {
  const { t } = useTranslation('chat');
  // Kept on screen while the retry runs, so the button under the finger or the focus stays.
  const [isRetrying, setIsRetrying] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (status !== 'failed' && !isRetrying) return null;

  const isDefaultOnly = offersDefaultOnly(provider) && (offered?.OPTIONS.length ?? 0) <= 1;
  const retry = async () => {
    const button = buttonRef.current;
    if (isRetrying || !button) return;
    const surface = button.closest('[data-model-surface], [role="dialog"]');
    setIsRetrying(true);
    try {
      await onRetry();
    } finally {
      const hadFocus = document.activeElement === button;
      setIsRetrying(false);
      // The list came and the button went: the keyboard stays in the same surface.
      window.setTimeout(() => {
        if (hadFocus && !button.isConnected) surface?.querySelector<HTMLElement>('input, button')?.focus();
      });
    }
  };

  return (
    <div
      role={isLive ? 'status' : undefined}
      data-testid="models-failed"
      className={`flex items-start gap-2 text-xs leading-5 text-foreground ${className}`.trim()}
    >
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p>{t(isDefaultOnly ? 'modelList.failedDefaultOnly' : 'modelList.failed', { name: isolateBidi(name) })}</p>
        <button
          ref={buttonRef}
          type="button"
          onClick={() => void retry()}
          onKeyDown={(event) => {
            // The list around it answers Enter by choosing the highlighted model.
            if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
          }}
          aria-disabled={isRetrying}
          aria-label={isRetrying ? undefined : t('modelList.retryLabel', { name: isolateBidi(name) })}
          className="mt-1 inline-flex min-h-7 items-center rounded border border-border/60 bg-muted/40 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:opacity-60 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3"
        >
          {isRetrying ? t('modelList.retrying') : t('modelList.retry')}
        </button>
      </div>
    </div>
  );
}
