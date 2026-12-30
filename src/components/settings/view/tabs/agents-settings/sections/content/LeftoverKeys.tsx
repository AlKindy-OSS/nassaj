import { KeyRound } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../../../../../../lib/utils';
import { Button } from '../../../../../../../shared/view/ui';
import { SECTION_SCOPE, type NamedCredentials } from '../../../../../hooks/useNamedCredentials';
import { credentialErrorKey, type LeftoverKey } from '../../../../../hooks/namedCredentials';
import SettingsGroup from '../../../../SettingsGroup';
import SettingsSection from '../../../../SettingsSection';

import DeleteCredentialDialog from './DeleteCredentialDialog';
import { RefusalText, TOUCH_TARGET } from './NamedCredentialForms';

type LeftoverRowProps = { item: LeftoverKey; vendor?: string; named: NamedCredentials; onRemoved: () => void };

function LeftoverRow({ item, vendor, named, onRemoved }: LeftoverRowProps) {
  const { t } = useTranslation('settings');
  const [confirming, setConfirming] = useState(false);
  const deleteRef = useRef<HTMLButtonElement>(null);
  return (
    <li className="space-y-1 py-1.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]"><bdi>{item.label}</bdi></p>
          {vendor && <p className="text-[13px] leading-relaxed text-muted-foreground"><bdi>{vendor}</bdi></p>}
        </div>
        <Button ref={deleteRef} type="button" size="sm" variant="outline"
          className={cn(TOUCH_TARGET, 'shrink-0 text-danger hover:text-danger')}
          aria-label={t('credentialGrants.named.deleteNamed', { name: item.label })}
          onClick={() => { named.clearFailure(); setConfirming(true); }}>
          {t('credentialGrants.named.delete')}
        </Button>
      </div>
      {named.failure?.scope === item.id && !confirming && <RefusalText>{t(credentialErrorKey(named.failure.code))}</RefusalText>}
      {confirming && (
        <DeleteCredentialDialog
          credential={item} named={named} onRemoved={onRemoved}
          onKept={() => { setConfirming(false); deleteRef.current?.focus(); }}
        />
      )}
    </li>
  );
}

/**
 * Extra credentials stored before named credentials were turned off on this server: they run
 * nothing now, and their owner can still delete them (ADR-273 §5, `removable`).
 */
export default function LeftoverKeys({ named, vendors }: {
  named: NamedCredentials;
  /** The units shown here; a name is given where the place itself does not say whose key it is. */
  vendors: ReadonlyArray<{ unit: string; company?: string }>;
}) {
  const { t } = useTranslation('settings');
  const listRef = useRef<HTMLDivElement>(null);
  const items = named.overview.removable.filter((item) => vendors.some((vendor) => vendor.unit === item.requirementUnit));
  // Deleting the last one must leave a place that says so, and that can hold focus.
  const [previousCopy, setPreviousCopy] = useState<string | null>(null);
  const copy = items.length === 0 ? previousCopy
    : items.some((item) => item.kind === 'subscription') ? 'leftoverAccounts' : 'leftover';
  if (copy !== previousCopy) setPreviousCopy(copy);
  if (!copy) return null;

  return (
    <SettingsSection
      title={t(`credentialGrants.named.${copy}.title`)} icon={KeyRound}
      description={items.length > 0 ? t(`credentialGrants.named.${copy}.intro`) : undefined}
    >
      <div ref={listRef} tabIndex={-1} className="space-y-2 focus:outline-none">
        {named.failure?.scope === SECTION_SCOPE && <RefusalText>{t(credentialErrorKey(named.failure.code))}</RefusalText>}
        <SettingsGroup as="ul">
          {items.map((item) => (
            <LeftoverRow key={item.id} item={item} named={named}
              vendor={vendors.find((vendor) => vendor.unit === item.requirementUnit)?.company}
              onRemoved={() => listRef.current?.focus()} />
          ))}
        </SettingsGroup>
        {items.length === 0 && (
          <p role="status" className="text-[13px] leading-relaxed text-muted-foreground">{t(`credentialGrants.named.${copy}.none`)}</p>
        )}
      </div>
    </SettingsSection>
  );
}
