type CodeEditorFooterProps = {
  content: string;
  linesLabel: string;
  charactersLabel: string;
  shortcutsLabel: string;
  openFullLabel?: string;
  onOpenFull?: () => void;
};

export default function CodeEditorFooter({
  content,
  linesLabel,
  charactersLabel,
  shortcutsLabel,
  openFullLabel,
  onOpenFull,
}: CodeEditorFooterProps) {
  return (
    <div className="flex flex-shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted px-3 py-1.5">
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <span>
          {linesLabel} {content.split('\n').length}
        </span>
        <span>
          {charactersLabel} {content.length}
        </span>
      </div>

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {shortcutsLabel}
        {onOpenFull && (
          <button type="button" className="min-h-7 rounded px-1 text-foreground underline underline-offset-2 hover:bg-accent" onClick={onOpenFull}>
            {openFullLabel}
          </button>
        )}
      </div>
    </div>
  );
}
