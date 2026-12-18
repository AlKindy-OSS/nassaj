/**
 * ADR-258 A1 (T-2231): the new-conversation picker never offers a harness the
 * owner turned off, and drops nothing else. Runs once per harness.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner <this file>
 */
import { describe, expect, it } from 'vitest';

import { isProviderGloballyDisabled } from '../../../shared/disabledProviders';
import { OWNER_TOGGLEABLE_HARNESS_IDS } from '../../../shared/harness-availability.contract';
import {
  ALL_PROVIDER_META,
  pickerProviderMeta,
} from '../chat/view/subcomponents/ProviderSelectionEmptyState';

const staticIds = () => ALL_PROVIDER_META.map((meta) => meta.id).filter((id) => !isProviderGloballyDisabled(id));

describe('new-conversation picker — owner harness switch', () => {
  it('with everything enabled it offers the static list', () => {
    expect(pickerProviderMeta(OWNER_TOGGLEABLE_HARNESS_IDS).map((meta) => meta.id)).toEqual(staticIds());
  });

  it.each(OWNER_TOGGLEABLE_HARNESS_IDS)('drops switched-off %s and nothing else', (off) => {
    const enabled = OWNER_TOGGLEABLE_HARNESS_IDS.filter((id) => id !== off);
    expect(pickerProviderMeta(enabled).map((meta) => meta.id)).toEqual(staticIds().filter((id) => id !== off));
  });
});
