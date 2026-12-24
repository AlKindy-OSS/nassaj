/** What a member reads when Claude's rules cannot be applied to an agy turn (ADR-275 S7, T-2261). */
export const AGY_POLICY_CODES = Object.freeze({
  /** This agy runs a tool the checks refused. */
  update: 'agy_policy_update_required',
  /** The check could not run; the next message tries again. */
  retry: 'agy_policy_check_unavailable',
  /** Claude's own policy, or the member's agy settings, cannot be read. */
  rules: 'agy_policy_rules_unavailable',
  /** No room for another agy process. */
  busy: 'agy_policy_no_capacity',
  /** A call ran without a decision: the process was stopped. */
  breach: 'agy_policy_breach',
  /** The chat is a sub-agent that was created without the checks, so they cannot reach it. */
  subagent: 'agy_policy_unchecked_subagent',
});

const TEXT: Readonly<Record<string, string>> = Object.freeze({
  [AGY_POLICY_CODES.update]: 'هذه النسخة من Antigravity لا تلتزم بفحص الأذونات، فلم تبدأ المحادثة. حدّث Antigravity من الإعدادات ثم أعد المحاولة.'
    + ' / This Antigravity does not obey the permission check, so the chat did not start. Update Antigravity in Settings, then try again.',
  [AGY_POLICY_CODES.retry]: 'تعذّر الآن التأكد من عمل فحص الأذونات في Antigravity، فلم تبدأ المحادثة. أعد المحاولة بعد قليل.'
    + ' / The Antigravity permission check could not be verified right now, so the chat did not start. Try again in a moment.',
  [AGY_POLICY_CODES.rules]: 'تعذّرت قراءة قواعد الأذونات لهذا العضو، فلم تبدأ محادثة Antigravity.'
    + ' / The permission rules for this member could not be read, so the Antigravity chat did not start.',
  [AGY_POLICY_CODES.busy]: 'محادثات Antigravity الجارية كثيرة الآن، فلم تبدأ هذه. أعد المحاولة عندما تنتهي إحداها.'
    + ' / Too many Antigravity chats are running, so this one did not start. Try again when one of them ends.',
  [AGY_POLICY_CODES.breach]: 'نفّذ Antigravity أداة دون فحص الأذونات، فأُوقفت الجولة.'
    + ' / Antigravity ran a tool without the permission check, so the turn was stopped.',
  [AGY_POLICY_CODES.subagent]: 'هذه محادثة وكيل فرعي بدأ دون فحص الأذونات، فلا يمكن إكمالها بهذه الصلاحيات. ابدأ محادثة جديدة.'
    + ' / This chat belongs to a sub-agent that was started without the permission checks, so it cannot continue under these permissions. Start a new chat.',
});

/** The message a member sees for `code`. */
export const agyPolicyText = (code: string) => TEXT[code];

/** A refusal before any agy process exists; the message is ready for the member. */
export class AgyPolicyRefusal extends Error {
  constructor(readonly code: string, detail?: string, options?: ErrorOptions) {
    super(detail ? `${TEXT[code]} (${detail})` : TEXT[code], options);
    this.name = 'AgyPolicyRefusal';
  }
}
