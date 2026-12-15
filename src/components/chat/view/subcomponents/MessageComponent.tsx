import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, ChevronDown, Clock3, GitFork, ImageOff, Sparkles } from 'lucide-react';

import SessionProviderLogo from '../../../llm-logo-provider/SessionProviderLogo';
import ParticipantAvatar from '../../../participants/ParticipantAvatar';
import type { SessionParticipant } from '../../../participants/types';
import { avatarColorForUser } from '../../../participants/utils';
import ExcerptCards from '../../../session-excerpt/ExcerptCards';
import { useAuth } from '../../../auth/context/AuthContext';
import { cn } from '../../../../lib/utils';
import type { SessionOwner, Project  } from '../../../../types/app';
import type {
  ChatMessage,
  ClaudePermissionSuggestion,
  PermissionGrantResult,
  Provider,
} from '../../types/types';
import { resolveServerErrorMessage } from '../../utils/serverErrorMessage';
import { formatUsageLimitText } from '../../utils/chatFormatting';
import { parseChoices } from '../../utils/parseChoices';
import { extractAgyTextToolCalls } from '../../utils/agyTextToolCall';
import { resolveTextDirection } from '../../../../utils/textDirection';
import { openTurnChanges } from '../../../../utils/turnChangesNavigation';
import { ToolRenderer, shouldHideToolResult } from '../../tools';
import { Tooltip } from '../../../../shared/view/ui';
import { getProviderDisplayName, getProviderCapabilities } from '../../constants/providerCapabilities';
import { ChatActionsContext } from '../../context/ChatActionsContext';
import { useServerActionCatalog } from '../../../../hooks/useServerActionCatalog';
import SteerBubble from '../../../session-steer/SteerBubble';
import ChatMentionText from '../../../internal-session-chat/ChatMentionText';
import { useTurnCostMap } from '../../context/TurnCostContext';

import { Markdown } from './Markdown';
import ChatNoticeLine from './ChatNoticeLine';
import { isNoticeForUser } from './noticeText';
import TurnChangesChip from './TurnChangesChip';
import AgyTextToolCalls from './AgyTextToolCalls';
import ChatMessageImage from './ChatMessageImage';
import MessageCopyControl from './MessageCopyControl';
import MessageIdChip from './MessageIdChip';
import ToolExitCodeResult from './ToolExitCodeResult';
import QuickReplies from './QuickReplies';
import MessageModelBadge from './MessageModelBadge';
import CoordinationLevelBadge from './CoordinationLevelBadge';
import { shouldHideToolCallMessage } from './hideToolCalls';
import { formatWorkDuration, formatTurnFooter } from './conversationCostFormat';

type DiffLine = {
  type: string;
  content: string;
  lineNum: number;
};

type MessageComponentProps = {
  message: ChatMessage;
  prevMessage: ChatMessage | null;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission?: (suggestion: ClaudePermissionSuggestion) => PermissionGrantResult | null | undefined;
  onStartNewSession?: (command: string) => void;
  /** Fork the saved transcript at this assistant reply. */
  onForkFromMessage?: (transcriptMessageId: string) => void;
  isForkingMessage?: boolean;
  autoExpandTools?: boolean;
  showRawParameters?: boolean;
  showThinking?: boolean;
  showToolCalls?: boolean;
  /** Suppressed by the "Hide errors" preference; decided per list in hideErrors.ts. */
  hiddenAsError?: boolean;
  selectedProject?: Project | null;
  // Owner of the active session (C-MU-UX-MSG-IDENTITY). Threaded from the chat
  // view's selectedSession.owner. `null`/undefined for legacy sessions, where
  // we fall back to the generic provider-logo + "Claude" rendering.
  owner?: SessionOwner | null;
  // Session participants keyed by String(userId), used to resolve a user
  // message's `userId` author stamp to the real sender's avatar/name/colour
  // (B-MU-UX-FIX-MSG-AUTHOR). Optional so standalone renders degrade safely.
  participantsById?: Map<string, SessionParticipant>;
  /**
   * ADR-173 P8: the conversation has user messages by more than one human. Then
   * every prompt (the viewer's own too) is captioned with its author; a solo
   * conversation keeps its earlier look.
   */
  isMultiAuthor?: boolean;
  provider: Provider | string;
  onRequestDeferredHistory?: () => void;
  /** زرّ «استكمِل الآن» على صفّ `stream_recovery_gap` (bypass صريح، بلا إخفاء تلقائي للتنبيه). */
  onResumeStreamRecovery?: (sessionId: string) => void;
  /**
   * T-1737 — مُعرِّف الجلسة الحالية.
   * يُمرَّر إلى ChatActionsContext ليصل CodeBlock دون prop-drilling.
   * يُستخدَم في بناء URL /api/assistant-images لصور المساعد المضمَّنة.
   */
  sessionId?: string | null;
  /** T-2027: this is the one message whose quick replies are interactive. */
  quickReplyEligible?: boolean;
  onQuickReply?: (option: string) => void;
  /** T-2217: the copyable id of this row, decided in the pane (user rows and final replies). */
  displayId?: string | null;
};

type InteractiveOption = {
  number: string;
  text: string;
  isSelected: boolean;
};

const COPY_HIDDEN_TOOL_NAMES = new Set(['Bash', 'Edit', 'Write', 'ApplyPatch']);

const MessageComponent = memo(({ message, prevMessage, createDiff, onFileOpen, onStartNewSession, onForkFromMessage, isForkingMessage, autoExpandTools, showRawParameters, showThinking, showToolCalls, hiddenAsError = false, selectedProject, owner, participantsById, isMultiAuthor = false, provider, onRequestDeferredHistory, onResumeStreamRecovery, sessionId = null, quickReplyEligible = false, onQuickReply, displayId = null }: MessageComponentProps) => {
  const { t, i18n } = useTranslation('chat');
  // خريطة الأدوار (turns) من TurnCostContext — بلا جلب إضافي (البيانات يجلبها
  // ChatInterface مرّة واحدة وتُشارَك عبر السياق).
  const turnCostMap = useTurnCostMap();

  // اتجاه أساس واحد لنصّ الرسالة الخام (غير الماركداون). `dir="auto"` كان
  // يستنتجه من أول حرف قوي، فرسالة عربية تبدأ بأمر لاتيني تُحسب LTR فينقلب
  // ترتيب مقاطعها — نفس عطل فقاعة الماركداون. التفصيل في utils/textDirection.
  const contentDir = useMemo(
    () => resolveTextDirection(message.content) ?? undefined,
    [message.content]
  );
  const { user } = useAuth();
  const { catalog, runAction, liveStatusOf } = useServerActionCatalog();
  const deferredFields = message.deferredPayload?.fields ?? [];
  const hasDeferredMedia = deferredFields.some((field) => field === 'images' || field.startsWith('image'));
  const hasDeferredTool = deferredFields.some((field) => field.startsWith('tool') || field === 'subagentTools');
  // Build a minimal participant view of the signed-in user so the chat reuses
  // the shared avatar component (image with coloured-initial fallback) instead
  // of a hard-coded "U" placeholder.
  const currentUserParticipant = useMemo<SessionParticipant>(() => {
    const username = user?.username ?? '';
    return {
      userId: user?.id ?? username ?? 'me',
      username,
      role: typeof user?.role === 'string' ? user.role : 'user',
      first_seen: '',
      last_seen: '',
      message_count: 0,
      avatarUrl: typeof user?.avatarUrl === 'string' ? user.avatarUrl : null,
    };
  }, [user?.id, user?.username, user?.role, user?.avatarUrl]);

  // Session owner identity (C-MU-UX-MSG-IDENTITY). Owner colour = which brother;
  // shape (owner avatar vs agent pill) = coordinator vs sub-agent. Null owner
  // (legacy session) falls back to the generic provider-logo rendering.
  const ownerParticipant = useMemo<SessionParticipant | null>(() => {
    if (!owner) {
      return null;
    }
    return {
      userId: owner.userId,
      username: owner.username,
      role: 'owner',
      first_seen: '',
      last_seen: '',
      message_count: 0,
      avatarUrl: owner.avatarUrl ?? null,
    };
  }, [owner]);

  // Real author of this user message (B-MU-UX-FIX-MSG-AUTHOR). `message.userId`
  // is the numeric users.id stamped by the server on live WS payloads and
  // history rows (and locally on optimistic sends). Resolution order:
  //   1. matches the signed-in viewer  → their own participant view (avatar);
  //   2. found in the session roster   → that participant (name/avatar/colour);
  //   3. known id, roster not loaded   → deterministic colour from the id;
  //   4. no userId at all              → null = unknown author; the renderer
  //      shows a neutral placeholder and must NOT fall back to the viewer.
  const messageUserId = typeof message.userId === 'number' ? message.userId : undefined;
  const isOwnMessage =
    messageUserId !== undefined && user?.id !== undefined && Number(user.id) === messageUserId;
  const authorParticipant = useMemo<SessionParticipant | null>(() => {
    if (messageUserId === undefined) return null;
    if (isOwnMessage) return currentUserParticipant;
    const known = participantsById?.get(String(messageUserId));
    if (known) return known;
    return {
      userId: messageUserId,
      // ADR-173 P6: a live colleague prompt names itself before the roster loads.
      username: message.authorName ?? '',
      role: 'user',
      first_seen: '',
      last_seen: '',
      message_count: 0,
    };
  }, [messageUserId, isOwnMessage, currentUserParticipant, participantsById, message.authorName]);

  // Per-message coordinator attribution (server commit 9c61b60). An assistant
  // reply carries `coordinatorId` = the participant who LAUNCHED the run that
  // produced it, which may differ from the session owner (the brother who
  // *created* the session). Resolution:
  //   1. coordinatorId resolves in the roster → that participant (name/colour);
  //   2. coordinatorId === the viewer        → the viewer's participant view;
  //   3. coordinatorId set, roster not loaded → minimal view (deterministic id
  //      colour) so the right brother's colour still shows;
  //   4. no coordinatorId (legacy/unknown)   → fall back to the session owner.
  // COLOR still = which brother; only the *source* of identity changes so the
  // header names the brother actually replying, not whoever opened the session.
  const messageCoordinatorId =
    typeof message.coordinatorId === 'number' ? message.coordinatorId : undefined;
  const coordinatorParticipant = useMemo<SessionParticipant | null>(() => {
    if (messageCoordinatorId === undefined) {
      return ownerParticipant;
    }
    if (user?.id !== undefined && Number(user.id) === messageCoordinatorId) {
      return currentUserParticipant;
    }
    const known = participantsById?.get(String(messageCoordinatorId));
    if (known) return known;
    return {
      userId: messageCoordinatorId,
      username: '',
      role: 'owner',
      first_seen: '',
      last_seen: '',
      message_count: 0,
    };
  }, [messageCoordinatorId, ownerParticipant, participantsById, currentUserParticipant, user?.id]);
  const coordinatorColorClass =
    coordinatorParticipant != null ? avatarColorForUser(coordinatorParticipant.userId) : null;

  // Owner-authored user prompt. The HUMAN side of the conversation: a user
  // (blue-bubble) message whose userId stamp matches the session owner is
  // attributed to the owner BY NAME ("User: <owner>"), never as "Coordinator"
  // — that label is reserved for the assistant side (b24c7b1), so viewers can
  // always tell what the human typed apart from what the coordinator replied.
  // Requires the owner identity (b24c7b1's `owner` prop) AND a matching userId
  // stamp; legacy/unstamped rows and other participants are unaffected and
  // keep their B-MU-UX-FIX-MSG-AUTHOR rendering.
  const isOwnerAuthoredMessage =
    message.type === 'user' &&
    owner != null &&
    messageUserId !== undefined &&
    messageUserId === owner.userId;

  // ADR-173 P6: a prompt by another member (not the owner) in a
  // shared conversation carries the same "User: <name>" caption, live and on
  // reload, so the reader knows who wrote it even where the avatar is hidden.
  // P8: with more than one human author, the viewer's own prompt carries its name
  // too, live as after reload (the owner arm above needs the owner, unknown live
  // for a fresh conversation). A solo conversation keeps its earlier look.
  const authorCaptionName = message.type === 'user' && !isOwnerAuthoredMessage && (isMultiAuthor || !isOwnMessage)
    && messageUserId !== undefined && authorParticipant?.username ? authorParticipant.username : null;

  // Externally-originated user prompt: a user row with NO userId stamp. These
  // rows were written straight into the provider transcript from outside the
  // UI (an agent running `claude -p`, a direct CLI session, legacy history) so
  // there is no message_authors row to resolve. Rendered with an explicit
  // "Created outside the UI" caption and a terminal-icon avatar — never a
  // person icon — so viewers cannot mistake machine-injected prompts for a
  // human sender.
  // Note: originKind rows are excluded from this bucket — they are handled by
  // isCoordinatorPrompt / isSystemOriginMessage below.
  const messageOriginKind = typeof message.originKind === 'string' ? message.originKind : undefined;
  const isCoordinatorPrompt = message.type === 'user' && messageOriginKind === 'coordinator';
  // T-1903 (ADR-190): رسالة توجيه (steer) مُحقنة في دور جارٍ من عضوٍ آخر.
  // الإشارة الوحيدة `message.injected === true` من الخادم (تاريخٌ محقَّق أو حدث
  // steer-queued حيّ) — لا تحليل نصّ إطلاقاً. تُقدَّم على isSystemOriginMessage
  // لأنها إنسانٌ حقيقي (userId قائم)، لا رسالة آلية.
  const isInjectedSteerMessage = message.type === 'user' && message.injected === true;
  // توجيه تالٍ لتوجيه سابق من المرسل نفسه: يشاركه الخطّ الرأسي والترويسة.
  const isSteerContinuation =
    isInjectedSteerMessage &&
    prevMessage?.type === 'user' &&
    prevMessage.injected === true &&
    prevMessage.userId === message.userId;
  // ADR-219 S1 (T-2072): a row the CLI framed as non-user input (a relayed
  // cross-session delivery). The server marker decides, never the text, and it
  // wins over every human arm: the live echo can carry the owner's userId stamp.
  const isSyntheticSourceMessage = message.type === 'user' && message.isSynthetic === true
    && !message.isSkillLoad && !isInjectedSteerMessage;
  const isSystemOriginMessage =
    message.type === 'user' &&
    messageOriginKind !== undefined &&
    messageOriginKind !== 'coordinator';
  // Pure external: no userId AND no originKind (legacy CLI / direct injection)
  const isExternalOriginMessage =
    message.type === 'user' &&
    messageUserId === undefined &&
    messageOriginKind === undefined;

  // Consecutive user messages only group when they share an author AND origin
  // kind, so coordinator prompts never merge visually with human bubbles and
  // vice-versa.
  // A compact skill-load line is not a reply: the assistant message after it
  // still opens its own group (provider logo / coordinator header).
  const isGrouped = prevMessage && !prevMessage.isSkillLoad && !prevMessage.isNotice && !prevMessage.turnCheckpoint
    && !message.isNotice && prevMessage.type === message.type &&
    ((prevMessage.type === 'assistant') ||
      (prevMessage.type === 'user' &&
        prevMessage.userId === message.userId &&
        Boolean(prevMessage.isSynthetic) === Boolean(message.isSynthetic) &&
        (prevMessage.originKind ?? undefined) === messageOriginKind) ||
      (prevMessage.type === 'tool') ||
      (prevMessage.type === 'error'));
  const messageRef = useRef<HTMLDivElement | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const userCopyContent = String(message.content || '');
  const formattedMessageContent = useMemo(
    () => message.type === 'error'
      ? resolveServerErrorMessage(message.serverError ?? { code: message.errorCode }, t)
      : formatUsageLimitText(String(message.content || '')),
    [message.content, message.type, message.serverError, message.errorCode, t]
  );
  const assistantCopyContent = message.isToolUse
    ? String(message.displayText || message.content || '')
    : formattedMessageContent;
  const isCommandOrFileEditToolResponse = Boolean(
    message.isToolUse && COPY_HIDDEN_TOOL_NAMES.has(String(message.toolName || ''))
  );
  const shouldShowUserCopyControl = message.type === 'user' && userCopyContent.trim().length > 0;
  const shouldShowAssistantCopyControl = message.type === 'assistant' &&
    !message.isNotice &&
    assistantCopyContent.trim().length > 0 &&
    !isCommandOrFileEditToolResponse;
  // Only a persisted, completed assistant text row can anchor a transcript
  // fork. Never derive this from the display message's UI key/id: that key is
  // intentionally synthetic for pagination and streaming reconciliation.
  const transcriptMessageId =
    typeof message.transcriptMessageId === 'string' && message.transcriptMessageId.trim()
      ? message.transcriptMessageId
      : null;
  const isPrimaryAssistantText =
    message.type === 'assistant' &&
    !message.isThinking &&
    !message.isToolUse &&
    !message.isInteractivePrompt &&
    !message.isTaskNotification &&
    !message.isNotice &&
    Boolean(formattedMessageContent.trim());
  // T-2027: a trailing ```choices fence (primary text only) — cut before Markdown.
  const parsedChoices = useMemo(
    () => (isPrimaryAssistantText ? parseChoices(formattedMessageContent) : null),
    [isPrimaryAssistantText, formattedMessageContent],
  );
  // B-1665: agy `send_message(...)` written as reply text → cards. Decided by the
  // provider of THIS row (a session can change provider mid-way), not the session's.
  const agyTextCalls = useMemo(() => {
    if (!isPrimaryAssistantText || message.isStreaming) return null;
    if ((message.provider ?? provider) !== 'antigravity') return null;
    const extracted = extractAgyTextToolCalls(parsedChoices ? parsedChoices.body : formattedMessageContent);
    return extracted.calls.length > 0 ? extracted : null;
  }, [isPrimaryAssistantText, message.isStreaming, message.provider, provider, parsedChoices, formattedMessageContent]);
  const showForkAction = isPrimaryAssistantText && onForkFromMessage !== undefined;
  const forkDisabledReason = !getProviderCapabilities(provider).messageFork?.supported
    ? t('messageFork.errors.unsupported_provider')
    : message.isStreaming
      ? t('messageFork.awaitingCompletion')
      : !transcriptMessageId ? t('messageFork.errors.unsupported_cutoff') : null;

  // Context value for inline exec buttons — inlineExecEnabled=true فقط
  // لرسائل المساعد الرئيسية (ليس tool use ولا thinking).
  // T-1737: sessionId مُضمَّن هنا ليصل CodeBlock دون prop-drilling عبر ReactMarkdown.
  const assistantActionsCtx = useMemo(
    () => ({
      catalog,
      runAction,
      userRole: user?.role,
      inlineExecEnabled: true,
      liveStatusOf,
      sessionId,
      messageTimestamp: message.timestamp ?? null,
      shareProjectId: isPrimaryAssistantText && !message.isStreaming ? selectedProject?.projectId : undefined,
      onShareFileOpen: onFileOpen,
      projectRoot: selectedProject?.fullPath,
    }),
    [catalog, runAction, user?.role, liveStatusOf, sessionId, isPrimaryAssistantText, message.isStreaming,
      message.timestamp, selectedProject?.projectId, selectedProject?.fullPath, onFileOpen],
  );

  useEffect(() => {
    const node = messageRef.current;
    if (!autoExpandTools || !node || !message.isToolUse) return;

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting && !isExpanded) {
            setIsExpanded(true);
            const details = node.querySelectorAll<HTMLDetailsElement>('details');
            details.forEach((detail) => {
              detail.open = true;
            });
          }
        });
      },
      { threshold: 0.1 }
    );

    observer.observe(node);

    return () => {
      observer.unobserve(node);
    };
  }, [autoExpandTools, isExpanded, message.isToolUse]);

  const formattedTime = useMemo(() => {
    const d = new Date(message.timestamp);
    // Guard against missing/invalid timestamps (e.g. some agy tool_use or
    // thinking events arrive without one) so we never render "Invalid Date".
    if (Number.isNaN(d.getTime())) return '';
    const timeStr = d.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
    // Force day-month-year order regardless of locale (toLocaleDateString orders
    // by locale: en-US puts month first, we always want day first).
    const day = d.getDate();
    const month = d.toLocaleString(i18n.language, { month: 'short' });
    const year = d.getFullYear();
    // Bug 7: the "،" (Arabic comma) between the date and time was hard-coded
    // regardless of the active locale, so it also showed up in English/other
    // locales (e.g. "25 Jul 2026، 10:30 PM"). Use the locale-appropriate list
    // separator instead of a fixed Arabic punctuation mark.
    const separator = i18n.language.startsWith('ar') ? '،' : ',';
    return `${day} ${month} ${year}${separator} ${timeStr}`;
  }, [message.timestamp, i18n.language]);

  const fullDateTime = useMemo(() => {
    const d = new Date(message.timestamp);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString(i18n.language, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  }, [message.timestamp, i18n.language]);

  // `<time dateTime>` requires a string; normalise the (string | number | Date)
  // timestamp to a machine-readable ISO value, falling back to an empty string
  // for invalid dates so the attribute stays valid.
  const isoTimestamp = useMemo(() => {
    const d = new Date(message.timestamp);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }, [message.timestamp]);
  // تذييل الرسالة: "استغرق 42 ث · 18.3K توكن · $0.12"
  // يجمع المدة + التوكنز + الكلفة من الدور المطابق في خريطة الأدوار.
  const messageTurnFooter = useMemo(() => {
    if (message.type !== 'assistant') return null;
    const isArabic = i18n.language.startsWith('ar');
    // المدة — null إن غابت أو كانت غير صالحة.
    const hasDuration = Number.isFinite(message.turnDurationMs) && message.turnDurationMs! >= 0;
    const durationPart = hasDuration
      ? `${isArabic ? 'استغرق' : t('messageMetadata.turnDurationTook', { defaultValue: 'Took' })} ${formatWorkDuration(message.turnDurationMs, isArabic ? 'ar' : 'en')}`
      : null;
    // الدور يُطابَق بـ transcriptMessageId (= raw.uuid مجرّد كما يُصدره الخادم)
    // لا بـ message.id الذي هو `${uuid}_${partIndex}`. يراجع message.id
    // كاحتياط إن غاب transcriptMessageId (رسائل قديمة / رسائل غير كلود).
    const lookupKey = typeof message.transcriptMessageId === 'string' && message.transcriptMessageId.trim()
      ? message.transcriptMessageId
      : typeof message.id === 'string' ? message.id : null;
    const turn = lookupKey ? (turnCostMap.get(lookupKey) ?? null) : null;
    const tokensLabel = t('conversationCost.turnTokens', { defaultValue: 'tokens' });
    const composed = formatTurnFooter(durationPart, turn, tokensLabel);
    return composed || null;
  }, [message.type, message.turnDurationMs, message.transcriptMessageId, message.id, i18n.language, turnCostMap, t]);
  const shouldHideThinkingMessage = Boolean(message.isThinking && !showThinking);
  // "Show tool calls" (default ON): drop tool-use cards and sub-agent containers
  // from the transcript only when the user turns it off, while keeping
  // interactive prompts and errored results visible.
  const shouldHideToolCall = shouldHideToolCallMessage(message, showToolCalls);
  // Stale-resume error: the backend reported the conversation no longer exists
  // instead of silently restarting. Surface an explicit retry action.
  const isSessionNotResumable =
    message.type === 'error' && message.errorCode === 'conversation_not_found';
  // فجوة استرداد البثّ: التنبيه لا يُخفى تلقائياً (فيتو qa-critic)؛ الزرّ هو
  // المسار الصريح الوحيد لاستئناف الاسترجاع الموسَّع لنفس الجلسة.
  const isStreamRecoveryGap =
    message.type === 'error' && message.errorCode === 'stream_recovery_gap';
  const streamRecoveryGapSessionId = message.sessionId || sessionId || null;

  if (shouldHideThinkingMessage) {
    return null;
  }

  if (shouldHideToolCall || hiddenAsError) {
    return null;
  }

  // T-2095: what this turn changed: one chip line, never a bubble.
  if (message.turnCheckpoint) {
    const chipSessionId = message.sessionId || sessionId || null;
    return (
      <div ref={messageRef} data-message-timestamp={message.timestamp || undefined} className="chat-message px-3 sm:px-0">
        <TurnChangesChip
          checkpoint={message.turnCheckpoint}
          onOpen={(turnSeq) => { if (chipSessionId) openTurnChanges({ sessionId: chipSessionId, turnSeq }); }}
        />
      </div>
    );
  }

  // T-2113: an owner-only notice (an ending sign-in) is not rendered for anyone else.
  if (message.isNotice && !isNoticeForUser(message, user?.id)) {
    return null;
  }

  return (
    <div
      ref={messageRef}
      data-message-timestamp={message.timestamp || undefined}
      className={`chat-message ${message.type} ${isGrouped ? 'grouped' : ''} ${
        message.type === 'user' && !isCoordinatorPrompt && !isSystemOriginMessage && !isInjectedSteerMessage
          && !isSyntheticSourceMessage
          ? 'flex justify-end px-3 sm:px-0'
          : 'px-3 sm:px-0'
      } ${isSteerContinuation ? '!mt-0' : ''}`}
    >
      {message.isNotice ? (
        /* B-1624: a neutral server notice (a Codex user stop, a B-1699 scheduled wake-up): one muted line,
         * no error colour, no copy control, never grouped with a reply. T-2113 adds hook-health,
         * lost-writes and sign-in-ending lines with their own tone (ChatNoticeLine). */
        <ChatNoticeLine message={message} contentDir={contentDir} viewerUserId={user?.id} />
      ) : message.isSkillLoad ? (
        /* Skill body injected by Claude after a Skill tool call: one compact,
         * expandable line instead of a bubble. Logical properties only. */
        <details className="group/skill w-full py-0.5" data-skill-load>
          <summary
            className="flex cursor-pointer list-none items-center gap-2 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"
            title={t('skillLoad.expand', { defaultValue: 'Show skill content' })}
          >
            <Sparkles className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            <span className="font-medium">
              {t('skillLoad.label', { name: message.skillName ?? '', defaultValue: 'Skill loaded: {{name}}' })}
            </span>
            <ChevronDown className="h-3 w-3 flex-shrink-0 transition-transform group-open/skill:rotate-180" aria-hidden="true" />
          </summary>
          <pre
            className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-2 text-xs text-muted-foreground"
            dir={contentDir}
          >
            {message.content}
          </pre>
        </details>
      ) : isSyntheticSourceMessage ? (
        /* ADR-219 S1: the delivered wrapper text, collapsed and muted. The readable
         * inbound bubble is PeerMessageCard, built from the relay frame. */
        <details className="group/synthetic w-full py-0.5" data-synthetic-message>
          <summary className="flex cursor-pointer list-none items-center gap-2 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <Bot className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
            <span className="font-medium">{t('syntheticMessage.label')}</span>
            <span className="sr-only">{t('syntheticMessage.expand')}</span>
            <ChevronDown className="h-3 w-3 flex-shrink-0 transition-transform group-open/synthetic:rotate-180" aria-hidden="true" />
          </summary>
          <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-2 text-xs text-muted-foreground" dir={contentDir}>
            {message.content}
          </pre>
        </details>
      ) : isCoordinatorPrompt ? (
        /* ── Coordinator → Sub-agent prompt ─────────────────────────────────
         * A user-role row carrying originKind:'coordinator': the main agent
         * (coordinator) directed a sub-agent via Task/Agent tool. Never a
         * blue human bubble. Rendered on the LEFT as a distinct machine row
         * with an amber/orange accent so it is visually unambiguous. */
        <div
          className="w-full"
          aria-label={t('coordinatorPrompt.ariaLabel', { defaultValue: 'Coordinator prompt to sub-agent' })}
        >
          {!isGrouped && (
            <div className="mb-1.5 flex items-center gap-2">
              {/* Agent delegation icon */}
              <span className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full bg-amber-500/20 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400" aria-hidden="true">
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M7.5 21 3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5 4.5 4.5m0 0L16.5 12M21 3H7.5" />
                </svg>
              </span>
              <span className="text-[11px] font-semibold uppercase text-amber-600 dark:text-amber-400">
                {t('coordinatorPrompt.label', { defaultValue: 'Coordinator → Sub-agent' })}
              </span>
            </div>
          )}
          <div className="ms-9 rounded-lg border border-amber-200/60 bg-amber-50/50 px-3 py-2 dark:border-amber-700/40 dark:bg-amber-900/10">
            <div
              className="whitespace-pre-wrap break-words text-sm text-foreground"
              dir={contentDir}
            >
              {message.content}
            </div>
            <div className="mt-1 flex items-center justify-end gap-1 text-[11px] text-amber-500 dark:text-amber-400">
              {displayId && <MessageIdChip id={displayId} />}
              {shouldShowUserCopyControl && (
                <MessageCopyControl content={userCopyContent} messageType="user" />
              )}
              {formattedTime && (
                <time dateTime={isoTimestamp} title={fullDateTime} className="cursor-default">
                  {formattedTime}
                </time>
              )}
            </div>
          </div>
        </div>
      ) : isInjectedSteerMessage ? (
        <SteerBubble
          senderName={
            message.steerSenderDisplayName
            || authorParticipant?.username
            || t('steer.bubble.unknownSender', { defaultValue: 'Colleague' })
          }
          content={message.content ?? ''}
          deliveryStatus={(message.deliveryStatus as 'queued' | 'delivered' | 'unconfirmed' | 'rejected' | undefined) ?? 'delivered'}
          contentDir={contentDir}
          formattedTime={formattedTime}
          isContinuation={isSteerContinuation}
          images={message.images}
          files={message.steerFiles}
        />
      ) : isSystemOriginMessage ? (
        /* ── System / automated message (peer / channel / task-notification) ─
         * Other machine-originated originKind values. Rendered as a neutral
         * inline system note — no bubble, no human attribution. */
        <div
          className="w-full"
          aria-label={t('systemMessage.ariaLabel', { defaultValue: 'Automated system message' })}
        >
          <div className="flex items-center gap-2 py-0.5">
            <span className="inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full bg-gray-400 dark:bg-gray-500" aria-hidden="true" />
            {/* التسمية والمحتوى شقيقان لا متداخلان: `dir="auto"` على الغلاف
                كان يقرأ أول حرف قوي فيجده حرف التسمية المترجَمة دائماً، فلا
                رأي للمحتوى في اتجاه نفسه. الآن كلٌّ يحسم اتجاهه بمحتواه. */}
            <span className="text-xs italic text-muted-foreground">
              <span className="me-1 font-medium not-italic text-muted-foreground">
                [{t('systemMessage.label', { defaultValue: 'System message' })}]
              </span>
              <span dir={contentDir}>{message.content}</span>
            </span>
            {formattedTime && (
              <time dateTime={isoTimestamp} title={fullDateTime} className="ms-auto cursor-default text-[10px] text-muted-foreground">
                {formattedTime}
              </time>
            )}
          </div>
        </div>
      ) : message.type === 'user' ? (
        /* ── Human user bubble on the right ─────────────────────────────── */
        /* `gap`, NOT `space-x`. Tailwind's `space-x-*` emits a PHYSICAL
           margin-left on every child but the first and does not flip under
           `dir="rtl"` (it needs an explicit `space-x-reverse`), so in Arabic
           the gap landed on the far side of each child and the blue bubble sat
           flush against the avatar. `gap` is a flex property — it follows the
           writing direction on its own. */
        <div className="flex w-full items-end gap-0 sm:w-auto sm:max-w-[85%] sm:gap-3 md:max-w-md lg:max-w-lg xl:max-w-xl">
          <div
            data-user-message-bubble
            className="group flex-1 rounded-2xl rounded-br-md bg-[var(--user-bubble-background,hsl(var(--primary)))] px-3 py-2 text-[hsl(var(--user-bubble-foreground,var(--primary-foreground)))] shadow-sm sm:flex-initial sm:px-4">
            {/* Owner-authored prompt: a "User: <owner>" caption attributing
             * this themed bubble to the human who typed it — never the
             * "Coordinator" label, which belongs to the assistant side only.
             * Shown once per group (the avatar beside the bubble carries the
             * same identity). */}
            {isOwnerAuthoredMessage && !isGrouped && ownerParticipant && (
              <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-[hsl(var(--user-bubble-muted-foreground,var(--primary-foreground)))]">
                <span dir="auto">
                  {t('userAuthor.withName', { username: ownerParticipant.username, defaultValue: 'User: {{username}}' })}
                </span>
              </div>
            )}
            {authorCaptionName && !isGrouped && (
              <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-[hsl(var(--user-bubble-muted-foreground,var(--primary-foreground)))]">
                <span dir="auto">
                  {t('userAuthor.withName', { username: authorCaptionName, defaultValue: 'User: {{username}}' })}
                </span>
              </div>
            )}
            {/* Externally-originated prompt: explicit terminal-icon caption so
             * the bubble is never mistaken for a human sender (the grey
             * terminal avatar beside the bubble carries the same identity, but
             * is hidden on mobile — the caption is the always-visible cue). */}
            {isExternalOriginMessage && !isGrouped && (
              <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-[hsl(var(--user-bubble-muted-foreground,var(--primary-foreground)))]">
                <svg className="h-3 w-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6.75 7.5l3 2.25-3 2.25m4.5 0h3M5.25 20.25h13.5A2.25 2.25 0 0021 18V6a2.25 2.25 0 00-2.25-2.25H5.25A2.25 2.25 0 003 6v12a2.25 2.25 0 002.25 2.25z" />
                </svg>
                <span dir="auto">
                  {t('externalOrigin.label', { defaultValue: 'Created outside the UI' })}
                </span>
              </div>
            )}
            <div
              className="whitespace-pre-wrap break-words text-sm"
              dir={contentDir}
            >
              {/* ADR-239: person @tokens outside code as isolated LTR runs (text only). */}
              {typeof message.content === 'string' ? <ChatMentionText text={message.content} /> : message.content}
            </div>
            {/* ADR-249: the sessions this message carried, as collapsed cards (never their text). */}
            {message.excerptRefs && message.excerptRefs.length > 0 && <ExcerptCards refs={message.excerptRefs} />}
            {message.images && message.images.length > 0 && (
              <div className="mt-2 grid grid-cols-2 gap-2">
                {message.images.map((img, idx) => (
                  /* T-1235: opens an in-app lightbox instead of window.open —
                     a `data:` URL opened as a top-level document is both a
                     hostile-SVG surface and, on mobile, a dead end. */
                  <ChatMessageImage key={img.name || idx} src={img.data} alt={img.name} />
                ))}
              </div>
            )}
            {typeof message.sharedImageCount === 'number' && message.sharedImageCount > 0 && (
              <div className="mt-2 flex items-center gap-1.5 text-xs text-[hsl(var(--user-bubble-muted-foreground,var(--primary-foreground)))]">
                <ImageOff className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                <span>{t('sharedWriting.turnImages', { count: message.sharedImageCount })}</span>
              </div>
            )}
            {typeof message.imagesOmitted === 'number' && message.imagesOmitted > 0 && (
              <div
                role="status"
                aria-live="polite"
                className="mt-2 flex items-start gap-1.5 rounded-lg border border-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.25)] bg-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.1)] px-2.5 py-2 text-xs text-[hsl(var(--user-bubble-foreground,var(--primary-foreground)))]"
              >
                <ImageOff className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                <span>{t('images.omitted', { count: message.imagesOmitted })}</span>
              </div>
            )}
            {hasDeferredMedia && (
              <button
                type="button"
                onClick={onRequestDeferredHistory}
                className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.1)] px-2.5 py-1.5 text-xs text-[hsl(var(--user-bubble-foreground,var(--primary-foreground)))] transition-colors hover:bg-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--user-bubble-foreground,var(--primary-foreground))/0.6)]"
              >
                <ImageOff className="h-3.5 w-3.5" aria-hidden="true" />
                {t('history.loadDeferredImages', { defaultValue: 'Load image details' })}
              </button>
            )}
            <div className="mt-1 flex items-center justify-end gap-1 text-xs text-[hsl(var(--user-bubble-muted-foreground,var(--primary-foreground)))]">
              {displayId && <MessageIdChip id={displayId} tone="user-bubble" />}
              {shouldShowUserCopyControl && (
                <MessageCopyControl content={userCopyContent} messageType="user" tone="user-bubble" />
              )}
              {formattedTime && (
                <time
                  dateTime={isoTimestamp}
                  title={fullDateTime}
                  className="cursor-default"
                >
                  {formattedTime}
                </time>
              )}
            </div>
          </div>
          {!isGrouped && (
            <div className="hidden flex-shrink-0 sm:flex">
              {isOwnerAuthoredMessage && ownerParticipant ? (
                /* Owner-authored prompt: the owner's coloured avatar labelled
                 * with the owner's own name ("User: <owner>"), keeping
                 * COLOR = which brother while the "Coordinator" identity stays
                 * exclusive to the assistant side (b24c7b1). */
                <ParticipantAvatar
                  participant={ownerParticipant}
                  size="sm"
                  locale={i18n.language}
                  t={t}
                  avatarUrl={ownerParticipant.avatarUrl ?? undefined}
                  ariaLabel={t('userAuthor.withName', { username: ownerParticipant.username, defaultValue: 'User: {{username}}' })}
                />
              ) : authorParticipant ? (
                <ParticipantAvatar
                  participant={authorParticipant}
                  size="sm"
                  locale={i18n.language}
                  t={t}
                  avatarUrl={authorParticipant.avatarUrl ?? undefined}
                />
              ) : (
                /* No userId stamp — the row was written to the transcript from
                 * outside the UI (agent `claude -p`, direct CLI, legacy
                 * history): neutral grey TERMINAL avatar, never a person icon
                 * and never the viewing user's avatar. */
                <span
                  role="img"
                  aria-label={t('externalOrigin.label', { defaultValue: 'Created outside the UI' })}
                  title={t('externalOrigin.label', { defaultValue: 'Created outside the UI' })}
                  className="inline-flex h-6 w-6 select-none items-center justify-center rounded-full bg-gray-400 text-white dark:bg-gray-600"
                >
                  <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6.75 7.5l3 2.25-3 2.25m4.5 0h3M5.25 20.25h13.5A2.25 2.25 0 0021 18V6a2.25 2.25 0 00-2.25-2.25H5.25A2.25 2.25 0 003 6v12a2.25 2.25 0 002.25 2.25z" />
                  </svg>
                </span>
              )}
            </div>
          )}
        </div>
      ) : message.isTaskNotification ? (
        /* Compact task notification on the left (B-94).
         * Reconcile cards (isReconcile) share the same layout but carry a
         * green indicator and a faint inset-start border to signal the
         * background completion that was missed by the stopped notification. */
        <div className="w-full">
          {/* الاتجاه على span النصّ وحده. وضع `dir="auto"` على صفّ الـflex
              يقلب **التخطيط** (موضع نقطة الحالة وشريط `border-s-2`) لا ترتيب
              النصّ. عينة مختلطة الاتجاه تثبت أن الحسم يخص النص وحده. */}
          <div
            className={`flex items-center gap-2 py-0.5${message.isReconcile ? ' border-s-2 border-green-400/50 ps-2 dark:border-green-500/40' : ''}`}
          >
            <span
              className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                message.taskStatus === 'completed'
                  ? 'bg-green-400 dark:bg-green-500'
                  : 'bg-amber-400 dark:bg-amber-500'
              }`}
            />
            <span className="text-xs text-muted-foreground" dir={contentDir}>
              {message.content}
            </span>
          </div>
        </div>
      ) : (
        /* Claude/Error/Tool messages on the left */
        <div
          data-assistant-message-layout
          className="grid w-full grid-cols-[auto_minmax(0,1fr)] gap-x-3"
        >
          {!isGrouped && (
            /* Same fix as the user row above: `space-x-3` left the coordinator
               name ("منسّق Nawras") touching the avatar in RTL. */
            <div
              data-assistant-identity
              className="col-span-2 mb-2 grid grid-cols-subgrid items-center"
            >
              {message.type === 'error' ? (
                <div aria-hidden="true" className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-red-600 text-sm text-white">
                  !
                </div>
              ) : message.type === 'tool' ? (
                <div aria-hidden="true" className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-muted-foreground text-sm text-background">
                  🔧
                </div>
              ) : (
                /* Coordinator (main assistant): provider logo plus, when the
                 * coordinator of THIS reply is known, that brother's coloured
                 * avatar — resolved per-message from `coordinatorId`, falling
                 * back to the session owner — so the brother actually replying
                 * is obvious at a glance (no hover), even mid-handover. */
                <div className="flex flex-shrink-0 items-center gap-1.5">
                  <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full p-1 text-sm text-white">
                    <SessionProviderLogo provider={provider} className="h-full w-full" />
                  </div>
                  {coordinatorParticipant && (
                    <ParticipantAvatar
                      participant={coordinatorParticipant}
                      size="sm"
                      locale={i18n.language}
                      t={t}
                      avatarUrl={coordinatorParticipant.avatarUrl ?? undefined}
                    />
                  )}
                </div>
              )}
              <div className="text-sm font-medium text-foreground">
                {message.type === 'error'
                  ? t('messageTypes.error')
                  : message.type === 'tool'
                    ? t('messageTypes.tool')
                    : coordinatorParticipant && coordinatorParticipant.username
                      ? t('coordinator.withName', { username: coordinatorParticipant.username, defaultValue: 'Coordinator: {{username}}' })
                      // T-224 (م0): اسم العرض من الواصف — hermes/kimi/deepseek/glm
                      // تظهر بأسمائها الصحيحة بدل «Claude» الخاطئة.
                      : getProviderDisplayName(provider)}
              </div>
            </div>
          )}

          <div
            data-assistant-message-content
            className={cn('min-w-0', isGrouped ? 'col-span-2' : 'col-start-2')}
          >

            {isSessionNotResumable ? (
              <div className="rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-800 dark:bg-red-900/20">
                <p className="text-sm text-red-800 [overflow-wrap:anywhere] dark:text-red-200" dir={i18n.language.startsWith('ar') ? 'rtl' : 'ltr'}>
                  {formattedMessageContent}
                </p>
                <button
                  type="button"
                  onClick={() => onStartNewSession?.(String(message.failedCommand || ''))}
                  disabled={!message.failedCommand || !onStartNewSession}
                  aria-label={t('sessionNotResumable.startNew')}
                  className="mt-3 inline-flex items-center rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-red-500 dark:hover:bg-red-600"
                >
                  {t('sessionNotResumable.startNew')}
                </button>
              </div>
            ) : isStreamRecoveryGap ? (
              <div className="rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-800 dark:bg-red-900/20">
                <p className="text-sm text-red-800 [overflow-wrap:anywhere] dark:text-red-200" dir={i18n.language.startsWith('ar') ? 'rtl' : 'ltr'}>
                  {formattedMessageContent}
                </p>
                <button
                  type="button"
                  onClick={() => streamRecoveryGapSessionId && onResumeStreamRecovery?.(streamRecoveryGapSessionId)}
                  disabled={!streamRecoveryGapSessionId || !onResumeStreamRecovery}
                  aria-label={t('streamRecoveryGapResume')}
                  className="mt-3 inline-flex items-center rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-red-500 dark:hover:bg-red-600"
                >
                  {t('streamRecoveryGapResume')}
                </button>
              </div>
            ) : message.isToolUse ? (
              <>
                {/*
                 * Sub-agent badge: a delegation container (`Task`, its rename
                 * `Agent`, or any row carrying the neutral `subagent` record)
                 * hands work to a child agent. Surfaced as a small pill so the
                 * user can tell the work is done by a delegated agent.
                 */}
                {message.isSubagentContainer && (
                  <div className="mb-1.5 flex">
                    {coordinatorParticipant && coordinatorParticipant.username && coordinatorColorClass ? (
                      /* Sub-agent launched within a coordinator's run: tint the
                       * pill with that brother's colour (COLOR = which brother),
                       * resolved per-message from `coordinatorId`, while the pill
                       * SHAPE keeps it distinct from the coordinator avatar. */
                      <span
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase text-white',
                          coordinatorColorClass,
                        )}
                        aria-label={t('subagent.badgeLabel', { defaultValue: 'Sub-agent task' })}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-card/80" aria-hidden="true" />
                        {t('subagent.shortBadge', { defaultValue: 'Sub-agent' })}
                        <span className="font-normal normal-case opacity-90">· {coordinatorParticipant.username}</span>
                      </span>
                    ) : (
                      <span
                        className="inline-flex items-center gap-1 rounded-md border border-purple-300/70 bg-purple-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-purple-700 dark:border-purple-700/60 dark:bg-purple-900/30 dark:text-purple-200"
                        aria-label={t('subagent.badgeLabel', { defaultValue: 'Sub-agent task' })}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-purple-500 dark:bg-purple-400" aria-hidden="true" />
                        {t('subagent.shortBadge', { defaultValue: 'Sub-agent' })}
                      </span>
                    )}
                  </div>
                )}

                <div className="flex flex-col">
                  <div className="flex flex-col">
                    <Markdown className="prose prose-sm max-w-none dark:prose-invert">
                      {String(message.displayText || '')}
                    </Markdown>
                  </div>
                </div>

                {/* B-1665: a container still renders while its input is deferred
                    (light history); its title then comes from `subagent`. */}
                {(message.toolInput || message.isSubagentContainer) && (
                  <ToolRenderer
                    toolName={message.toolName || 'UnknownTool'}
                    toolInput={message.toolInput}
                    toolResult={message.toolResult}
                    toolId={message.toolId}
                    mode="input"
                    onFileOpen={onFileOpen}
                    createDiff={createDiff}
                    selectedProject={selectedProject}
                    autoExpandTools={autoExpandTools}
                    showRawParameters={showRawParameters}
                    rawToolInput={typeof message.toolInput === 'string' ? message.toolInput : undefined}
                    isSubagentContainer={message.isSubagentContainer}
                    subagentState={message.subagentState}
                    subagent={message.subagent}
                  />
                )}

                {/* B-1665: the explicit deferral marker decides, not the absence
                    of a result — a completed tool usually has its result here. */}
                {hasDeferredTool && !message.toolInput && (
                  <button
                    type="button"
                    onClick={onRequestDeferredHistory}
                    className="mt-2 inline-flex w-fit items-center rounded-md bg-muted px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {t('history.loadDeferredTool', { defaultValue: 'Load tool details' })}
                  </button>
                )}

                {/* Tool Result Section */}
                {message.backgroundAgentAck ? (
                  <div className="mt-1 inline-flex w-fit items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
                    <span className="h-1.5 w-1.5 rounded-full bg-purple-500 dark:bg-purple-400" aria-hidden="true" />
                    {t('subagent.backgroundLaunched')}
                  </div>
                ) : message.toolResult && !shouldHideToolResult(message.toolName || 'UnknownTool', message.toolResult) && (
                  message.toolResult.isError ? (
                    // Error results - red error box with content
                    <div
                      id={`tool-result-${message.toolId}`}
                      className="relative mt-2 scroll-mt-4 rounded border border-red-200/60 bg-red-50/50 p-3 dark:border-red-800/40 dark:bg-red-950/10"
                    >
                      <div className="relative mb-2 flex items-center gap-1.5">
                        <svg className="h-4 w-4 text-red-500 dark:text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                        <span className="text-xs font-medium text-red-700 dark:text-red-300">{t('messageTypes.error')}</span>
                      </div>
                      <div className="relative text-sm text-red-900 dark:text-red-100">
                        <Markdown className="prose prose-sm prose-red max-w-none dark:prose-invert">
                          {String(message.toolResult.content || '')}
                        </Markdown>
                      </div>
                    </div>
                  ) : typeof message.toolResult.exitCode === 'number' ? (
                    <ToolExitCodeResult
                      toolId={message.toolId}
                      exitCode={message.toolResult.exitCode}
                      content={String(message.toolResult.content || '')}
                    />
                  ) : (
                    // Non-error results - route through ToolRenderer (single source of truth)
                    <div id={`tool-result-${message.toolId}`} className="scroll-mt-4">
                      <ToolRenderer
                        toolName={message.toolName || 'UnknownTool'}
                        toolInput={message.toolInput}
                        toolResult={message.toolResult}
                        toolId={message.toolId}
                        mode="result"
                        onFileOpen={onFileOpen}
                        createDiff={createDiff}
                        selectedProject={selectedProject}
                        autoExpandTools={autoExpandTools}
                        isSubagentContainer={message.isSubagentContainer}
                        subagentState={message.subagentState}
                      />
                    </div>
                  )
                )}
              </>
            ) : message.isInteractivePrompt ? (
              // Special handling for interactive prompts
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-900/20">
                <div className="flex items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-amber-500">
                    <svg className="h-5 w-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </div>
                  <div className="flex-1">
                    <h4 className="mb-3 text-base font-semibold text-amber-900 dark:text-amber-100">
                      {t('interactive.title')}
                    </h4>
                    {(() => {
                      const lines = (message.content || '').split('\n').filter((line) => line.trim());
                      const questionLine = lines.find((line) => line.includes('?')) || lines[0] || '';
                      const options: InteractiveOption[] = [];

                      // Parse the menu options
                      lines.forEach((line) => {
                        // Match lines like "❯ 1. Yes" or "  2. No"
                        const optionMatch = line.match(/[❯\s]*(\d+)\.\s+(.+)/);
                        if (optionMatch) {
                          const isSelected = line.includes('❯');
                          options.push({
                            number: optionMatch[1],
                            text: optionMatch[2].trim(),
                            isSelected
                          });
                        }
                      });

                      return (
                        <>
                          {/* سؤال المزوّد وخياراته نصّ حرّ بلغة المستخدم —
                              كلٌّ يحسم اتجاهه بمحتواه لا بلغة الواجهة. */}
                          <p
                            className="mb-4 text-sm text-amber-800 dark:text-amber-200"
                            dir={resolveTextDirection(questionLine) ?? undefined}
                          >
                            {questionLine}
                          </p>

                          {/* Option buttons */}
                          <div className="mb-4 space-y-2">
                            {options.map((option) => (
                              <button
                                key={option.number}
                                className={`w-full rounded-lg border-2 px-4 py-3 text-start transition-all ${option.isSelected
                                  ? 'border-amber-600 bg-amber-600 text-white shadow-md dark:border-amber-700 dark:bg-amber-700'
                                  : 'border-amber-300 bg-card text-amber-900 dark:border-amber-700 dark:text-amber-100'
                                  } cursor-not-allowed opacity-75`}
                                disabled
                              >
                                <div className="flex items-center gap-3">
                                  <span className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full text-sm font-bold ${option.isSelected
                                    ? 'bg-card/20'
                                    : 'bg-amber-100 dark:bg-amber-800/50'
                                    }`}>
                                    {option.number}
                                  </span>
                                  <span
                                    className="flex-1 text-sm font-medium sm:text-base"
                                    dir={resolveTextDirection(option.text) ?? undefined}
                                  >
                                    {option.text}
                                  </span>
                                  {option.isSelected && (
                                    <span className="text-lg">❯</span>
                                  )}
                                </div>
                              </button>
                            ))}
                          </div>

                          <div className="rounded-lg bg-amber-100 p-3 dark:bg-amber-800/30">
                            <p className="mb-1 text-sm font-medium text-amber-900 dark:text-amber-100">
                              {t('interactive.waiting')}
                            </p>
                            <p className="text-xs text-amber-800 dark:text-amber-200">
                              {t('interactive.instruction')}
                            </p>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>
              </div>
            ) : message.isThinking ? (
              /* Thinking messages — inline when showThinking is ON (no toggle row) */
              <div className="text-sm text-muted-foreground">
                <Markdown className="prose prose-sm prose-gray max-w-none opacity-75 dark:prose-invert">
                  {message.content}
                </Markdown>
              </div>
            ) : (
              <div className="text-sm text-foreground">
                {/* Inline reasoning — no toggle row when showThinking is ON */}
                {showThinking && message.reasoning && (
                  <div className="mb-2 whitespace-pre-wrap text-sm text-muted-foreground opacity-75">
                    {message.reasoning}
                  </div>
                )}

                {(() => {
                  const content = formattedMessageContent;

                  // Detect if content is pure JSON (starts with { or [)
                  const trimmedContent = content.trim();
                  if ((trimmedContent.startsWith('{') || trimmedContent.startsWith('[')) &&
                    (trimmedContent.endsWith('}') || trimmedContent.endsWith(']'))) {
                    try {
                      const parsed = JSON.parse(trimmedContent);
                      const formatted = JSON.stringify(parsed, null, 2);

                      return (
                        <div className="my-2">
                          <div className="mb-2 flex items-center gap-2 text-sm text-muted-foreground">
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                            </svg>
                            <span className="font-medium">{t('json.response')}</span>
                          </div>
                          <div className="overflow-hidden rounded-lg border border-gray-600/30 bg-gray-800 dark:border-gray-700 dark:bg-gray-900">
                            <pre dir="ltr" className="overflow-x-auto p-4">
                              <code className="block whitespace-pre font-mono text-sm text-gray-100 dark:text-gray-200">
                                {formatted}
                              </code>
                            </pre>
                          </div>
                        </div>
                      );
                    } catch {
                      // Not valid JSON, fall through to normal rendering
                    }
                  }

                  // Normal rendering for non-JSON content
                  return message.type === 'assistant' ? (
                    <ChatActionsContext.Provider value={assistantActionsCtx}>
                      {/* `streaming` يمنع اهتزاز اتجاه الفقاعة بينما ينمو النصّ
                          10 مرات/ثانية (14.4% من الرسائل العربية الحقيقية كانت
                          تنقلب وسط القراءة). التفصيل في utils/textDirection. */}
                      <Markdown
                        className="prose prose-sm prose-gray max-w-none dark:prose-invert"
                        streaming={message.isStreaming === true}
                      >
                        {agyTextCalls ? agyTextCalls.body : parsedChoices ? parsedChoices.body : content}
                      </Markdown>
                      {agyTextCalls && <AgyTextToolCalls calls={agyTextCalls.calls} />}
                      {parsedChoices && !message.isStreaming && (
                        <QuickReplies choices={parsedChoices.choices} onSelect={quickReplyEligible ? onQuickReply : undefined} />
                      )}
                    </ChatActionsContext.Provider>
                  ) : (
                    <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {content}
                    </div>
                  );
                })()}
              </div>
            )}

          </div>

            <div
              data-assistant-message-actions
              className="col-span-2 mt-1 flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground sm:gap-2"
            >
              {message.type === 'user' && (
                <CoordinationLevelBadge level={message.coordinationLevel} />
              )}
              {shouldShowAssistantCopyControl && (
                <MessageCopyControl content={assistantCopyContent} messageType="assistant" />
              )}
              {showForkAction && (
                <Tooltip content={forkDisabledReason || undefined} tapToToggle multiline>
                  <button
                    type="button"
                    onClick={() => { if (!forkDisabledReason && transcriptMessageId) onForkFromMessage?.(transcriptMessageId); }}
                    disabled={isForkingMessage || Boolean(forkDisabledReason)}
                    className="inline-flex min-h-8 min-w-8 items-center justify-center gap-1 rounded px-2 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                    aria-label={isForkingMessage
                      ? t('messageFork.pending', { defaultValue: 'Forking conversation…' })
                      : t('messageFork.action', { defaultValue: 'Continue in a new conversation' })}
                    title={forkDisabledReason ? undefined : (isForkingMessage
                      ? t('messageFork.pending', { defaultValue: 'Forking conversation…' })
                      : t('messageFork.hint', { defaultValue: 'Start a new conversation from this reply' }))}
                    aria-description={forkDisabledReason || undefined}
                  >
                    <GitFork className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="sr-only sm:not-sr-only">{isForkingMessage
                      ? t('messageFork.pending', { defaultValue: 'Forking…' })
                      : t('messageFork.action', { defaultValue: 'Continue in new chat' })}</span>
                  </button>
                </Tooltip>
              )}
              <div data-message-metadata className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 sm:contents">
              {/* B-352: the model that produced this very reply. Renders only
                  when attested; otherwise explain that its data is unavailable. */}
              <MessageModelBadge model={typeof message.model === 'string' ? message.model : undefined} />
              {isPrimaryAssistantText && !(typeof message.model === 'string' && message.model.trim()) && (
                <span title={t('messageMetadata.modelUnknownHint')}>
                  {t('messageMetadata.modelUnknown')}
                </span>
              )}
              {messageTurnFooter && (
                <span className="inline-flex items-center gap-1 whitespace-nowrap" dir={i18n.language.startsWith('ar') ? 'rtl' : 'ltr'}>
                  <Clock3 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <bdi>{messageTurnFooter}</bdi>
                </span>
              )}
              {formattedTime && (
                <time
                  dateTime={isoTimestamp}
                  title={fullDateTime}
                  className="cursor-default"
                >
                  {formattedTime}
                </time>
              )}
              {displayId && message.type === 'assistant' && <MessageIdChip id={displayId} />}
              </div>
            </div>
        </div>
      )}
    </div>
  );
});

export default MessageComponent;
