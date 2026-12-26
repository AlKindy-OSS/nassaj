/** Map known server error codes to i18n keys in the 'chat' namespace. */
export const SERVER_ERROR_CODE_KEYS: Record<string, string> = {
  message_dispatch_not_started: 'outbox.reason.message_dispatch_not_started',
  message_dispatch_unconfirmed: 'outbox.reason.unconfirmed',
  project_dir_missing: 'serverError.project_dir_missing',
  cli_not_installed: 'serverError.cli_not_installed',
  spawn_failed: 'serverError.spawn_failed',
  session_create_failed: 'serverError.session_create_failed',
  abort_failed: 'serverError.abort_failed',
  conversation_not_found: 'sessionNotResumable.message',
  stream_recovery_gap: 'streamRecoveryGap',
  authentication_required: 'serverError.authentication_required',
  model_not_supported: 'serverError.model_not_supported',
  codex_cache_incompatible: 'serverError.codex_cache_incompatible',
  usage_limit: 'serverError.usage_limit',
  codex_turn_failed: 'serverError.codex_turn_failed',
  // B-518: رفض قاطع لا عطل — المحادثة عليها جولة حيّة. كان يسقط إلى
  // `unknown` («حدث خطأ غير متوقع») فلا يفهم المستخدم أن رسالته لم تُرسل
  // أصلاً ولا ما يفعله، فيعيد الإرسال ويُرفض ثانيةً.
  session_busy: 'serverError.session_busy',
  // ADR-173 P6: shared writing — refusals before anything ran, and a refused stop.
  shared_writing_unsupported: 'serverError.shared_writing_unsupported',
  shared_write_transcript_conflict: 'serverError.shared_write_transcript_conflict',
  shared_write_transcript_unavailable: 'serverError.shared_write_transcript_unavailable',
  shared_writing_forbidden: 'serverError.shared_writing_forbidden',
  turn_stop_forbidden: 'serverError.turn_stop_forbidden',
  // ADR-282: the sender was not added to the project.
  project_write_required: 'serverError.project_write_required',
  // B-213 (M4): a reply that outlived a restart, on a provider not proven to stop on SIGINT.
  orphan_run_unstoppable: 'serverError.orphan_run_unstoppable',
  // B-1374 / B-1367: قاطعان قبل أي تشغيل، وسببهما في يد المستخدم.
  attachment_rejected: 'serverError.attachment_rejected',
  opencode_project_config_refused: 'serverError.opencode_project_config_refused',
  // B-1707: المحرّك رفض الإذن بنفسه في تشغيلٍ لا يستطيع السؤال؛ لم يُسأل أحد.
  permission_auto_rejected: 'serverError.permission_auto_rejected',
  // B-1707: نسخة OpenCode المثبّتة رفضت معاملات التشغيل وطبعت دليل الاستخدام؛ لم يعمل شيء.
  opencode_cli_args_rejected: 'serverError.opencode_cli_args_rejected',
  // ADR-221 (B-1711): Claude's deny/ask rules bind OpenCode; each refusal names its cause.
  permission_denied_by_claude_rule: 'serverError.permission_denied_by_claude_rule',
  permission_requires_approval: 'serverError.permission_requires_approval',
  permission_rule_unsupported: 'serverError.permission_rule_unsupported',
  PERMISSION_EFFECTIVE_POLICY_REQUIRED: 'serverError.PERMISSION_EFFECTIVE_POLICY_REQUIRED',
  // T-2086 (ADR-224): DeepSeek Harness pre-start refusals (dshRefusal.ts).
  dsh_permission_mode_unsupported: 'serverError.dsh_permission_mode_unsupported',
  dsh_permission_rule_unsupported: 'serverError.dsh_permission_rule_unsupported',
  dsh_claude_hooks_unsupported: 'serverError.dsh_claude_hooks_unsupported',
  dsh_coordination_unsupported: 'serverError.dsh_coordination_unsupported',
  dsh_shared_session_unsupported: 'serverError.dsh_shared_session_unsupported',
  dsh_session_unknown: 'serverError.dsh_session_unknown',
  dsh_session_id_invalid: 'serverError.dsh_session_id_invalid',
  dsh_effort_unsupported: 'serverError.dsh_effort_unsupported',
  dsh_cwd_missing: 'serverError.dsh_cwd_missing',
  dsh_tree_tampered: 'serverError.dsh_tree_tampered',
  dsh_tree_unverified: 'serverError.dsh_tree_unverified',
  dsh_tree_unmanaged: 'serverError.dsh_tree_unmanaged',
  governance_missing: 'serverError.governance_missing',
  // T-2089/ADR-225: the Claude-parity engine.
  dsh_claude_sandbox_unsupported: 'serverError.dsh_claude_sandbox_unsupported',
  dsh_policy_violation: 'serverError.dsh_policy_violation',
  dsh_prompt_blocked: 'serverError.dsh_prompt_blocked',
  // T-2091: capability probes and guard incidents.
  dsh_cap_channel: 'serverError.dsh_cap_channel',
  dsh_cap_tools_api: 'serverError.dsh_cap_tools_api',
  dsh_cap_gate: 'serverError.dsh_cap_gate',
  dsh_gate_bypassed: 'serverError.dsh_gate_bypassed',
  dsh_post_hook_skipped: 'serverError.dsh_post_hook_skipped',
  dsh_override_unverified: 'serverError.dsh_override_unverified',
  // T-2108: engine refusals; the readable server sentence follows as the detail.
  ENGINE_PROVIDER_UNAVAILABLE: 'serverError.ENGINE_PROVIDER_UNAVAILABLE',
  ENGINE_PIN_WRITE_FAILED: 'serverError.ENGINE_PIN_WRITE_FAILED',
  opencode_parity_rules_invalid: 'serverError.opencode_parity_rules_invalid',
  opencode_parity_unavailable: 'serverError.opencode_parity_unavailable',
  opencode_parity_not_loaded: 'serverError.opencode_parity_not_loaded',
  // B-2078: the installed OpenCode is major 2, which this nassaj release cannot run.
  opencode_major_unsupported: 'serverError.opencode_major_unsupported',
  // T-2255: Windows only; there is no OpenCode where its installers put it.
  opencode_not_found: 'serverError.opencode_not_found',
  opencode_parity_selftest_failed: 'serverError.opencode_parity_selftest_failed',
  opencode_parity_selftest_unavailable: 'serverError.opencode_parity_selftest_unavailable',
  // B-1776 (ADR-226): runtime refusals of a running OpenCode turn and the parity broker.
  opencode_prompt_blocked: 'serverError.opencode_prompt_blocked',
  parity_undecided_result: 'serverError.parity_undecided_result',
  opencode_policy_violation: 'serverError.opencode_policy_violation',
  parity_hello_refused: 'serverError.parity_hello_refused',
  // B-1298: رموز أخطاء المزوّد المحلي — تصل مباشرةً على إطار kind:'error' أو
  // في حقل providerErrorCode على إطار message_dispatch_unconfirmed.
  // ADR-273: the vendor refused the account the turn ran on.
  credential_rejected: 'serverError.credential_rejected',
  // T-2255: secrets cannot be hidden from this harness on Windows yet, so it was not started.
  harness_not_ready_on_windows: 'serverError.harness_not_ready_on_windows',
  provider_auth_failed: 'serverError.provider_auth_failed',
  provider_context_overflow: 'serverError.provider_context_overflow',
  LOCAL_MODELS_AUTH_FAILED: 'serverError.local_models_auth_failed',
  // B-1076: حجب الصلاحيات — جولةٌ سابقة انتهت بأثرٍ مجهول (B-953/T-1770).
  // `effect_scope_fenced`/`generation_blocked` قاطعان (retryable:false) ولا
  // يُترجَمان بمفتاح واحد: النصّ يفترق بحسب `fence.scopeKind`، فمفتاحاهما
  // العامّان هنا احتياطٌ حين يغيب حقل `fence` نفسه.
  effect_scope_fenced: 'outbox.reason.effect_scope_fenced_unknown',
  generation_blocked: 'outbox.reason.generation_blocked',
  generation_transitioning: 'outbox.reason.generation_transitioning',
  // T-2273: Claude was not started because secrets would not be hidden from the model.
  claude_redaction_unavailable: 'serverError.claude_redaction_unavailable',
  // B-2165: in `common`, the one chat text file every locale has.
  agy_policy_unchecked_subagent: 'common:chatNotice.agyUncheckedSubagent',
  // B-2205: the other refusals of a guarded Antigravity turn (agy-policy-refusal.ts).
  agy_policy_update_required: 'common:chatNotice.agyUpdateRequired',
  agy_policy_check_unavailable: 'common:chatNotice.agyCheckUnavailable',
  agy_policy_rules_unavailable: 'common:chatNotice.agyRulesUnavailable',
  agy_policy_no_capacity: 'common:chatNotice.agyNoCapacity',
  agy_policy_breach: 'common:chatNotice.agyBreach',
};

/** T-2273: refusals whose `reason` is a cause code with its own sentence, not text to show. */
const REASON_KEYS: Record<string, Record<string, string>> = {
  claude_redaction_unavailable: {
    hooks_disabled: 'serverError.claude_redaction_hooks_disabled',
    settings_env: 'serverError.claude_redaction_settings_env',
    claude_not_found: 'serverError.claude_redaction_claude_not_found',
    claude_outdated: 'serverError.claude_redaction_claude_outdated',
    callbacks_not_run: 'serverError.claude_redaction_callbacks_not_run',
  },
};

/** The i18n key (namespace 'chat') of a server error code; null when the code has none. */
export function serverErrorKey(code: string, detail: string | null | undefined): string | null {
  const general = Object.prototype.hasOwnProperty.call(SERVER_ERROR_CODE_KEYS, code) ? SERVER_ERROR_CODE_KEYS[code] : null;
  return (detail && REASON_KEYS[code]?.[detail]) || general;
}

/**
 * ADR-173 P8: refusals of the user's own action whose sentence already says
 * everything (what happened, what to do). They read without a raw code, and the
 * outbox card keeps no server sentence beside them (it would mix languages).
 */
export const SELF_EXPLAINING_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'session_busy',
  'shared_writing_unsupported',
  'shared_write_transcript_conflict',
  'shared_write_transcript_unavailable',
  'shared_writing_forbidden',
  'turn_stop_forbidden',
  'project_write_required',
  'orphan_run_unstoppable',
  'credential_rejected',
  'harness_not_ready_on_windows',
  'claude_redaction_unavailable',
  'agy_policy_unchecked_subagent',
  'agy_policy_update_required',
  'agy_policy_check_unavailable',
  'agy_policy_rules_unavailable',
  'agy_policy_no_capacity',
  'agy_policy_breach',
]);

/** نطاق حجب الصلاحية كما يصل من الخادم. */
export type OutboxFenceScopeKind = 'session' | 'user_provider_purpose' | 'generation';

export type OutboxFenceInfo = { scopeKind?: OutboxFenceScopeKind; reasonCode?: string };

const FENCE_SCOPE_KINDS = new Set<string>(['session', 'user_provider_purpose', 'generation']);

/**
 * الرمزان الوحيدان اللذان يجوز أن يُفسَّرا «قاطعَين» (لا زرّ إعادة إرسال):
 * حرفياً `effect_scope_fenced` و`generation_blocked` — لا سواهما، ولو ادّعى
 * إطارٌ آخر `retryable:false` خطأً أو تدهوراً في مزوّدٍ لاحق.
 */
export const PERMANENT_OUTBOX_CODES: ReadonlySet<string> =
  new Set(['effect_scope_fenced', 'generation_blocked']);

/** `retryable:false` مُعتمَدٌ فقط حين يكون الرمز أحد القاطعَين الاثنين. */
export function isPermanentOutboxBlock(
  code: string | null | undefined,
  retryable: boolean | null | undefined,
): boolean {
  return typeof code === 'string' && PERMANENT_OUTBOX_CODES.has(code) && retryable === false;
}

/** يستخرج `fence` من الشكلين: مُنظَّماً داخل `error.fence` أو مسطَّحاً في الجذر. */
export function readServerErrorFence(msg: { fence?: unknown; error?: unknown }): OutboxFenceInfo | null {
  const structured =
    msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
  const raw = (structured && 'fence' in structured ? structured.fence : msg.fence) as unknown;
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const scopeKind = typeof record.scopeKind === 'string' && FENCE_SCOPE_KINDS.has(record.scopeKind)
    ? (record.scopeKind as OutboxFenceScopeKind) : undefined;
  const reasonCode = typeof record.reasonCode === 'string' ? record.reasonCode : undefined;
  return { scopeKind, reasonCode };
}

/** يستخرج `retryable` (جذراً أو داخل `error.retryable`)، أو `null` إن غاب. */
export function readServerErrorRetryable(msg: { retryable?: unknown; error?: unknown }): boolean | null {
  const structured =
    msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
  const value = structured && 'retryable' in structured ? structured.retryable : msg.retryable;
  return typeof value === 'boolean' ? value : null;
}

/**
 * مفتاح نصّ السبب لحجوب الصلاحية وحدها، متفرّعاً بحسب `fence.scopeKind`.
 * ‏`''` لأي رمزٍ آخر — عندها يُستعمَل `SERVER_ERROR_CODE_KEYS` كالمعتاد.
 */
export function resolveOutboxFenceReasonKey(code: string, fence: OutboxFenceInfo | null): string {
  if (code === 'effect_scope_fenced') {
    if (fence?.scopeKind === 'session') return 'outbox.reason.effect_scope_fenced_session';
    if (fence?.scopeKind === 'user_provider_purpose') return 'outbox.reason.effect_scope_fenced_provider';
    return 'outbox.reason.effect_scope_fenced_unknown';
  }
  if (code === 'generation_blocked') return 'outbox.reason.generation_blocked';
  if (code === 'generation_transitioning') return 'outbox.reason.generation_transitioning';
  return '';
}

export type OutboxFenceAction =
  | { kind: 'new_conversation' }
  | { kind: 'review_unlock'; scopeKind: OutboxFenceScopeKind | null };

/**
 * الفعل الملائم لبطاقة الصادر تحت حجب صلاحيةٍ قاطع. غير الأصحاب (`isOwner`
 * false) لا يُعرض لهم رفعُ الحجب — لهم فقط الاستمرار في محادثة جديدة حين
 * يكون الحجب خاصّاً بجلستهم هذه بعينها؛ حجبٌ أعمّ (مزوّد أو الخادم كله) لا
 * حلّ من طرفهم فلا فعل يُعرض، والنصّ وحده يوجّههم لطلب المالك.
 */
export function resolveOutboxFenceAction(
  code: string,
  fence: OutboxFenceInfo | null,
  isOwner: boolean,
): OutboxFenceAction[] {
  if (!PERMANENT_OUTBOX_CODES.has(code)) return [];
  const actions: OutboxFenceAction[] = [];
  if (code === 'effect_scope_fenced' && fence?.scopeKind === 'session') {
    actions.push({ kind: 'new_conversation' });
  }
  if (isOwner) {
    actions.push({ kind: 'review_unlock', scopeKind: fence?.scopeKind ?? null });
  }
  return actions;
}

/**
 * رمز الخطأ كما يصل بشكليه: منظَّماً داخل `error.code` أو مسطَّحاً في الجذر
 * (الشكل القديم). مستخرَجٌ من `resolveServerErrorMessage` لأن التمييز بين
 * «فشلت الجولة» و«رُفضت المحاولة» يحتاج الرمز لا نصّه المترجَم.
 */
export function readServerErrorCode(msg: { code?: unknown; error?: unknown }): string | null {
  const structured =
    msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
  if (structured && typeof structured.code === 'string' && structured.code) {
    return structured.code;
  }
  return typeof msg.code === 'string' && msg.code ? msg.code : null;
}

/**
 * التفصيل الخام كما يصل بشكليه (`error.detail` أو `reason`). مستخرَجٌ لأن
 * صندوق الصادر (T-1295) يخزّن **الرمز والتفصيل** لا النصّ المترجَم: البطاقة قد
 * تُعرض بعد أن يبدّل المستخدم لغة الواجهة، فسببٌ محفوظ بلغةٍ ماضية سببٌ خاطئ.
 */
export function readServerErrorDetail(msg: { error?: unknown; reason?: unknown }): string | null {
  const structured =
    msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
  if (structured && typeof structured.detail === 'string' && structured.detail) {
    return structured.detail;
  }
  return typeof msg.reason === 'string' && msg.reason ? msg.reason : null;
}

/** Only bounded, ASCII identifier codes are safe to include in a banner. */
function safeDisplayErrorCode(value: unknown): string | null {
  return typeof value === 'string'
    && value.length <= 64
    && /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/.test(value)
    ? value : null;
}

/**
 * Translate trusted error classifications without exposing raw server details.
 * SERVER_ERROR_UNCLASSIFIED is a UI category, not a unique incident identifier.
 * Display validation must not change the codes used by delivery state handling.
 *
 * B-1298: when the frame is a message_dispatch_unconfirmed dispatch failure and
 * carries a `providerErrorCode` sibling field (e.g. provider_auth_failed), use
 * the provider code for both the headline and the displayed code label. The
 * delivery semantics (unconfirmed outbox state) are unaffected.
 */
export function resolveServerErrorMessage(
  msg: { code?: unknown; error?: unknown; reason?: unknown; providerErrorCode?: unknown },
  t: (key: string, opts?: Record<string, unknown>) => string,
  fallbackCode: 'SERVER_ERROR_UNCLASSIFIED' | 'session_create_failed' | 'abort_failed'
    = 'SERVER_ERROR_UNCLASSIFIED',
): string {
  const fallback = t('serverError.unknown');
  const structured =
    msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
  const rawCode = safeDisplayErrorCode(structured?.code) || safeDisplayErrorCode(msg.code);
  // Prefer providerErrorCode when the delivery frame is unconfirmed and the
  // provider reported a specific cause (e.g. wrong key, context overflow).
  const providerCode = rawCode === 'message_dispatch_unconfirmed'
    ? safeDisplayErrorCode(msg.providerErrorCode) : null;
  const code = providerCode ?? rawCode;
  const displayCode = code || fallbackCode;
  const mappedKey = serverErrorKey(displayCode, readServerErrorDetail(msg));
  const trustedMessageKey = !code && typeof structured?.messageKey === 'string'
    && Object.values(SERVER_ERROR_CODE_KEYS).includes(structured.messageKey)
    ? structured.messageKey : null;
  const messageKey = mappedKey || trustedMessageKey;
  const headline = messageKey ? t(messageKey, { defaultValue: fallback }) : fallback;
  if (mappedKey && SELF_EXPLAINING_REFUSAL_CODES.has(displayCode)) return headline;
  return `${headline}. ${t('serverError.codeLabel')}: ${displayCode}`;
}

