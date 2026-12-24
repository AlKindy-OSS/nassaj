import { useTranslation } from 'react-i18next';

import type { ManifestDrift } from '../updateJobClient';

import { DETAIL_TEXT } from './updateStyles';

/**
 * The drifted file names, under the step that reports the failure.
 *
 * They arrive as a structured field and not inside `message` on purpose: the
 * server sanitizes that message and folds every `a/b/c` to `c`, which turned
 * `uqud-x/sitedemo/logo.svg` into a filename the operator could not find
 * (T-1804). Paths are dist-relative and rendered as plain text; `<bdi>` keeps
 * a Latin path readable inside the Arabic dialog.
 */
export function ManifestDriftList({ drift }: { drift: ManifestDrift }) {
  const { t } = useTranslation('common');
  const groups = (['unexpected', 'missing', 'changed'] as const)
    .map(key => ({ key, group: drift[key] }))
    .filter(({ group }) => group.total > 0);
  if (groups.length === 0) return null;
  return (
    <div className={`mt-1 space-y-1 ${DETAIL_TEXT}`}>
      {groups.map(({ key, group }) => (
        <div key={key}>
          <p className="font-medium text-foreground">{t(`versionUpdate.manifestDrift.${key}`, { count: group.total })}</p>
          <ul className="list-disc ps-4">
            {group.sample.map(file => (
              <li key={file} className="break-all font-mono text-xs leading-5"><bdi>{file}</bdi></li>
            ))}
          </ul>
          {group.total > group.sample.length && (
            <p className="ps-4">{t('versionUpdate.manifestDrift.more', { count: group.total - group.sample.length })}</p>
          )}
        </div>
      ))}
      <p>
        {t(drift.recoveryCommandAvailable
          ? 'versionUpdate.manifestDrift.recoveryAvailable'
          : 'versionUpdate.manifestDrift.recoveryUnavailable')}
      </p>
    </div>
  );
}
