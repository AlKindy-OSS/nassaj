import { useTranslation } from 'react-i18next';

interface ToolExitCodeResultProps {
  toolId?: string;
  exitCode: number;
  content: string;
}

/**
 * B-1857: a command that exited non-zero but printed output (e.g. a pipeline whose
 * last `grep` matched nothing). The output is the useful part, so it renders as a
 * normal result with a muted exit-code badge instead of a red error box.
 */
export default function ToolExitCodeResult({ toolId, exitCode, content }: ToolExitCodeResultProps) {
  const { t } = useTranslation('chat');
  return (
    <div id={`tool-result-${toolId}`} className="mt-2 scroll-mt-4 rounded border border-border/60 bg-muted/30 p-3">
      <span className="mb-2 inline-flex w-fit items-center rounded border border-border px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
        {t('tools.exitCodeBadge', { code: exitCode, defaultValue: 'Exit code {{code}}' })}
      </span>
      <pre dir="ltr" className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-start font-mono text-xs text-foreground">
        {content}
      </pre>
    </div>
  );
}
