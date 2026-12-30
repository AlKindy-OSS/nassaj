import { ChevronDown } from 'lucide-react';
import { lazy, Suspense, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { usesCodexDeviceAuth } from '../../../../../../../../shared/harness-capabilities.contract';
import { cn } from '../../../../../../../lib/utils';
import { Button } from '../../../../../../../shared/view/ui';
import { isolateBidi } from '../../../../../../quick-settings-panel/subscriptionHelpers';
import { credentialErrorKey, type OwnCredential } from '../../../../../hooks/namedCredentials';
import type { NamedCredentials } from '../../../../../hooks/useNamedCredentials';
import StatusBadge from '../../../../StatusBadge';

import CredentialChoiceRow from './CredentialChoiceRow';
import DeleteCredentialDialog from './DeleteCredentialDialog';
import GranteePicker from './GranteePicker';
import GrantUsageLog from './GrantUsageLog';
import { RefusalText, RenameForm, SetKeyForm, TOUCH_TARGET } from './NamedCredentialForms';

export type CredentialEditor = 'rename' | 'key' | 'login' | null;

const ProviderLoginModal = lazy(() => import('../../../../../../provider-auth/view/ProviderLoginModal'));
const NAMES_SHOWN = 3;

const listSeparator = (language: string): string => {
  if (language.startsWith('ar')) return '، ';
  return /^(ja|zh)/.test(language) ? '、' : ', ';
};

/** «hadeel, jalal, sami +4»: the row names a few; the panel lists everyone. */
function useSharedWith(credential: OwnCredential): string {
  const { t, i18n } = useTranslation('settings');
  const names = credential.grantees.map((grantee) => isolateBidi(grantee.username));
  if (names.length === 0) return t('credentialGrants.named.notShared');
  const shown = names.slice(0, NAMES_SHOWN).join(listSeparator(i18n.language));
  const more = names.length > NAMES_SHOWN ? ` ${isolateBidi(`+${names.length - NAMES_SHOWN}`)}` : '';
  return t('credentialGrants.named.sharedWith', { members: `${shown}${more}` });
}

function Badges({ credential }: { credential: OwnCredential }) {
  const { t } = useTranslation('settings');
  return (
    <>
      {credential.kind && <StatusBadge>{t(`credentialGrants.named.kind.${credential.kind}`)}</StatusBadge>}
      {!credential.linked && (
        <StatusBadge tone="warning">
          {t(credential.isPrimary || credential.kind === 'subscription' ? 'credentialGrants.named.notLinked' : 'credentialGrants.named.noKey')}
        </StatusBadge>
      )}
    </>
  );
}

type OwnCredentialRowProps = {
  credential: OwnCredential;
  provider: string;
  group: string;
  named: NamedCredentials;
  /** False while this agent's keys cannot be delivered: the key stays as it is. */
  keyDeliverable: boolean;
  /** ADR-248: what sharing this one means for both sides, when there is something to say. */
  shareNote: string | null;
  open: boolean;
  onToggle: () => void;
  editor: CredentialEditor;
  onEdit: (editor: CredentialEditor) => void;
  onChoose: () => void;
  onRemoved: () => void;
};

/** Rename, key and delete, with the open editor under them. */
function OwnCredentialActions({ credential, named, keyDeliverable, editor, onEdit, onRemoved }: Pick<
  OwnCredentialRowProps, 'credential' | 'named' | 'keyDeliverable' | 'editor' | 'onEdit' | 'onRemoved'
>) {
  const { t } = useTranslation('settings');
  const [confirming, setConfirming] = useState(false);
  const renameRef = useRef<HTMLButtonElement>(null);
  const keyRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const { id } = credential;
  const subscription = credential.kind === 'subscription';
  const deviceLogin = subscription && usesCodexDeviceAuth(credential.unit) && credential.isPrimary === false && !!id;
  const keyText = t(credential.linked ? 'credentialGrants.named.replaceKey' : 'credentialGrants.named.addKey');
  const refusal = named.failure?.scope === id ? t(credentialErrorKey(named.failure.code)) : null;
  const form = { error: refusal, saving: named.pending === id };

  const edit = (next: CredentialEditor) => {
    named.clearFailure();
    onEdit(editor === next ? null : next);
  };
  const close = () => {
    (editor === 'key' ? keyRef : renameRef).current?.focus();
    named.clearFailure();
    onEdit(null);
  };
  const closeLogin = () => {
    onEdit(null);
    keyRef.current?.focus();
    void named.refresh();
  };
  const saved = (done: boolean | null) => {
    if (!done) return;
    (editor === 'key' ? keyRef : renameRef).current?.focus();
    onEdit(null);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Button ref={renameRef} type="button" size="sm" variant="outline" className={TOUCH_TARGET}
          aria-expanded={editor === 'rename'} onClick={() => edit('rename')}>
          {t('credentialGrants.named.rename')}
        </Button>
        {!credential.isPrimary && (
          <>
            {deviceLogin && (
              <Button ref={keyRef} type="button" size="sm" variant="outline" className={TOUCH_TARGET}
                aria-haspopup="dialog" onClick={() => edit('login')}>
                {t(credential.linked ? 'credentialGrants.named.signInAgain' : 'credentialGrants.named.signIn')}
              </Button>
            )}
            {!subscription && (
              <Button ref={keyRef} type="button" size="sm" variant="outline" className={TOUCH_TARGET}
                aria-expanded={editor === 'key'} disabled={!keyDeliverable} onClick={() => edit('key')}>
                {keyText}
              </Button>
            )}
            <Button ref={deleteRef} type="button" size="sm" variant="outline" className={cn(TOUCH_TARGET, 'text-danger hover:text-danger')}
              onClick={() => { named.clearFailure(); onEdit(null); setConfirming(true); }}>
              {t('credentialGrants.named.delete')}
            </Button>
          </>
        )}
      </div>
      {editor === 'rename' && (
        <RenameForm {...form} current={credential.displayName} onCancel={close}
          onSave={(name) => { void named.rename(id, name).then(saved); }} />
      )}
      {deviceLogin && editor === 'login' && (
        <Suspense fallback={<p role="status">{t('credentialGrants.named.waitForSignIn')}</p>}>
          <ProviderLoginModal isOpen provider="codex" credential={credential}
            onClose={closeLogin} onComplete={() => { void named.refresh(); }} />
        </Suspense>
      )}
      {!subscription && editor === 'key' && (
        <SetKeyForm {...form} label={keyText} onCancel={close}
          onSave={(apiKey) => { void named.setSecret(id, apiKey).then(saved); }} />
      )}
      {confirming && (
        <DeleteCredentialDialog
          credential={credential} named={named} onRemoved={onRemoved}
          onKept={() => { setConfirming(false); deleteRef.current?.focus(); }}
        />
      )}
    </div>
  );
}

/** One of the member's own credentials; its panel shares, renames, re-keys and deletes it. */
export default function OwnCredentialRow(props: OwnCredentialRowProps) {
  const { credential, provider, group, named, shareNote, open, onToggle, editor, onChoose } = props;
  const { t } = useTranslation('settings');
  const { id, label, grantees } = credential;
  const sharedWith = useSharedWith(credential);
  const rowId = `credential-${id}`;
  const refusal = named.failure?.scope === id && !editor ? named.failure.code : null;

  return (
    <CredentialChoiceRow
      group={group} rowId={rowId} name={label} checked={credential.inUse}
      unusable={!credential.isPrimary && !credential.linked} onChoose={onChoose}
      badges={<Badges credential={credential} />}
      detail={sharedWith}
      action={(
        <Button type="button" size="sm" variant="ghost" className={TOUCH_TARGET} onClick={onToggle}
          aria-expanded={open} aria-controls={open ? `${rowId}-panel` : undefined}
          aria-label={t('credentialGrants.named.manageNamed', { name: label })}>
          {t('credentialGrants.named.manage')}
          <ChevronDown className={cn('transition-transform', open && 'rotate-180')} aria-hidden="true" />
        </Button>
      )}
    >
      {refusal && <div className="ps-7"><RefusalText>{t(credentialErrorKey(refusal))}</RefusalText></div>}
      <p role="status" className={named.notice?.scope === id ? 'ps-7 text-[13px] leading-relaxed text-success' : 'sr-only'}>
        {named.notice?.scope === id && t(`credentialGrants.named.notice.${named.notice.key}`)}
      </p>
      {open && (
        <div id={`${rowId}-panel`} role="group" aria-labelledby={`${rowId}-name`} className="space-y-4 pb-3 ps-7">
          <OwnCredentialActions {...props} />
          <GranteePicker
            comfortable
            title={t('credentialGrants.named.shareWith')}
            note={shareNote}
            members={named.overview.members}
            grantees={grantees}
            saving={named.pending === id}
            disabled={false}
            onChange={(userIds) => { void named.setGrantees(id, userIds); }}
          />
          {grantees.length > 0 && <GrantUsageLog provider={provider} credentialId={id} />}
        </div>
      )}
    </CredentialChoiceRow>
  );
}
