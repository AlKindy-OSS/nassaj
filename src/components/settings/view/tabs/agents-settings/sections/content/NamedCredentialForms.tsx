import { Loader2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, Input } from '../../../../../../../shared/view/ui';
import { NAME_MAX } from '../../../../../hooks/namedCredentials';

/** The project's touch rule: compact with a mouse, 44px under a finger. */
export const TOUCH_TARGET = '[@media(pointer:coarse)]:min-h-[var(--control-height-touch)]';

/** One line of refusal text, announced when it appears. */
export function RefusalText({ children, id }: { children: ReactNode; id?: string }) {
  return <p id={id} role="alert" className="text-[13px] leading-relaxed text-danger">{children}</p>;
}

type FormShellProps = {
  label: string;
  error: string | null;
  saving: boolean;
  canSave: boolean;
  submitLabel?: string;
  onSubmit: () => void;
  onCancel: () => void;
  children: ReactNode;
};

/** Fields over Save and Cancel; Escape cancels the form and leaves Settings open. */
function FormShell({ label, error, saving, canSave, submitLabel, onSubmit, onCancel, children }: FormShellProps) {
  const { t } = useTranslation('settings');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canSave && !saving) onSubmit();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    onCancel();
  };
  return (
    <form className="max-w-md space-y-3" autoComplete="off" aria-label={label} aria-busy={saving} onSubmit={submit} onKeyDown={onKeyDown}>
      {children}
      {error && <RefusalText>{error}</RefusalText>}
      <div className="flex flex-wrap gap-2">
        <Button data-keep-fill type="submit" size="sm" className={TOUCH_TARGET} disabled={!canSave || saving}>
          {saving && <Loader2 className="animate-spin" aria-hidden="true" />}
          {submitLabel ?? t('credentialGrants.named.save')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className={TOUCH_TARGET} onClick={onCancel}>
          {t('credentialGrants.named.cancel')}
        </Button>
      </div>
    </form>
  );
}

type FieldProps = { label: string; hint: string; children: (ids: { id: string; hintId: string }) => ReactNode };

function Field({ label, hint, children }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-[13px] font-medium text-foreground">{label}</label>
      {children({ id, hintId })}
      <p id={hintId} className="text-[13px] leading-relaxed text-muted-foreground">{hint}</p>
    </div>
  );
}

function NameField({ value, onChange, hint, inputRef }: {
  value: string; onChange: (value: string) => void; hint: string; inputRef: RefObject<HTMLInputElement>;
}) {
  const { t } = useTranslation('settings');
  return (
    <Field label={t('credentialGrants.named.nameLabel')} hint={hint}>
      {({ id, hintId }) => (
        <Input
          ref={inputRef} id={id} type="text" value={value} maxLength={NAME_MAX} aria-describedby={hintId}
          className={`${TOUCH_TARGET} max-md:text-base`} onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

/** Uncontrolled on purpose: the key never enters React state, only the field itself. */
function KeyField({ inputRef, onFilled }: { inputRef: RefObject<HTMLInputElement>; onFilled: (filled: boolean) => void }) {
  const { t } = useTranslation('settings');
  return (
    <Field label={t('credentialGrants.named.keyLabel')} hint={t('credentialGrants.named.keyHint')}>
      {({ id, hintId }) => (
        <Input
          ref={inputRef} id={id} type="password" autoComplete="off" spellCheck={false} dir="ltr" aria-describedby={hintId}
          className={`font-mono ${TOUCH_TARGET}`} onChange={(event) => onFilled(event.target.value.trim() !== '')}
        />
      )}
    </Field>
  );
}

/** The key lives in its field alone: it stays there after a refusal, and leaves with the form once saved. */
function useKeyField() {
  const ref = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const read = () => ref.current?.value.trim() ?? '';
  return { ref, filled, setFilled, read };
}

function useFocusOnMount(ref: RefObject<HTMLInputElement>) {
  useEffect(() => { ref.current?.focus(); }, [ref]);
}

type FormProps = { error: string | null; saving: boolean; onCancel: () => void };

export function AddKeyForm({ onSave, ...shell }: FormProps & { onSave: (name: string, apiKey: string) => void }) {
  const { t } = useTranslation('settings');
  const [name, setName] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const key = useKeyField();
  useFocusOnMount(nameRef);
  return (
    <FormShell
      {...shell} label={t('credentialGrants.named.add')} canSave={key.filled}
      onSubmit={() => onSave(name.trim(), key.read())}
    >
      <NameField value={name} onChange={setName} hint={t('credentialGrants.named.nameHint')} inputRef={nameRef} />
      <KeyField inputRef={key.ref} onFilled={key.setFilled} />
    </FormShell>
  );
}

/** The optional account name is all the device flow needs from this form. */
export function AddSubscriptionForm({ onSave, ...shell }: FormProps & { onSave: (name: string) => void }) {
  const { t } = useTranslation('settings');
  const [name, setName] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  useFocusOnMount(nameRef);
  return (
    <FormShell {...shell} label={t('credentialGrants.named.addSubscription')} canSave
      submitLabel={t('credentialGrants.named.signIn')} onSubmit={() => onSave(name.trim())}>
      <NameField value={name} onChange={setName} hint={t('credentialGrants.named.nameHint')} inputRef={nameRef} />
    </FormShell>
  );
}

export function SetKeyForm({ label, onSave, ...shell }: FormProps & { label: string; onSave: (apiKey: string) => void }) {
  const key = useKeyField();
  useFocusOnMount(key.ref);
  return (
    <FormShell {...shell} label={label} canSave={key.filled} onSubmit={() => onSave(key.read())}>
      <KeyField inputRef={key.ref} onFilled={key.setFilled} />
    </FormShell>
  );
}

/** An empty name returns the credential to its automatic one. */
export function RenameForm({ current, onSave, ...shell }: FormProps & { current: string | null; onSave: (name: string | null) => void }) {
  const { t } = useTranslation('settings');
  const [name, setName] = useState(current ?? '');
  const nameRef = useRef<HTMLInputElement>(null);
  useFocusOnMount(nameRef);
  return (
    <FormShell
      {...shell} label={t('credentialGrants.named.rename')} canSave={name.trim() !== (current ?? '')}
      onSubmit={() => onSave(name.trim() || null)}
    >
      <NameField value={name} onChange={setName} hint={t('credentialGrants.named.renameHint')} inputRef={nameRef} />
    </FormShell>
  );
}
