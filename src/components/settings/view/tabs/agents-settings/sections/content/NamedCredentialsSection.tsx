import { AlertTriangle, KeyRound, Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../../../../../../lib/utils';
import { accountTraitsOf, usesCodexDeviceAuth } from '../../../../../../../../shared/harness-capabilities.contract';
import { Button } from '../../../../../../../shared/view/ui';
import { credentialProviderName } from '../../../../../../credential-link/credentialNotLinked';
import { useAuth } from '../../../../../../auth/context/AuthContext';
import { credentialErrorKey, type SharedCredential } from '../../../../../hooks/namedCredentials';
import type { GrantProvider, ReceivedGrant } from '../../../../../hooks/useCredentialGrants';
import { useGrantQuotas } from '../../../../../hooks/useGrantQuotas';
import { SECTION_SCOPE, addScope, type NamedCredentials } from '../../../../../hooks/useNamedCredentials';
import SettingsCard from '../../../../SettingsCard';
import SettingsGroup from '../../../../SettingsGroup';
import SettingsReadFailure from '../../../../SettingsReadFailure';
import SettingsSection from '../../../../SettingsSection';

import { CREDENTIAL_GRANTS_SECTION_ID } from './credentialGrantsAnchor';
import { AddKeyForm, AddSubscriptionForm, RefusalText, TOUCH_TARGET } from './NamedCredentialForms';
import OwnCredentialRow, { type CredentialEditor } from './OwnCredentialRow';
import SharedCredentialRow from './SharedCredentialRow';

const LOST_REASONS = new Set(['grant_unavailable', 'grantor_not_linked', 'selected_credential_unavailable', 'own_settings_credential']);

function WarningNote({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <SettingsCard tone="warning">
      <div className="flex items-start gap-2 text-[13px] leading-relaxed text-warning">
        <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
        <div>
          {title && <p className="font-medium">{title}</p>}
          <p>{children}</p>
        </div>
      </div>
    </SettingsCard>
  );
}

/** The chosen credential can no longer be used: why, and that a choice is needed. */
function LostDefault({ reason }: { reason: string | null }) {
  const { t } = useTranslation('settings');
  const key = reason && LOST_REASONS.has(reason) ? reason : 'other';
  return (
    <WarningNote title={t('credentialGrants.named.lost.title')}>{t(`credentialGrants.named.lost.${key}`)}</WarningNote>
  );
}

/** The place of the section, title included: its title depends on the answer awaited. */
export function CredentialsSkeleton() {
  const { t } = useTranslation('settings');
  return (
    <div role="status" className="space-y-3">
      <span className="sr-only">{t('credentialGrants.named.loading')}</span>
      {['h-7 w-40', 'h-11', 'h-11'].map((size, line) => (
        <div key={line} className={cn('max-w-full animate-pulse rounded-md bg-muted', size)} aria-hidden="true" />
      ))}
    </div>
  );
}

/** The quota endpoints answer per owner, for the owner's first credential only. */
const asReceivedGrant = (row: SharedCredential): ReceivedGrant => ({
  provider: row.requirementUnit, ownerUserId: row.owner.userId, ownerUsername: row.owner.username,
  declined: row.declined, createdAt: row.createdAt ?? '', inUse: row.inUse,
});

/** Why no key can be added now. `refused`: it replaces the form just sent, so it takes its focus. */
function CannotAdd({ id, refused, children }: { id: string; refused: boolean; children: ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (refused) ref.current?.focus(); }, [refused]);
  return (
    <p ref={ref} id={id} tabIndex={-1} className="text-[13px] leading-relaxed text-muted-foreground focus:outline-none">{children}</p>
  );
}

/** Key delivery and subscription login are independent. Both draw from the same allowance. */
function AddCredential({ slot, named, onAdded }: {
  slot: NamedCredentials['overview']['creatable'][number];
  named: NamedCredentials;
  onAdded: (id: string, editor: CredentialEditor) => void;
}) {
  const { t } = useTranslation('settings');
  const { unit } = slot;
  const full = slot.remaining === 0;
  const subscriptions = usesCodexDeviceAuth(unit) && slot.kinds?.includes('subscription');
  const canAddKey = slot.available && !full;
  const refusal = named.failure?.scope === addScope(unit) ? named.failure.code : null;
  const [adding, setAdding] = useState<'key' | 'subscription' | null>(null);
  const keyRef = useRef<HTMLButtonElement>(null);
  const subscriptionRef = useRef<HTMLButtonElement>(null);
  const reasonId = useId();
  if ((adding === 'key' && !canAddKey) || (adding === 'subscription' && (!subscriptions || full))) setAdding(null);

  const close = () => {
    (adding === 'subscription' ? subscriptionRef : keyRef).current?.focus();
    setAdding(null);
    named.clearFailure();
  };
  const toggle = (kind: 'key' | 'subscription') => {
    if (adding === kind) return close();
    named.clearFailure();
    setAdding(kind);
  };
  const save = async (name: string, apiKey: string) => {
    const created = await named.create(unit, name, apiKey);
    if (!created) return;
    setAdding(null);
    if (created.linked) keyRef.current?.focus();
    onAdded(created.id, created.linked ? null : 'key');
  };
  const signIn = async (name: string) => {
    const id = await named.createSubscription(name);
    if (!id) return;
    setAdding(null);
    onAdded(id, 'login');
  };
  const form = { error: refusal && t(credentialErrorKey(refusal)), saving: named.pending !== null, onCancel: close };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {subscriptions && (
          <Button ref={subscriptionRef} type="button" size="sm" variant="outline" className={TOUCH_TARGET}
            disabled={full} aria-expanded={adding === 'subscription'} aria-describedby={full ? reasonId : undefined}
            onClick={() => toggle('subscription')}>
            <Plus aria-hidden="true" />
            {t('credentialGrants.named.addSubscription')}
          </Button>
        )}
        <Button ref={keyRef} type="button" size="sm" variant="outline" className={TOUCH_TARGET}
          disabled={!canAddKey} aria-expanded={adding === 'key'} aria-describedby={canAddKey ? undefined : reasonId}
          onClick={() => toggle('key')}>
          <Plus aria-hidden="true" />
          {t('credentialGrants.named.add')}
        </Button>
      </div>
      {!canAddKey && (
        <CannotAdd id={reasonId} refused={refusal === 'CREDENTIAL_LIMIT_REACHED'}>
          {subscriptions && full ? t('credentialGrants.named.accountLimit')
            : t(slot.available ? credentialErrorKey('CREDENTIAL_LIMIT_REACHED') : 'credentialGrants.named.unavailable')}
        </CannotAdd>
      )}
      {adding === 'key' && <AddKeyForm {...form} onSave={save} />}
      {adding === 'subscription' && <AddSubscriptionForm {...form} onSave={signIn} />}
    </div>
  );
}

function ListTitle({ children, hidden = false }: { children: ReactNode; hidden?: boolean }) {
  return <legend className={hidden ? 'sr-only' : 'text-[15px] font-medium leading-relaxed text-foreground'}>{children}</legend>;
}

type CredentialListsProps = {
  provider: GrantProvider;
  named: NamedCredentials;
  claudeGrantOwnDir?: boolean;
  /** Under a vendor's name in the Vendors tab: that name is the title, and nothing opens by itself. */
  underVendor?: boolean;
  /** What the member runs on may have changed: other sections that show it read it again. */
  onDefaultChanged?: () => void;
};

type ListProps = CredentialListsProps & { group: string; choose: (id: string) => void };

/** What the member owns for this agent, each with its panel, and the way to add another. */
function OwnCredentials({ provider, group, named, claudeGrantOwnDir, underVendor, choose, onDefaultChanged }: ListProps) {
  const { t } = useTranslation('settings');
  const own = named.overview.own.filter((row) => row.requirementUnit === provider);
  const slot = named.overview.creatable.find((row) => row.requirementUnit === provider);
  // A single credential opens on its sharing, as the screen did before it had names.
  const [openIds, setOpenIds] = useState<string[]>(() => (own.length === 1 && !underVendor ? [own[0].id] : []));
  const [editing, setEditing] = useState<{ id: string; editor: CredentialEditor } | null>(null);
  const listRef = useRef<HTMLFieldSetElement>(null);

  const toggle = (id: string) => {
    setOpenIds((ids) => (ids.includes(id) ? ids.filter((open) => open !== id) : [...ids, id]));
    setEditing(null);
  };
  const onAdded = (id: string, editor: CredentialEditor) => {
    setOpenIds((ids) => [...ids, id]);
    if (editor) setEditing({ id, editor });
  };

  return (
    <fieldset ref={listRef} tabIndex={-1} className="min-w-0 space-y-2 focus:outline-none">
      <ListTitle hidden={underVendor}>{t('credentialGrants.named.ownTitle')}</ListTitle>
      <SettingsGroup as="ul">
        {own.map((credential) => (
          <OwnCredentialRow
            key={credential.id} credential={credential} provider={provider} group={group} named={named}
            keyDeliverable={slot?.available === true}
            shareNote={claudeGrantOwnDir && accountTraitsOf(credential.unit)?.ownDirGrants ? t('credentialGrants.given.ownDirNote') : null}
            open={openIds.includes(credential.id)} onToggle={() => toggle(credential.id)}
            editor={editing?.id === credential.id ? editing.editor : null}
            onEdit={(editor) => setEditing(editor && { id: credential.id, editor })}
            onChoose={() => choose(credential.id)}
            onRemoved={() => { listRef.current?.focus(); onDefaultChanged?.(); }}
          />
        ))}
      </SettingsGroup>
      {slot && <AddCredential slot={slot} named={named} onAdded={onAdded} />}
    </fieldset>
  );
}

/** What other members share for this agent, and what running on it means. */
function SharedCredentials({ provider, group, named, claudeGrantOwnDir, underVendor, choose, onDefaultChanged }: ListProps) {
  const { t } = useTranslation('settings');
  const { user } = useAuth();
  const shared = named.overview.shared.filter((row) => row.requirementUnit === provider);
  const quotas = useGrantQuotas(provider, user?.id, shared.filter((row) => row.isPrimary).map(asReceivedGrant));
  const inUse = shared.find((row) => row.inUse);
  // An extra Anthropic key always runs in the member's own Claude folder (ADR-273 §3.4).
  const ownDir = inUse?.unit === 'vendor:anthropic' || (claudeGrantOwnDir && accountTraitsOf(inUse?.unit)?.ownDirGrants);
  const ownDirNote = ownDir ? 'credentialGrants.received.inUseOwnDir' : 'credentialGrants.received.inUse';
  if (shared.length === 0) return null;

  return (
    <fieldset className="min-w-0 space-y-2">
      <ListTitle>{t('credentialGrants.received.title')}</ListTitle>
      {inUse && (
        <WarningNote>
          {t(underVendor ? 'credentialGrants.named.vendorInUse' : ownDirNote, { owner: inUse.owner.username })}
        </WarningNote>
      )}
      <SettingsGroup as="ul">
        {shared.map((credential) => (
          <SharedCredentialRow
            key={credential.id} credential={credential} group={group} named={named}
            quota={credential.isPrimary ? quotas.get(credential.owner.userId) : undefined}
            onChoose={() => choose(credential.id)}
            onAnswer={(declined) => {
              void named.respond(credential.id, declined).then((done) => { if (done) onDefaultChanged?.(); });
            }}
          />
        ))}
      </SettingsGroup>
    </fieldset>
  );
}

/** One unit's credentials, own and shared, under one choice of default. */
export function CredentialLists(props: CredentialListsProps) {
  const { provider, named, onDefaultChanged } = props;
  const choice = named.overview.defaults[provider];
  const lists: ListProps = {
    ...props,
    group: `credential-default-${provider}`,
    choose: (id) => {
      void named.setDefault(provider, id).then((done) => { if (done) onDefaultChanged?.(); });
    },
  };
  return (
    <>
      {choice?.lost && <LostDefault reason={choice.reason} />}
      <OwnCredentials {...lists} />
      <SharedCredentials {...lists} />
    </>
  );
}

/** What every place that lists credentials shows once: a failed read, or a credential now gone. */
export function CredentialsBody({ named, children }: { named: NamedCredentials; children: ReactNode }) {
  const { t } = useTranslation('settings');
  if (named.phase === 'failed') {
    return <SettingsReadFailure message={t('credentialGrants.named.loadFailed')} retry={() => { void named.reload(); }} />;
  }
  return (
    <div className="space-y-6" aria-busy={named.pending !== null}>
      {named.failure?.scope === SECTION_SCOPE && <RefusalText>{t(credentialErrorKey(named.failure.code))}</RefusalText>}
      {children}
    </div>
  );
}

/**
 * ADR-273 P2: the member's named credentials for one agent. Each is shared on its own; the
 * selected one runs their new conversations, whether it is theirs or shared with them.
 */
export default function NamedCredentialsSection(props: CredentialListsProps) {
  const { t } = useTranslation('settings');
  return (
    // `anchorId`: the target of "ask a member to share" (CREDENTIAL_NOT_LINKED, T-2083).
    <SettingsSection
      title={t('credentialGrants.named.heading', { agent: credentialProviderName(props.provider) })} icon={KeyRound} level="section" anchorId={CREDENTIAL_GRANTS_SECTION_ID}
      description={props.named.phase === 'on' ? t('credentialGrants.named.intro') : undefined}
    >
      <CredentialsBody named={props.named}><CredentialLists {...props} /></CredentialsBody>
    </SettingsSection>
  );
}
