/**
 * T-1904 e2e (bug 3) — كاشف أمر «/steer» خالص، مستقلّ عن قائمة الأوامر
 * الديناميكية (`slashCommands`/`steerAvailable`).
 *
 * الخطأ المُصلَح: كان اعتراض «/steer» في handleSubmit يعتمد على إيجاد مدخلة
 * `/steer` داخل `slashCommands` — وهذه المدخلة **لا تُحقَن إلا حين
 * `steerAvailable` (canSteer) صحيح**. فحين تكون الموافقة الشخصية معطَّلة، أو
 * سياسة الخادم `off`، أو الدور لم يعد جارياً، لا توجد مدخلة لمطابقتها،
 * فيسقط النص عبر المسار العام ويُرسَل كرسالة محادثة عادية — وهذا بالضبط ما
 * رصده اختبار المستخدمَين الحقيقي (رُفض بـ«session_busy» بدل رسالة توجيه
 * واضحة). البادئة «/steer» **حجز نحوي دائم** بصرف النظر عن الأهلية: يُعترَض
 * دائماً ويُرسَل كطلب `session-steer` إلى الخادم، الذي يملك وحده معرفة السبب
 * الدقيق (سياسة/موافقة/دور غير جارٍ) عبر `SteerRejectCode`.
 */

export const STEER_PREFIX = '/steer ';

/** النصّ بعد «/steer » بعد إزالة الفراغات المحيطة؛ فارغ إن لم تُطابق البادئة. */
export function parseSteerText(input: string): string {
  if (typeof input !== 'string') {
    return '';
  }
  const leadingTrimmed = input.replace(/^\s+/, '');
  const normalized = leadingTrimmed.toLowerCase();
  return normalized.startsWith(STEER_PREFIX)
    ? leadingTrimmed.slice(STEER_PREFIX.length).trim()
    : '';
}

/** صحيحٌ لأيّ إدخال يبدأ برمز «/steer» — بنصّ بعده أو بلا نصّ (يُعترَض دائماً). */
export function isReservedSteerCommand(input: string): boolean {
  if (typeof input !== 'string') return false;
  const token = input.trimStart().split(/\s/u, 1)[0]?.toLowerCase();
  return token === '/steer';
}

/**
 * يضمن بادئة «/steer » في الإدخال دون تكرارها ودون إتلاف نصٍّ مكتوب:
 * إدخال يبدأ أصلاً برمز «/steer» يُعاد كما هو (نقرة ثانية لا تُضيف شيئاً)،
 * وإلا تُسبَق البادئة للنصّ الموجود (فارغ ← «/steer »).
 */
export function withSteerPrefix(input: string): string {
  const current = typeof input === 'string' ? input : '';
  if (isReservedSteerCommand(current)) return current;
  return STEER_PREFIX + current.replace(/^\s+/, '');
}

/**
 * Whether the composer still holds the steer that was sent (B-2237). While the
 * server answers, a phone keyboard may commit a trailing space, or the turn may
 * end and strip the automatic prefix; neither is a new draft.
 */
export function isSameSteerDraft(current: string, sent: string): boolean {
  return stripSteerPrefix(current).trim() === stripSteerPrefix(sent).trim();
}

const ADDITION_START = /^(?:\s|[،؛؟](?!\p{Nd})|[.,;:!?…]+(?=\s|$))/u;

/**
 * What is left of `current` once `sent` has left it (B-2290): nothing when they are the same
 * draft, the addition when text was typed after it, else `current` as it is. An addition begins
 * with a space, a new line, or punctuation that ends a phrase, which it keeps: «A، more» leaves
 * «، more». «okay» after «ok», «ok.pdf», «10:30» and «1،5» are other texts, not additions.
 */
export function withoutSentText(current: string, sent: string): string {
  if (isSameSteerDraft(current, sent)) return '';
  const [text, gone] = [stripSteerPrefix(current).trimStart(), stripSteerPrefix(sent).trim()];
  if (!gone || !text.startsWith(gone) || !ADDITION_START.test(text.slice(gone.length))) return current;
  const added = text.slice(gone.length).trimStart();
  return isReservedSteerCommand(current) ? STEER_PREFIX + added : added;
}

/** The opposite: a text that could not be sent comes back above what was typed since. */
export function withSentText(current: string, sent: string): string {
  const typed = stripSteerPrefix(current);
  if (!sent.trim() || !typed.trim()) return sent.trim() ? sent : current;
  const whole = `${sent}\n\n${typed}`;
  return isReservedSteerCommand(current) ? withSteerPrefix(whole) : whole;
}

/**
 * عكس `withSteerPrefix`: يُزيل رمز «/steer» (والفراغ الواحد الذي يليه) من
 * بداية الإدخال ويُبقي بقية النصّ كما هي؛ إدخال لا يبدأ بالرمز يُعاد كما هو.
 */
export function stripSteerPrefix(input: string): string {
  if (!isReservedSteerCommand(input)) return input;
  return input.replace(/^\s*\/steer(?:\s|$)/iu, '');
}
