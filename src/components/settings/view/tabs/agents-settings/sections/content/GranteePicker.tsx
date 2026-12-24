import { Loader2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../../../../../../lib/utils';
import type { GrantMember } from '../../../../../hooks/useCredentialGrants';

type GranteePickerProps = {
  title: string;
  note?: string | null;
  members: GrantMember[];
  grantees: Array<{ userId: number; username: string; declined: boolean }>;
  loading?: boolean;
  saving: boolean;
  disabled: boolean;
  /**
   * Touch-sized targets, focus kept in place after a removal, and the active option kept
   * in view. The one-credential screen (ADR-273 flag off) stays as it was without it.
   */
  comfortable?: boolean;
  onChange: (userIds: number[]) => void;
};

/**
 * Whom a credential is shared with: a combobox (click or type to list the other members,
 * pick one to add) over removable chips. Adding and removing apply at once (owner
 * decision 2026-09-10: no extra step).
 */
export default function GranteePicker({
  title, note, members, grantees, loading = false, saving, disabled, comfortable = false, onChange,
}: GranteePickerProps) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  // Close the list on an outside click.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const grantedIds = grantees.map((grantee) => grantee.userId);
  const candidates = members.filter(
    (m) => !grantedIds.includes(m.id) && m.username.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const activeId = open && candidates[active] ? `${listId}-${candidates[active].id}` : undefined;

  useEffect(() => {
    if (comfortable && activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [comfortable, activeId]);

  const remove = (userId: number) => {
    if (comfortable) rootRef.current?.focus();
    onChange(grantedIds.filter((id) => id !== userId));
  };
  const pick = (member: GrantMember) => {
    setOpen(false);
    setQuery('');
    onChange([...grantedIds, member.id]);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, Math.max(candidates.length - 1, 0)));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === 'Enter' && open && candidates[active]) {
      event.preventDefault();
      pick(candidates[active]);
    } else if (event.key === 'Escape') {
      // preventDefault propagates to the native event so Settings' document handler
      // sees defaultPrevented=true and does not close the whole Settings panel.
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div
      className={cn('space-y-2', comfortable && 'focus:outline-none')}
      ref={rootRef}
      {...(comfortable ? { tabIndex: -1 } : {})}
    >
      <div className="flex items-center gap-2">
        <p id={`${listId}-label`} className="text-[15px] font-medium leading-relaxed text-foreground">
          {title}
        </p>
        {saving && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>
      {note && <p className="text-[13px] leading-relaxed text-muted-foreground">{note}</p>}

      <div className="relative">
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-labelledby={`${listId}-label`}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          placeholder={members.length === 0 && !loading
            ? t('credentialGrants.given.noMembers')
            : t('credentialGrants.given.placeholder')}
          value={query}
          disabled={disabled || members.length === 0}
          onChange={(event) => { setQuery(event.target.value); setOpen(true); setActive(0); }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          {...(comfortable ? { onBlur: () => setOpen(false) } : {})}
          onKeyDown={onKeyDown}
          className={cn(
            'h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60',
            comfortable && '[@media(pointer:coarse)]:h-11',
          )}
        />
        {open && (
          <ul
            id={listId}
            role="listbox"
            {...(comfortable ? { 'aria-labelledby': `${listId}-label` } : {})}
            className="absolute inset-x-0 top-full z-20 mt-1 max-h-56 overflow-auto rounded-md border border-border bg-popover p-1 shadow-md"
          >
            {candidates.length === 0 ? (
              <li className="px-2 py-1.5 text-sm text-muted-foreground">{t('credentialGrants.given.noMatch')}</li>
            ) : candidates.map((member, index) => (
              <li
                key={member.id}
                id={`${listId}-${member.id}`}
                role="option"
                aria-selected={index === active}
                className={cn(
                  'cursor-pointer rounded px-2 py-1.5 text-sm text-foreground',
                  index === active ? 'bg-accent' : 'hover:bg-accent',
                  comfortable && '[overflow-wrap:anywhere] [@media(pointer:coarse)]:py-3',
                )}
                onMouseDown={(event) => { event.preventDefault(); pick(member); }}
                onMouseEnter={() => setActive(index)}
              >
                {member.username}
              </li>
            ))}
          </ul>
        )}
      </div>

      {grantees.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={title}>
          {grantees.map((grantee) => (
            <li
              key={grantee.userId}
              className="flex items-center gap-1 rounded border border-border bg-muted py-0.5 pe-0.5 ps-2 text-[13px] leading-5 text-foreground"
            >
              <span className={comfortable ? '[overflow-wrap:anywhere]' : undefined}>{grantee.username}</span>
              {grantee.declined && (
                <span className="text-[11px] text-muted-foreground">{t('credentialGrants.given.declined')}</span>
              )}
              <button
                type="button"
                className={cn(
                  'rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50',
                  comfortable && 'flex size-6 shrink-0 items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-11',
                )}
                aria-label={t('credentialGrants.given.remove', { member: grantee.username })}
                disabled={disabled}
                onClick={() => remove(grantee.userId)}
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
