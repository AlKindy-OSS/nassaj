import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../../../../shared/view/ui';
import type { ProjectVisibilityImpact } from '../../../hooks/useProjectVisibility';
import SettingsCard from '../../SettingsCard';

/** What the owner chose in the preview; sent only with a switch to 'members'. */
export type ProjectVisibilityPreviewChoice = {
  seedLaunchers: boolean;
  revokeShareLinks: boolean;
};

type ProjectVisibilityPreviewDialogProps = {
  impact?: ProjectVisibilityImpact;
  /** Shown above the preview after a stale-plan refusal (the numbers changed). */
  notice?: string;
  busy: boolean;
  onConfirm: (choice: ProjectVisibilityPreviewChoice) => void;
  onCancel: () => void;
};

type OptionCheckboxProps = {
  label: ReactNode;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
};

/**
 * Wraps a trailing parenthesised count (e.g. «(3 شخص)») in a no-wrap span so a
 * narrow screen never breaks inside the parentheses (B-1833a). Other text passes through.
 */
function keepCountTogether(text: string): ReactNode {
  const match = /^(.*\S)\s+(\([^()]+\))$/.exec(text);
  if (!match) return text;
  return (
    <>
      {match[1]} <span className="whitespace-nowrap">{match[2]}</span>
    </>
  );
}

function OptionCheckbox({ label, checked, disabled, onChange }: OptionCheckboxProps) {
  const id = useId();
  return (
    <label htmlFor={id} className="flex cursor-pointer items-start gap-2 text-sm text-foreground">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
      />
      <span>{label}</span>
    </label>
  );
}

/**
 * Confirmation for switching to members-only visibility (ADR-233). Shows the
 * impact the server computed; both options (seed previous launchers, revoke
 * live share links) start OFF so nothing is granted or cut without a tick.
 * The losing-access and zero-projects counts follow the seed choice; the
 * losing-access line is hidden when an older server does not send it. A
 * member left with no project is warned about, never blocked. Rendered as an
 * `alertdialog`, like the switch back to 'all', since both change access.
 */
export default function ProjectVisibilityPreviewDialog({
  impact,
  notice,
  busy,
  onConfirm,
  onCancel,
}: ProjectVisibilityPreviewDialogProps) {
  const { t } = useTranslation('settings');
  const [seedLaunchers, setSeedLaunchers] = useState(false);
  const [revokeShareLinks, setRevokeShareLinks] = useState(false);

  const zeroProjects = impact
    ? seedLaunchers ? impact.membersWithZeroProjectsAfterSeed : impact.membersWithZeroProjects
    : 0;
  const losingAccess = seedLaunchers ? impact?.membersLosingAccessAfterSeed : impact?.membersLosingAccess;
  const hasShareLinks = Boolean(impact && impact.activeShareLinks > 0);

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onCancel(); }}>
      <DialogContent
        role="alertdialog"
        layerClassName="z-[10050]"
        className="w-[calc(100%-2rem)] max-w-md p-5 text-start"
      >
        <DialogTitle className="not-sr-only mb-3 text-base font-semibold text-foreground">
          {t('users.visibility.preview.title')}
        </DialogTitle>

        <div className="space-y-3">
          {notice && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertDescription>{notice}</AlertDescription>
            </Alert>
          )}

          {impact ? (
            <ul className="list-disc space-y-1 ps-5 text-sm leading-relaxed text-foreground">
              {typeof losingAccess === 'number' && (
                <li className="font-semibold">
                  {t('users.visibility.preview.membersLosingAccess', { count: losingAccess })}
                </li>
              )}
              <li>{t('users.visibility.preview.zeroProjects', { count: zeroProjects })}</li>
              <li>{t('users.visibility.preview.noMembers', { count: impact.projectsWithoutMembers })}</li>
              <li>{t('users.visibility.preview.shareLinks', { count: impact.activeShareLinks })}</li>
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t('users.visibility.preview.unavailable')}</p>
          )}

          {zeroProjects > 0 && (
            <SettingsCard tone="warning">
              <p className="flex items-start gap-2 text-[13px] leading-relaxed text-foreground">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
                <span>{t('users.visibility.preview.zeroWarning')}</span>
              </p>
            </SettingsCard>
          )}

          {impact && (
            <OptionCheckbox
              label={keepCountTogether(t('users.visibility.preview.seedLaunchers', { count: impact.launchersToSeed }))}
              checked={seedLaunchers}
              disabled={busy}
              onChange={setSeedLaunchers}
            />
          )}

          {hasShareLinks && (
            <div className="space-y-1">
              <OptionCheckbox
                label={t('users.visibility.preview.revokeShareLinks')}
                checked={revokeShareLinks}
                disabled={busy}
                onChange={setRevokeShareLinks}
              />
              {!revokeShareLinks && (
                <p className="ps-6 text-[13px] leading-relaxed text-muted-foreground">
                  {t('users.visibility.preview.shareLinksStay')}
                </p>
              )}
            </div>
          )}

          <DialogDescription className="text-[13px] leading-relaxed text-muted-foreground">
            {t('users.visibility.preview.revokeNotice')}
          </DialogDescription>
        </div>

        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onCancel}>
            {t('users.visibility.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => onConfirm({ seedLaunchers, revokeShareLinks: hasShareLinks && revokeShareLinks })}
          >
            {t('users.visibility.preview.confirm')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
