import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2Icon, PencilIcon, RefreshCwIcon, ShieldAlertIcon, Trash2Icon } from 'lucide-react';

import { useAuth } from '../../../auth';
import { usePaletteOps } from '../../../../contexts/PaletteOpsContext';
import { resolveTextDirection } from '../../../../utils/textDirection';
import {
  PERMANENT_OUTBOX_CODES,
  resolveOutboxFenceAction,
  resolveOutboxFenceReasonKey,
  serverErrorKey,
} from '../../utils/serverErrorMessage';
import { outboxRetryMode, readOutboxImages, type OutboxEntry } from '../../utils/messageOutbox';
import CredentialNotLinkedNotice from '../../../credential-link/CredentialNotLinkedNotice';
import { CREDENTIAL_NOT_LINKED } from '../../../credential-link/credentialNotLinked';
import CredentialRefusalNotice from '../../../credential-switch/CredentialRefusalNotice';
import { asChoiceRefusal } from '../../../credential-switch/credentialChoiceRefusal';
import type { CredentialChoiceController } from '../../../credential-switch/useCredentialChoice';
import { CONTEXT_GUARD_REFUSAL_CODE } from '../../utils/contextGuard';
import { DSH_GUARD_REASON_CODE, DSH_STARTING_CODE } from '../../utils/dshRefusal';
import ContextGuardRefusalNotice from './ContextGuardRefusalNotice';
import ContinueHerePanel from './ContinueHerePanel';
import CoordinationLevelBadge from './CoordinationLevelBadge';

interface OutboxCardProps {
  entry: OutboxEntry;
  onRetry: (entryId: string) => void;
  onEdit: (entryId: string) => void;
  onDelete: (entryId: string) => void;
  onVerify: (entryId: string) => void;
  /** T-2087: pins the model the conversation ran on before the refused switch. */
  onContextGuardSwitchBack?: (model: string) => void;
  /** T-2087: puts `/compact` in the composer. */
  onContextGuardCompact?: () => void;
  /** ADR-273: the chat's accounts; absent where the server names none. */
  accounts?: CredentialChoiceController;
}

/** أطول ما يُعرض من نصّ الرسالة داخل البطاقة قبل الطيّ. */
const PREVIEW_LIMIT = 320;

/**
 * T-1295 — بطاقة رسالةٍ لم تصل.
 *
 * ثلاثة أفعال ولا رابع: **إعادة الإرسال** و**التعديل** و**الحذف** — وهي حرفياً
 * ما طلبه المالك. و«تعديل» يعيد النصّ والصور إلى المُؤلِّف ويُبقي الإدخال محفوظاً
 * حتى يُرسَل أو يُحذف، فلا تعود الرسالة رهينةَ حقلٍ متطاير.
 *
 * وإدخالٌ حالته `unconfirmed` (أُرسل ثم أُغلقت الصفحة قبل أن يصل حكمُه) فعلُه
 * الأوّل **«تحقّق» لا «أعد الإرسال»**: قد تكون الجولة نجحت، وإعادةُ الإرسال
 * حينها إرسالٌ مزدوج — والمستخدم لا يملك ما يميّز الحالتين.
 */
export default function OutboxCard({
  entry, onRetry, onEdit, onDelete, onVerify, onContextGuardSwitchBack, onContextGuardCompact,
  accounts,
}: OutboxCardProps) {
  const { t } = useTranslation('chat');
  const { user } = useAuth();
  const { openSettings } = usePaletteOps();
  const isOwner = user?.role === 'owner';
  const [expanded, setExpanded] = useState(false);
  const [thumbnails, setThumbnails] = useState<string[]>([]);

  // اتجاه أساس **واحد** لنصّ الرسالة (درس B-207): `dir="auto"` لكل كتلة يستنتج
  // الاتجاه من أوّل حرف قويّ، فرسالة عربية تبدأ بأمرٍ لاتيني تُحسب LTR فينقلب
  // ترتيب مقاطعها. الاتجاه يُحسب من النصّ كاملاً ويوضع على عنصر النصّ وحده.
  const textDir = useMemo(() => resolveTextDirection(entry.text) ?? undefined, [entry.text]);

  useEffect(() => {
    if (entry.imageNames.length === 0) {
      return undefined;
    }
    let cancelled = false;
    let urls: string[] = [];

    void readOutboxImages(entry.id).then((files) => {
      if (cancelled || files.length === 0) {
        return;
      }
      urls = files.map((file) => URL.createObjectURL(file));
      setThumbnails(urls);
    });

    return () => {
      cancelled = true;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [entry.id, entry.imageNames.length]);

  // B-521: `pending` لا تصل هنا إلا وقد حكم عليها المُصفّي بالشكّ (مضت المهلة
  // ولا جولة تعمل)، فتُعرض بلغة «لم يصل تأكيد» — لا بلغة الفشل: الرسالة قد
  // تكون سُلِّمت، وزرّها الأول تحقُّقٌ لا إعادةُ إرسال.
  const isDelivered = entry.status === 'delivered';
  const isUnconfirmed = entry.status === 'unconfirmed' || entry.status === 'pending';
  const retryMode = outboxRetryMode(entry);

  // B-1076: الرمزان القاطعان وحدهما يُطفئان إعادة الإرسال — الرمز محفوظٌ حرفياً
  // ومسبقاً مبنياً على `retryable:false` صريح (isPermanentOutboxBlock وقت
  // الكتابة)، فالتحقّق هنا مجرّد قراءةِ العلم لا إعادة حكم.
  const isPermanentlyBlocked = Boolean(entry.permanentlyBlocked)
    && Boolean(entry.reasonCode && PERMANENT_OUTBOX_CODES.has(entry.reasonCode));
  const fenceActions = useMemo(
    () => (isPermanentlyBlocked && entry.reasonCode
      ? resolveOutboxFenceAction(entry.reasonCode, entry.fence ?? null, isOwner)
      : []),
    [isPermanentlyBlocked, entry.reasonCode, entry.fence, isOwner],
  );
  const hasNewConversationAction = fenceActions.some((action) => action.kind === 'new_conversation');
  const reviewUnlockAction = fenceActions.find((action) => action.kind === 'review_unlock');
  // T-2083: a turn refused because no account is linked says which one and how
  // to link it, in place of the bare reason line.
  const notLinked = !isDelivered && !isUnconfirmed && entry.reasonCode === CREDENTIAL_NOT_LINKED
    ? entry.credential ?? { provider: null, reason: 'not_linked' as const, grantorUsername: null, settingsAgent: null }
    : null;
  // With accounts to choose from, «not linked» is a choice to make, not a dead end.
  const choiceRefusal = !isDelivered && !isUnconfirmed
    ? entry.credentialChoice ?? (accounts && notLinked ? asChoiceRefusal(notLinked) : null)
    : null;
  const credentialRefusal = choiceRefusal ? null : notLinked;
  // T-2087: a turn refused because the pinned model cannot hold the
  // conversation explains it from its payload, with the two ways out.
  const contextGuardRefusal = !isDelivered && !isUnconfirmed && entry.reasonCode === CONTEXT_GUARD_REFUSAL_CODE
    ? entry.contextGuard ?? null
    : null;
  // The notice carries the resend itself, once there is an account to send on.
  const hasOwnResend = choiceRefusal !== null && (Boolean(accounts)
    || choiceRefusal.kind === 'pinMismatch' || choiceRefusal.kind === 'needsNewChat');
  const hasRefusalNotice = Boolean(choiceRefusal || credentialRefusal || contextGuardRefusal);
  // T-2086: dsh's install check had not finished yet — a "starting up, try
  // again" state in the waiting tone, not a failure.
  const isStarting = !isDelivered && !isUnconfirmed && entry.reasonCode === DSH_STARTING_CODE;
  // T-2089: a blocked prompt carries the guard's own reason; it is shown in its
  // own isolated block, not folded into the localized sentence.
  const guardReason = !isDelivered && !isUnconfirmed && entry.reasonCode === DSH_GUARD_REASON_CODE
    ? entry.reasonDetail ?? null
    : null;

  /**
   * السبب يُترجَم عند العرض من **الرمز** المحفوظ، لا من نصٍّ مترجَم وقت الفشل:
   * البطاقة قد تُعرض بعد أن يبدّل المستخدم لغة الواجهة.
   */
  const reason = useMemo(() => {
    if (isDelivered) return t('outbox.reason.delivered');
    if (entry.retryBlockCode) return t(`outbox.reason.${entry.retryBlockCode}`);
    if (isUnconfirmed) {
      return t('outbox.reason.unconfirmed');
    }
    const code = entry.reasonCode ?? 'unknown';
    const fenceKey = resolveOutboxFenceReasonKey(code, entry.fence ?? null);
    const local = fenceKey ? '' : t(`outbox.reason.${code}`, { defaultValue: '' });
    const headline = fenceKey
      ? t(fenceKey)
      : local || t(serverErrorKey(code, entry.reasonDetail) ?? 'serverError.unknown', {
        defaultValue: t('serverError.unknown'),
      });
    // من ليس مالكاً ولا يملك أي فعلٍ هنا (حجب مزوّدٍ أو الخادم كله) يحتاج
    // توجيهاً صريحاً بدل بطاقةٍ ساكنة بلا مخرج.
    const memberHint = !isOwner && isPermanentlyBlocked && !hasNewConversationAction
      ? ` ${t('outbox.reason.fenceMemberHint')}` : '';
    // T-2273: a detail that chose the sentence itself is a code, not text to show.
    const detailIsCode = serverErrorKey(code, entry.reasonDetail) !== serverErrorKey(code, null);
    const inlineDetail = entry.reasonDetail && !detailIsCode && entry.reasonCode !== DSH_GUARD_REASON_CODE;
    return (inlineDetail ? `${headline} (${entry.reasonDetail})` : headline) + memberHint;
  }, [
    entry.reasonCode, entry.reasonDetail, entry.retryBlockCode, entry.fence, isUnconfirmed,
    isDelivered, isOwner, isPermanentlyBlocked, hasNewConversationAction, t,
  ]);

  const isTruncated = entry.text.length > PREVIEW_LIMIT;
  const preview = expanded || !isTruncated ? entry.text : `${entry.text.slice(0, PREVIEW_LIMIT)}…`;

  return (
    <div
      role="group"
      aria-label={t('outbox.cardLabel')}
      data-testid="outbox-card"
      className={`mx-auto mb-2 max-w-4xl rounded-lg border px-3 py-2 text-sm ${
        isDelivered
          ? 'border-border bg-background text-foreground'
          : isUnconfirmed || isStarting
          ? 'border-amber-300/60 bg-amber-50 text-amber-800 dark:border-amber-600/40 dark:bg-amber-900/15 dark:text-amber-200'
          : 'border-red-300/60 bg-red-50 text-red-700 dark:border-red-600/40 dark:bg-red-900/15 dark:text-red-300'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="font-medium">
          {isDelivered ? t('outbox.titleDelivered')
            : isUnconfirmed ? t('outbox.titleUnconfirmed')
              : isStarting ? t('outbox.titleStarting') : t('outbox.titleFailed')}
        </span>
        {!hasRefusalNotice && <span className="min-w-0 break-words text-xs opacity-80">{reason}</span>}
      </div>

      {guardReason && (
        <p className="mt-1 whitespace-pre-wrap break-words rounded bg-background/60 px-2 py-1 text-xs">
          <bdi data-testid="outbox-guard-reason">{guardReason}</bdi>
        </p>
      )}
      {choiceRefusal && (
        <CredentialRefusalNotice
          refusal={choiceRefusal}
          onRetry={() => onRetry(entry.id)}
          onChoose={accounts?.offered && accounts.anyUsable ? accounts.requestOpen : undefined}
          onManage={accounts && (() => openSettings(accounts.settings.tab, accounts.settings))}
          nameOf={accounts?.nameOf}
          readyId={accounts?.readyId}
          className="mt-2"
        />
      )}
      {credentialRefusal && <CredentialNotLinkedNotice info={credentialRefusal} className="mt-2" />}
      {contextGuardRefusal && (
        <ContextGuardRefusalNotice
          info={contextGuardRefusal}
          onSwitchBack={onContextGuardSwitchBack}
          onCompact={onContextGuardCompact}
          className="mt-2"
        />
      )}

      <CoordinationLevelBadge level={entry.intent.coordinationLevel} className="mt-2" />

      <p
        dir={textDir}
        className="mt-1 whitespace-pre-wrap break-words text-foreground/90 dark:text-foreground/80"
        data-testid="outbox-text"
      >
        {preview}
      </p>

      {isTruncated && (
        <button
          type="button"
          onClick={() => setExpanded((previous) => !previous)}
          className="mt-1 text-xs underline underline-offset-2 opacity-80 hover:opacity-100"
        >
          {expanded ? t('outbox.showLess') : t('outbox.showMore')}
        </button>
      )}

      {entry.imageNames.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {thumbnails.length > 0
            ? thumbnails.map((url, index) => (
              <img
                key={url}
                src={url}
                alt={entry.imageNames[index] ?? ''}
                className="h-12 w-12 rounded border border-border/50 object-cover"
              />
            ))
            : entry.imageNames.map((name) => (
              // انحدار رشيق: تعذّر قراءة كائن الصورة لا يخفي أن الرسالة تحمل صوراً.
              <span
                key={name}
                className="rounded border border-border/50 px-2 py-1 text-xs opacity-80"
              >
                {name}
              </span>
            ))}
        </div>
      )}

      {/* T-1910 S4: «أكمل من هنا» لحجبٍ بنطاق الجلسة؛ onEdit يعيد النصّ للمُؤلِّف ويزيل البطاقة. */}
      {!isDelivered && hasNewConversationAction && entry.sessionId && (
        <ContinueHerePanel sessionId={entry.sessionId} onLifted={() => onEdit(entry.id)} />
      )}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {!isDelivered && !isPermanentlyBlocked && !hasOwnResend && (retryMode === 'verify' ? (
          <button
            type="button"
            onClick={() => onVerify(entry.id)}
            className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            <CheckCircle2Icon className="h-4 w-4" aria-hidden="true" />
            {t('outbox.verify')}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onRetry(entry.id)}
            className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            <RefreshCwIcon className="h-4 w-4" aria-hidden="true" />
            {retryMode === 'same_id' ? t('outbox.retry') : t('outbox.tryAgain')}
          </button>
        ))}

        {/*
         * B-1076 — «الاستمرار في محادثة جديدة» يستدعي `onRetry` نفسه: حجبٌ
         * بنطاق `session` جعل `useChatComposerState.retryOutboxEntry` يحسب
         * `targetSessionId=null` لهذا الرمز بعينه (كما يفعل بالضبط مع
         * `conversation_not_found`)، فإعادة الإرسال هنا تفتح محادثةً نظيفة لا
         * تكرّر المعرّف المحجوب.
         */}
        {!isDelivered && hasNewConversationAction && (
          <button
            type="button"
            onClick={() => onRetry(entry.id)}
            className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
          >
            <RefreshCwIcon className="h-4 w-4" aria-hidden="true" />
            {t('outbox.startNewConversation')}
          </button>
        )}

        {!isDelivered && reviewUnlockAction && (
          <button
            type="button"
            onClick={() => openSettings('system', {
              tab: 'system',
              ...(reviewUnlockAction.scopeKind === 'session' && entry.sessionId
                ? { fenceFilter: entry.sessionId }
                : {}),
            })}
            className="inline-flex items-center gap-1 rounded-md border border-destructive/40 bg-background/60 px-2 py-1 text-xs font-medium text-danger hover:bg-destructive/10"
          >
            <ShieldAlertIcon className="h-4 w-4" aria-hidden="true" />
            {t('outbox.reviewAndUnlock')}
          </button>
        )}

        {/*
         * B-1076 (qa-critic round 1): «تعديل» يعيد النصّ إلى المُؤلِّف الحالي،
         * وإرسالُه من هناك يستهدف الجلسة الجارية بعينها — أي الجلسة المحجوبة
         * نفسها حين يكون الحجب بنطاقها. يُخفى هنا فقط؛ «الاستمرار في محادثة
         * جديدة» أعلاه هو المسار الآمن لنقل النصّ، و«حذف» يبقى متاحاً دوماً.
         */}
        {!isDelivered && !isPermanentlyBlocked && <button
          type="button"
          onClick={() => onEdit(entry.id)}
          className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
        >
          <PencilIcon className="h-4 w-4" aria-hidden="true" />
          {t('outbox.edit')}
        </button>}

        <button
          type="button"
          onClick={() => onDelete(entry.id)}
          className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
        >
          <Trash2Icon className="h-4 w-4" aria-hidden="true" />
          {isDelivered ? t('outbox.dismissDelivered') : t('outbox.delete')}
        </button>
      </div>
    </div>
  );
}
