import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Check, Copy, FolderCheck } from 'lucide-react';

import { confirmPhraseMatches } from '../../../../shared/delete-confirm-phrase';

import { Button } from './Button';
import { Dialog, DialogContent, DialogTitle } from './Dialog';
import { Input } from './Input';
import { useInitialFocus, useRestoreOpenerFocus } from './useDialogFocus';

/** What a hard delete removes (ADR-241 D10 preview counts). */
export interface TypedConfirmCounts {
  sessions: number;
  teamMessages: number;
  peerMessages: number;
  scheduled: number;
}

export interface TypedConfirmDialogProps {
  title?: string;
  message: string;
  /** The phrase to type; compared after the shared normalization (the server re-checks). */
  phrase: string;
  counts?: TypedConfirmCounts;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Called with the text exactly as typed, only once it matches. */
  onConfirm: (typed: string) => void;
  /** Cancel button, Escape and the overlay all call this. */
  onCancel: () => void;
}

const COUNT_KEYS: readonly (keyof TypedConfirmCounts)[] = ['sessions', 'teamMessages', 'peerMessages', 'scheduled'];

/** The non-zero preview counts as one line each; sessions always shown. */
function CountList({ counts }: { counts: TypedConfirmCounts }) {
  const { t } = useTranslation('common');
  const rows = COUNT_KEYS.filter((key) => key === 'sessions' || counts[key] > 0);
  return (
    <div className="mt-3">
      <p className="text-sm font-medium text-foreground">{t('hardDelete.willDelete')}</p>
      <ul className="mt-1 list-disc space-y-0.5 ps-5 text-sm text-muted-foreground">
        {rows.map((key) => <li key={key}>{t(`hardDelete.counts.${key}`, { count: counts[key] })}</li>)}
      </ul>
    </div>
  );
}

/** The phrase as selectable text with a copy button. */
function PhraseBox({ id, phrase }: { id: string; phrase: string }) {
  const { t } = useTranslation('common');
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(phrase);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-muted px-3 py-1.5">
      <bdi id={id} dir="auto" data-testid="typed-confirm-phrase"
        className="min-w-0 flex-1 select-all break-words text-sm font-semibold text-foreground">
        {phrase}
      </bdi>
      <Button type="button" variant="ghost" size="icon" className="shrink-0" onClick={() => void copy()}
        aria-label={t('hardDelete.copyPhrase')} title={t('hardDelete.copyPhrase')}>
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
      </Button>
      <span className="sr-only" role="status" aria-live="polite">{copied ? t('hardDelete.copied') : ''}</span>
    </div>
  );
}

/**
 * B-1880 / ADR-241 D10 — destructive confirmation by typing a phrase. Same
 * shell as `ConfirmDialog` (portal, focus trap, Escape cancels, focus restored
 * to the opener); states what is deleted and that files and attachments stay.
 * The destructive button stays disabled until the normalized input matches;
 * Enter submits only then. Initial focus goes to the input.
 */
export function TypedConfirmDialog({
  title, message, phrase, counts, confirmLabel, cancelLabel, onConfirm, onCancel,
}: TypedConfirmDialogProps) {
  const { t } = useTranslation('common');
  const titleId = useId();
  const messageId = useId();
  const phraseId = useId();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const matches = confirmPhraseMatches(typed, phrase);

  useRestoreOpenerFocus();
  useInitialFocus(inputRef);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (matches) onConfirm(typed);
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent
        role="alertdialog"
        layerClassName="z-[10050]"
        className="w-[calc(100%-2rem)] max-w-md p-5"
        aria-labelledby={title ? titleId : messageId}
        aria-describedby={title ? messageId : undefined}
        data-testid="typed-confirm-dialog"
      >
        <form onSubmit={submit} noValidate>
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive" aria-hidden>
              <AlertTriangle className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              {title && (
                <DialogTitle id={titleId} className="not-sr-only mb-2 text-base font-semibold text-foreground">
                  {title}
                </DialogTitle>
              )}
              <p id={messageId} className="whitespace-pre-line break-words text-sm leading-relaxed text-muted-foreground">
                {message}
              </p>
              {counts && <CountList counts={counts} />}
              <p className="mt-3 flex items-start gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-foreground">
                <FolderCheck className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span>{t('hardDelete.filesKept')}</span>
              </p>
            </div>
          </div>
          <div className="mt-4 space-y-2">
            <label htmlFor={inputId} className="block text-sm font-medium text-foreground">
              {t('hardDelete.typeToConfirm')}
            </label>
            <PhraseBox id={phraseId} phrase={phrase} />
            <Input
              id={inputId}
              ref={inputRef}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              aria-describedby={phraseId}
              aria-invalid={typed.length > 0 && !matches}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              className="text-base sm:text-sm"
            />
          </div>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onCancel}>
              {cancelLabel ?? t('dialog.cancel')}
            </Button>
            <Button type="submit" size="sm" variant="destructive" disabled={!matches}>
              {confirmLabel ?? t('hardDelete.confirm')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default TypedConfirmDialog;
