/**
 * T-2086 (ADR-224) — a dsh turn refused before it starts stays visible as the
 * outbox card (draft kept) with plain localized copy per code; the server's
 * Arabic sentence is not appended. `dsh_tree_unverified` reads as "starting
 * up, try again", not as an error. RUNNER: vitest (jsdom).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import ar from '../../../../i18n/locales/ar/chat.json';
import en from '../../../../i18n/locales/en/chat.json';
import { DSH_REFUSAL_CODES } from '../../utils/dshRefusal';
import { consumeOutboxIngressVerdict, resolveOutboxVerdict, type OutboxEntry } from '../../utils/messageOutbox';
import { SERVER_ERROR_CODE_KEYS } from '../../utils/serverErrorMessage';

import OutboxCard from './OutboxCard';

const lookup = (bundle: unknown, key: string): string | undefined => key.split('.')
  .reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), bundle) as
  string | undefined;

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => lookup(en, key) ?? (opts?.defaultValue as string) ?? key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: { role: 'user' } }),
}));
vi.mock('../../../../contexts/PaletteOpsContext', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePaletteOps: () => ({ openFile: vi.fn(), openSettings: vi.fn(), refreshProjects: vi.fn() }),
}));
vi.mock('../../utils/messageOutbox', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readOutboxImages: async () => [],
}));

const LISTED = [
  'dsh_permission_mode_unsupported', 'dsh_permission_rule_unsupported', 'dsh_claude_hooks_unsupported',
  'PERMISSION_EFFECTIVE_POLICY_REQUIRED', 'dsh_coordination_unsupported', 'dsh_shared_session_unsupported',
  'dsh_session_unknown', 'dsh_session_id_invalid', 'dsh_effort_unsupported', 'session_busy',
  'governance_missing', 'dsh_cwd_missing', 'dsh_tree_tampered', 'dsh_tree_unverified', 'dsh_tree_unmanaged',
  // T-2089/ADR-225: the Claude-parity engine.
  'dsh_claude_sandbox_unsupported', 'dsh_policy_violation', 'dsh_prompt_blocked',
  // T-2091: capability probes and guard incidents (dsh_cap_gate replaced dsh_policy_handshake_failed).
  'dsh_cap_channel', 'dsh_cap_tools_api', 'dsh_cap_gate', 'dsh_gate_bypassed', 'dsh_post_hook_skipped',
  'dsh_override_unverified',
];

const entry = (reasonCode: string): OutboxEntry => ({
  id: 'm1', projectId: 'p', sessionId: 's1', text: 'my draft', createdAt: Date.now(),
  status: 'failed', reasonCode, reasonDetail: null, imageNames: [], intent: { provider: 'dsh' },
});
const noop = vi.fn();
const reasonOf = (code: string) => lookup(en, SERVER_ERROR_CODE_KEYS[code]);

afterEach(cleanup);

describe('dsh refusal copy', () => {
  it.each(LISTED)('%s has plain ar and en copy', (code) => {
    expect(DSH_REFUSAL_CODES.has(code)).toBe(true);
    const key = SERVER_ERROR_CODE_KEYS[code];
    expect(key).toBeTruthy();
    expect(lookup(en, key)).toMatch(/\w/);
    expect(lookup(ar, key)).toMatch(/[؀-ۿ]/);
    expect(lookup(en, key)).not.toMatch(/[؀-ۿ]/);
  });

  it('the verdict keeps the code and drops the server sentence for a dsh refusal', () => {
    const verdict = resolveOutboxVerdict({
      kind: 'complete', clientMsgId: 'm1', success: false, notStarted: true, provider: 'dsh',
      code: 'dsh_permission_mode_unsupported', error: 'نص الخادم',
    } as never, { isActiveViewSession: true, readErrorCode: (m) => (m as { code: string }).code, readErrorDetail: () => null });
    expect(verdict).toMatchObject({ action: 'fail', code: 'dsh_permission_mode_unsupported', detail: null });
  });

  it('B-2029: a code-only coordination refusal renders its localized copy', () => {
    const verdict = resolveOutboxVerdict({
      kind: 'complete', clientMsgId: 'm1', success: false, notStarted: true, provider: 'dsh',
      code: 'dsh_coordination_unsupported',
    } as never, { isActiveViewSession: true, readErrorCode: (m) => (m as { code: string }).code, readErrorDetail: () => null });
    expect(verdict).toMatchObject({ action: 'fail', code: 'dsh_coordination_unsupported', detail: null });
    render(<OutboxCard entry={entry('dsh_coordination_unsupported')} onRetry={noop} onEdit={noop} onDelete={noop} onVerify={noop} />);
    const card = screen.getByTestId('outbox-card');
    expect(card.textContent).toContain(reasonOf('dsh_coordination_unsupported'));
    expect(card.textContent).not.toMatch(/[؀-ۿ]/);
    expect(card.textContent).not.toContain(en.serverError.unknown);
  });

  it('another provider keeps its server sentence', () => {
    const verdict = resolveOutboxVerdict({
      kind: 'complete', clientMsgId: 'm1', success: false, provider: 'claude', code: 'spawn_failed', error: 'busy',
    } as never, { isActiveViewSession: true, readErrorCode: (m) => (m as { code: string }).code, readErrorDetail: () => null });
    expect(verdict).toMatchObject({ detail: 'busy' });
  });
});

describe('T-2273: Claude not started because secrets would not be hidden', () => {
  it.each([[undefined, en.serverError.claude_redaction_unavailable], ['hooks_disabled', en.serverError.claude_redaction_hooks_disabled]])(
    'the card keeps the draft and says the cause (%s) in the user\'s language only', (reason, sentence) => {
      const verdict = consumeOutboxIngressVerdict({ kind: 'error', clientMsgId: 'm1', provider: 'claude',
        code: 'claude_redaction_unavailable', content: 'server text', ...(reason ? { reason } : {}) });
      expect(verdict).toMatchObject({ action: 'fail', code: 'claude_redaction_unavailable', detail: reason ?? null });
      render(<OutboxCard entry={{ ...entry('claude_redaction_unavailable'), reasonDetail: reason ?? null }}
        onRetry={noop} onEdit={noop} onDelete={noop} onVerify={noop} />);
      const card = screen.getByTestId('outbox-card');
      expect(card.textContent).toContain(sentence);
      expect(card.textContent).toContain('my draft');
      expect(card.textContent).not.toContain('hooks_disabled');
    });
});

describe('retired code', () => {
  it('dsh_policy_handshake_failed is gone, replaced by dsh_cap_gate', () => {
    expect(DSH_REFUSAL_CODES.has('dsh_policy_handshake_failed')).toBe(false);
    expect(SERVER_ERROR_CODE_KEYS.dsh_policy_handshake_failed).toBeUndefined();
  });
});

describe('OutboxCard: dsh refusals', () => {
  it('permission mode refusal suggests switching the mode and keeps the draft', () => {
    render(<OutboxCard entry={entry('dsh_permission_mode_unsupported')} onRetry={noop} onEdit={noop} onDelete={noop} onVerify={noop} />);
    const card = screen.getByTestId('outbox-card');
    expect(card.textContent).toContain(reasonOf('dsh_permission_mode_unsupported'));
    expect(reasonOf('dsh_permission_mode_unsupported')).toMatch(/permission mode/i);
    expect(card.textContent).toContain('my draft');
    expect(screen.getByRole('button', { name: en.outbox.edit })).toBeTruthy();
  });

  it.each([
    ['dsh_permission_rule_unsupported', /rule/i],
    ['dsh_claude_hooks_unsupported', /hook|plugin/i],
    ['dsh_claude_sandbox_unsupported', /sandbox/i],
    ['dsh_cap_gate', /every tool/i],
    ['dsh_policy_violation', /without Nassaj's approval/i],
  ])('%s names its narrow cause and no longer claims every protection is missing', (code, cause) => {
    expect(reasonOf(code)).toMatch(cause);
    expect(reasonOf(code)).not.toMatch(/Claude protections/);
  });

  it('a blocked prompt shows the guard reason in an isolated block, not mixed into the sentence', () => {
    const verdict = resolveOutboxVerdict({
      kind: 'complete', clientMsgId: 'm1', success: false, notStarted: true, provider: 'dsh',
      code: 'dsh_prompt_blocked', error: 'Blocked: no secrets in prompts',
    } as never, { isActiveViewSession: true, readErrorCode: (m) => (m as { code: string }).code, readErrorDetail: () => null });
    expect(verdict).toMatchObject({ code: 'dsh_prompt_blocked', detail: 'Blocked: no secrets in prompts' });
    render(<OutboxCard entry={{ ...entry('dsh_prompt_blocked'), reasonDetail: 'Blocked: no secrets in prompts' }}
      onRetry={noop} onEdit={noop} onDelete={noop} onVerify={noop} />);
    const card = screen.getByTestId('outbox-card');
    expect(card.textContent).toContain(reasonOf('dsh_prompt_blocked'));
    const guard = card.querySelector('bdi[data-testid="outbox-guard-reason"]');
    expect(guard?.textContent).toBe('Blocked: no secrets in prompts');
    expect(card.textContent).not.toContain('(Blocked');
  });

  it('tree unverified reads as starting up with a retry, not as a failure', () => {
    render(<OutboxCard entry={entry('dsh_tree_unverified')} onRetry={noop} onEdit={noop} onDelete={noop} onVerify={noop} />);
    const card = screen.getByTestId('outbox-card');
    expect(card.textContent).toContain(en.outbox.titleStarting);
    expect(card.textContent).not.toContain(en.outbox.titleFailed);
    expect(card.textContent).toMatch(/few seconds/i);
    expect(card.className).not.toMatch(/red/);
    expect(screen.getByRole('button', { name: en.outbox.tryAgain })).toBeTruthy();
  });
});

describe('OutboxCard: dsh local-engine refusals (T-2108)', () => {
  const SENTENCE = 'Refusing to run elsewhere. DeepSeek Harness on local model servers is turned off on this installation.';

  it.each(['ENGINE_PROVIDER_UNAVAILABLE', 'ENGINE_PIN_WRITE_FAILED'])('%s has plain ar and en copy', (code) => {
    expect(DSH_REFUSAL_CODES.has(code)).toBe(false);
    expect(lookup(en, SERVER_ERROR_CODE_KEYS[code])).toMatch(/\w/);
    expect(lookup(ar, SERVER_ERROR_CODE_KEYS[code])).toMatch(/[؀-ۿ]/);
  });

  it('keeps the readable server sentence and shows it under a plain headline', () => {
    const verdict = resolveOutboxVerdict({
      kind: 'complete', clientMsgId: 'm1', success: false, notStarted: true, provider: 'dsh',
      code: 'ENGINE_PROVIDER_UNAVAILABLE', reason: 'feature_disabled', error: SENTENCE,
    } as never, { isActiveViewSession: true, readErrorCode: (m) => (m as { code: string }).code, readErrorDetail: () => null });
    expect(verdict).toMatchObject({ action: 'fail', code: 'ENGINE_PROVIDER_UNAVAILABLE', detail: SENTENCE });
    render(<OutboxCard entry={{ ...entry('ENGINE_PROVIDER_UNAVAILABLE'), reasonDetail: SENTENCE }}
      onRetry={noop} onEdit={noop} onDelete={noop} onVerify={noop} />);
    const card = screen.getByTestId('outbox-card');
    expect(card.textContent).toContain(reasonOf('ENGINE_PROVIDER_UNAVAILABLE'));
    expect(card.textContent).toContain(SENTENCE);
    expect(card.textContent).not.toContain(en.serverError.unknown);
    expect(card.textContent).toContain('my draft');
  });
});
