import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../../../../../../lib/utils';

/** Inline copy button: icon toggles to checkmark for 1 second after click. */
function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation('settings');
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1000);
    });
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={t(copied ? 'harnessInstall.copied' : 'harnessInstall.copy')}
      className="flex-shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {copied
        ? <Check className="h-4 w-4" aria-hidden />
        : <Copy className="h-4 w-4" aria-hidden />}
    </button>
  );
}

/**
 * صفّ واحد: الأمر ثم النسخ ثم الفعل (إن وُجد) في نهايته المنطقية؛ يلتفّ الفعل تحته
 * في الشاشة الضيّقة (basis-48) بدل أن يضغط الأمر أو يفيض. ‏`wrap` يعرض الأمر الطويل كاملاً.
 */
export default function HarnessCommandLine({ command, wrap = false, children }: {
  command: string;
  wrap?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code
        dir="ltr"
        style={{ unicodeBidi: 'isolate' }}
        className={cn(
          'min-w-0 flex-1 basis-48 rounded-md bg-muted px-3 py-2 text-start font-mono text-[13px] text-foreground',
          wrap ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'truncate',
        )}
      >
        {command}
      </code>
      <CopyButton text={command} />
      {children}
    </div>
  );
}
