import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';

import { copyTextToClipboard } from '../../../../utils/clipboard';
import { shortMessageId } from '../../utils/messageDisplayIds';

const COPY_SUCCESS_TIMEOUT_MS = 2000;

/**
 * T-2217 — a message's id in short form; clicking copies the full id.
 * Muted and monospace, isolated as LTR so it reads the same in Arabic text.
 */
const MessageIdChip = ({ id, tone }: { id: string; tone?: 'user-bubble' }) => {
  const { t } = useTranslation('chat');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    if (!(await copyTextToClipboard(id))) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), COPY_SUCCESS_TIMEOUT_MS);
  };

  const label = copied
    ? t('copyMessage.idCopied', { defaultValue: 'ID copied' })
    : t('copyMessage.copyId', { defaultValue: 'Copy message ID' });
  const toneClass = tone === 'user-bubble'
    ? 'text-[hsl(var(--user-bubble-muted-foreground,var(--primary-foreground)))] hover:bg-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.1)] hover:text-[hsl(var(--user-bubble-foreground,var(--primary-foreground)))]'
    : 'text-muted-foreground/80 hover:bg-muted hover:text-foreground';

  return (
    <span data-message-id-chip={id} className="inline-flex flex-none">
      <button
        type="button"
        onClick={handleCopy}
        title={`${label}: ${id}`}
        aria-label={`${label}: ${id}`}
        className={`inline-flex min-h-8 items-center gap-1 rounded px-1.5 font-mono text-[10.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${toneClass}`}
      >
        <bdi dir="ltr" className="tabular-nums">{shortMessageId(id)}</bdi>
        {copied && <Check className="h-3 w-3" aria-hidden="true" />}
      </button>
      <span className="sr-only" aria-live="polite">{copied ? label : ''}</span>
    </span>
  );
};

export default MessageIdChip;
