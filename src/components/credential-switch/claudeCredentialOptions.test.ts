/**
 * claudeCredentialOptions — parsing the options payload safely, and naming
 * whose quota a usage figure describes (T-2159 m3).
 *
 * RUNNER: vitest (`npm run test:client`).
 */
import { describe, expect, it } from 'vitest';

import {
  grantorName,
  optionKey,
  optionOwnerId,
  parseClaudeCredentialOptions,
  usageSourceLabel,
  westernDigitsLocale,
} from './claudeCredentialOptions';

const t = (key: string, options?: Record<string, unknown>) =>
  options?.owner ? `${key}:${String(options.owner)}` : key;

describe('parseClaudeCredentialOptions', () => {
  it('keeps well-formed rows and drops malformed ones', () => {
    const parsed = parseClaudeCredentialOptions({
      options: [
        { source: { kind: 'own' }, active: true, availability: 'fresh', usage: { plan: 'max' }, code: null },
        { source: { kind: 'grant', ownerUserId: 7, ownerUsername: ' Badr ' }, availability: 'weird', usage: null, code: 'NOPE' },
        { source: { kind: 'grant', ownerUserId: -1 } },
        { source: { kind: 'other' } },
        null,
      ],
    });
    expect(parsed.options).toHaveLength(2);
    expect(parsed.options[1]).toEqual({
      source: { kind: 'grant', ownerUserId: 7, ownerUsername: 'Badr' },
      active: false,
      availability: 'unknown',
      usage: null,
      code: null,
    });
    expect(parsed.selectionLost).toBeNull();
  });

  it('only allows confirming a legacy fallback with an active personal subscription and no alternatives', () => {
    const own = { source: { kind: 'own' }, active: true, availability: 'fresh', code: null };
    const eligible = (options: unknown[]) => parseClaudeCredentialOptions({
      selected: { kind: 'own' }, options, selectionLost: { ownerUserId: 2, reason: 'grant_unavailable' },
    }).confirmableOwnerId;
    expect(eligible([own])).toBe(2);
    expect(eligible([{ ...own, active: false }])).toBeUndefined();
    expect(eligible([{ ...own, code: 'CLAUDE_TOKEN_REJECTED' }])).toBeUndefined();
    expect(eligible([{ ...own, credentialId: 'p1' }])).toBeUndefined();
    expect(eligible([own, { source: { kind: 'api_key' } }])).toBeUndefined();
  });

  it('reads a lost selection and defaults an unknown reason to grant_unavailable', () => {
    expect(parseClaudeCredentialOptions({ selectionLost: { ownerUserId: 2, reason: 'grantor_not_linked' } }).selectionLost)
      .toEqual({ ownerUserId: 2, reason: 'grantor_not_linked' });
    expect(parseClaudeCredentialOptions({ selectionLost: { ownerUserId: 2, reason: 'x' } }).selectionLost)
      .toEqual({ ownerUserId: 2, reason: 'grant_unavailable' });
    expect(parseClaudeCredentialOptions({ selectionLost: { ownerUserId: 'a' } }).selectionLost).toBeNull();
    // ADR-248 Decision 8: the member's own settings credential is its own reason.
    expect(parseClaudeCredentialOptions({ selectionLost: { ownerUserId: 2, reason: 'own_settings_credential' } }).selectionLost)
      .toEqual({ ownerUserId: 2, reason: 'own_settings_credential' });
    expect(parseClaudeCredentialOptions('garbage')).toEqual({ options: [], selectionLost: null });
  });
});

describe('option helpers', () => {
  it('keys, owner ids and names', () => {
    const grant = { kind: 'grant' as const, ownerUserId: 4, ownerUsername: null };
    expect(optionKey({ kind: 'own' })).toBe('own');
    expect(optionKey(grant)).toBe('grant:4');
    expect(optionOwnerId({ kind: 'own' })).toBeNull();
    expect(optionOwnerId(grant)).toBe(4);
    expect(grantorName(grant)).toBe('#4');
  });

  it('forces Western digits without doubling the extension', () => {
    expect(westernDigitsLocale('ar')).toBe('ar-u-nu-latn');
    expect(westernDigitsLocale(undefined)).toBe('en-u-nu-latn');
    expect(westernDigitsLocale('ar-u-nu-latn')).toBe('ar-u-nu-latn');
  });
});

describe('usageSourceLabel', () => {
  it('names own and grantor quotas, and says nothing without a source', () => {
    expect(usageSourceLabel({ kind: 'own' }, t)).toBe('credentialGrants.usageSource.own');
    expect(usageSourceLabel({ kind: 'grant', ownerUserId: 3, ownerUsername: 'Badr' }, t))
      .toBe('credentialGrants.usageSource.grant:Badr');
    expect(usageSourceLabel(undefined, t)).toBeNull();
  });
});
