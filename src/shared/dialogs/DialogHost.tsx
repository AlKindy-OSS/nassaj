import { ConfirmDialog } from '../view/ui/ConfirmDialog';
import { TypedConfirmDialog } from '../view/ui/TypedConfirmDialog';

import { useDialogs } from './dialogService';

/**
 * Renders the head of the dialog queue (T-2039). Mount once, above the auth
 * gate, so dialogs raised on login screens are shown too. A `typed` request
 * (B-1880) renders the typed-phrase confirmation instead.
 */
export function DialogHost() {
  const { current, settle } = useDialogs();
  if (!current) return null;
  if (current.kind === 'typed') {
    return (
      <TypedConfirmDialog
        key={current.id}
        title={current.title}
        message={current.message}
        phrase={current.phrase ?? ''}
        counts={current.counts}
        confirmLabel={current.confirmLabel}
        cancelLabel={current.cancelLabel}
        onConfirm={(typed) => settle(current.id, true, typed)}
        onCancel={() => settle(current.id, false)}
      />
    );
  }
  return (
    <ConfirmDialog
      key={current.id}
      variant={current.kind}
      title={current.title}
      message={current.message}
      code={current.code}
      confirmLabel={current.confirmLabel}
      cancelLabel={current.cancelLabel}
      tone={current.tone}
      onConfirm={() => settle(current.id, true)}
      onCancel={() => settle(current.id, false)}
    />
  );
}

export default DialogHost;
