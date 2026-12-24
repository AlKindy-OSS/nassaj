/**
 * ADR-273 — the account a server frame speaks about: `lostCredential`, `selectionLost.credential`, or
 * the one a provider refused. It keeps the last name of a deleted account, which the picker's list
 * no longer has. No React here.
 */
export type CredentialRef = {
  id: string;
  label: string;
  kind: 'api_key' | 'subscription' | null;
  /** Set only for an account another member shares. */
  ownerUsername: string | null;
  /** The owner took it back: `label` is then the provider's name alone, never the owner's name for it. */
  formerShare: boolean;
};

const textOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

export function readCredentialRef(value: unknown): CredentialRef | null {
  if (!value || typeof value !== 'object') return null;
  const { id, label, kind, ownerUsername, formerShare } = value as Record<string, unknown>;
  const ref = textOf(id);
  if (!ref) return null;
  return {
    id: ref,
    label: textOf(label) ?? '',
    kind: kind === 'api_key' || kind === 'subscription' ? kind : null,
    ownerUsername: textOf(ownerUsername),
    formerShare: formerShare === true,
  };
}
