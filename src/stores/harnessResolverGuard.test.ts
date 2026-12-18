// @vitest-environment node
/**
 * harnessResolverGuard.test.ts — ADR-258 D7 / B7 (T-2231), client side.
 *
 * There is no hard-coded default harness. The default for new work comes from
 * `resolveHarness()` / `resolveNewWorkHarness()` in `harnessAvailabilityStore.ts`,
 * which is also the only place that reads the member's `selected-provider` key.
 * This guard fails on a new `|| 'claude'`, `?? 'claude'` or direct read of that
 * key anywhere else under `src/`.
 *
 * Comments are stripped before the scan so a file may explain the rule.
 *
 * RUNNER: NODE_ENV=test npx vitest run --configLoader runner src/stores/harnessResolverGuard.test.ts
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');
const RESOLVER = 'stores/harnessAvailabilityStore.ts';

/** `|| 'claude'` / `?? "claude"` / `|| \`claude\``, across line breaks. */
const FIXED_DEFAULT = /(\|\||\?\?)\s*(['"`])claude\2/g;
/** A direct read of the member's choice key, by literal or by its constant. */
const DIRECT_CHOICE_READ = /getItem\(\s*(?:(['"`])selected-provider\1|MEMBER_HARNESS_CHOICE_KEY)\s*\)/g;

/**
 * Sites outside the ADR-258 client file list that use the literal for a reason
 * other than "the default harness for new work". Frozen debt: removing one
 * stays green, adding a file fails. Each needs its own owner to convert.
 */
const OUT_OF_SCOPE: Record<string, string> = {
  // Engine axis (ADR-037): the catalog of the Claude slot when no engine is engaged.
  'components/chat/hooks/claudeModelSlot.ts': 'engine axis, not a harness default',
  // Capability lookup key for a provider value that is absent (display only).
  'components/chat/constants/providerCapabilities.ts': 'capability lookup fallback',
  // Display of a server `/model` command result that omits its provider.
  'components/chat/view/subcomponents/CommandResultModal.tsx': 'server result display',
  // Local-model overlay hook parameter; the hook is disabled when the value is null.
  'components/chat/view/subcomponents/InlineModelSwitcher.tsx': 'disabled hook argument',
  // Label of a shared-writing frame with no provider (old data label).
  'components/chat/utils/sharedWriting.ts': 'legacy frame label',
};

function collect(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return collect(full);
    if (!/\.(ts|tsx|js|jsx)$/.test(full) || /\.test\.|\.d\.ts$|__fixtures__/.test(full)) return [];
    return [full];
  });
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const FILES = collect(SRC).map((file) => ({
  rel: path.relative(SRC, file).split(path.sep).join('/'),
  code: stripComments(readFileSync(file, 'utf8')),
}));

describe('one client resolver for the default harness (ADR-258 D7)', () => {
  it("no `|| 'claude'` / `?? 'claude'` outside the resolver", () => {
    const offenders = FILES
      .filter(({ rel }) => rel !== RESOLVER && !(rel in OUT_OF_SCOPE))
      .flatMap(({ rel, code }) => (code.match(FIXED_DEFAULT) ?? []).map((hit) => `${rel}: ${hit.replace(/\s+/g, ' ')}`));
    expect(offenders).toEqual([]);
  });

  it('no direct read of `selected-provider` outside the resolver', () => {
    const offenders = FILES
      .filter(({ rel }) => rel !== RESOLVER)
      .flatMap(({ rel, code }) => (code.match(DIRECT_CHOICE_READ) ?? []).map((hit) => `${rel}: ${hit}`));
    expect(offenders).toEqual([]);
  });

  it('the frozen out-of-scope list only shrinks: every entry still exists', () => {
    for (const rel of Object.keys(OUT_OF_SCOPE)) {
      expect(FILES.some((file) => file.rel === rel), `${rel} is gone; drop it from OUT_OF_SCOPE`).toBe(true);
    }
  });

  it('sees the shapes it forbids (reverse mutation test)', () => {
    const samples = [
      "x || 'claude'",
      'x ?? "claude"',
      "x ||\n      'claude'",
      "localStorage.getItem('selected-provider')",
      'localStorage.getItem(MEMBER_HARNESS_CHOICE_KEY)',
    ];
    const hits = samples.filter((sample) => {
      FIXED_DEFAULT.lastIndex = 0;
      DIRECT_CHOICE_READ.lastIndex = 0;
      return FIXED_DEFAULT.test(sample) || DIRECT_CHOICE_READ.test(sample);
    });
    expect(hits).toEqual(samples);
    expect("x === 'claude'".match(FIXED_DEFAULT)).toBeNull();
    expect("localStorage.setItem('selected-provider', p)".match(DIRECT_CHOICE_READ)).toBeNull();
  });
});
