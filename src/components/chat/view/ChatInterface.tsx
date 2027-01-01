import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { confirmDialog } from '../../../shared/dialogs/dialogService';
import { accountTraitsOf } from '../../../../shared/harness-capabilities.contract';
import { LOCAL_ENGINE, isLocalModelId } from '../../../../shared/localEngine';
import { useConversationCost } from '../hooks/useConversationCost';
import { ConversationCostContext } from '../context/ConversationCostContext';
import { TurnCostContext } from '../context/TurnCostContext';
import { ComposerAttachContext, attachOutcomeFor } from '../context/ComposerAttachContext';
import type { ComposerAttach } from '../context/ComposerAttachContext';
import PermissionContext from '../../../contexts/PermissionContext';
import { usePublishQuickSettingsSessionProvider } from '../../quick-settings-panel';
import { useSessionExcerptPreview } from '../../session-excerpt/useSessionExcerptPreview';
import { useWebSocket } from '../../../contexts/WebSocketContext';
import type { ChatInterfaceProps, PendingPermissionRequest, Provider } from '../types/types';
import type { ActiveBodyProvider, LLMProvider } from '../../../types/app';
import type { SteerDeliveryStatus, SteerFileUpload } from '../../../../shared/session-steer.contract';
import { useChatProviderState } from '../hooks/useChatProviderState';
import {
  bumpSessionActivityEpoch,
  readSessionTurnEpoch,
  resolveScrollResyncRoute,
  shouldClearLoadingAfterRecovery,
  shouldShowManualRefresh,
  shouldShowResyncArrow,
} from '../hooks/sessionActivity';
import { useChatSessionState } from '../hooks/useChatSessionState';
import { useStickToBottom } from './hooks/useStickToBottom';
import { resolveRunStartedAt } from '../hooks/runStartedAt';
import { useChatRealtimeHandlers, type StreamBuffer } from '../hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '../hooks/useChatComposerState';
import { useQuickReplyInsert } from '../hooks/useQuickReplyInsert';
import { useQuoteInsert } from '../hooks/useQuoteInsert';
import { useAutoSteerPrefix } from '../hooks/useAutoSteerPrefix';
import { buildQuickReplyGate } from '../utils/quickReplyEligibility';
import { classifyPendingQuestions } from '../utils/pendingQuestionState';
import { replaceAttachedImage } from '../utils/replaceAttachedImage';
import { hasOutboxDeliveryEvidence, verifyOutboxReceipt } from '../utils/messageOutbox';
import { authenticatedFetch } from '../../../utils/api';
import { COMPACT_COMMAND, guardModelSwitch } from '../utils/contextGuard';
import { useContextFitNotice } from '../hooks/useContextFitNotice';
import { useBtwSideChannel } from '../hooks/useBtwSideChannel';
import { useSessionSteer, type PeerTurnRefusal } from '../../session-steer/useSessionSteer';
import { isDuplicateSteerInjectionMatch } from '../../session-steer/steerDuplicateDetection';
import { useSteerQueuedInsertion } from '../../session-steer/useSteerQueuedInsertion';
import SteerStarterNotice from '../../session-steer/SteerStarterNotice';
import SteerComposerNote from '../../session-steer/SteerComposerNote';
import { useOwnsRelayedTurn } from '../../peer-relay/useOwnsRelayedTurn';
import SharedWritingNotice from './subcomponents/SharedWritingNotice';
import { useSharedWritingNotice } from '../hooks/useSharedWritingNotice';
import { lastForkableMessageId, permissionAnswerRole } from '../utils/sharedWriting';
import { useAuth } from '../../auth/context/AuthContext';
import { useSessionParticipants } from '../../participants/hooks';
import { Button } from '../../../shared/view/ui';
import { useMessageFork } from '../hooks/useMessageFork';
import { useSessionActiveModel } from '../hooks/useSessionActiveModel';
import { readStoredModel, usePendingModelChange, withinModelChangeWait } from '../hooks/usePendingModelChange';
import { offersOfAccount } from '../hooks/providerModelOffers';
import { isLevelChange } from '../utils/modelLevels';
import {
  readSessionEngineProvider,
  stampSessionEngineProvider,
  type EngineProvider,
} from '../hooks/engineProviderSession';
import {
  getProviderCapabilities,
  getProviderDisplayName,
  PROVIDER_UI_CAPABILITIES,
} from '../constants/providerCapabilities';
import { gateComputedProgress, gateTurnSubagents, useRunProgress } from '../hooks/useRunProgress';
import { useSessionAgents } from '../hooks/useSessionAgents';
import { SessionParticipantsBar } from '../../participants';
import { useSessionSkills } from '../../participants/useSessionSkills';
import { attachObservedSkills } from '../../participants/skillObservationHelpers';
import { useWorkflowStripAgents, useWorkflowStripStatus } from '../hooks/useWorkflowStripAgents';
import {
  useSessionStore,
  historyRetryDelay,
  canAutomaticallyReadHistory,
  isProviderRemovedHistory,
} from '../../../stores/useSessionStore';
import { useHistoryAutoRetry } from '../hooks/useHistoryAutoRetry';
import { useSessionProcessState } from '../../../stores/sessionProcessStateStore';
// انعكاس النموذج الفعّال ليقرأه الشريط العلوي: هو الدليل المستقلّ عن الجهاز على
// محور المحرّك (ختم المحرّك محليّ لكل متصفّح ولا يُحفَظ خادمياً).
import {
  setSelectedActiveModel as mirrorSelectedActiveModel,
  setSelectedEngineProvider as mirrorSelectedEngineProvider,
} from '../../../stores/selectedProviderStore';
import { useProviderAuthStatus } from '../../provider-auth/hooks/useProviderAuthStatus';
import { resolveIdleThresholdMs } from '../utils/idleThreshold';
import { collectUserPrompts } from '../utils/promptHistory';
import { resolveFallbackProvider, shouldResetProvider } from '../../provider-auth/providerAuthFilter';
import { useServerErrorBanner } from '../hooks/useServerErrorBanner';
// T-1822: إخطار مخزن الاستخدام المشترك عند انتهاء كل دور.
import { publishChatCredential } from '../../credential-switch/chatCredentialUsage';
import { useOpenChoiceOnRefusal } from '../../credential-switch/useOpenChoiceOnRefusal';
import { ingestCredentialFrame } from '../../credential-switch/credentialTurns';
import { useCredentialChoice } from '../../credential-switch/useCredentialChoice';
import { notifyClaudeUsageTurnEnd } from '../../quick-settings-panel/hooks/useClaudeUsageShared';
import { useInternalSessionChatCapability } from '../../../stores/serverCapabilitiesStore';
import { harnessComposerMode } from '../utils/harnessComposerMode';
import {
  resolveHarness,
  useHarnessAvailabilitySnapshot,
} from '../../../stores/harnessAvailabilityStore';

import { buildTurnsMap } from './subcomponents/conversationCostFormat';
import ChatMessagesPane from './subcomponents/ChatMessagesPane';
import ChatComposer from './subcomponents/ChatComposer';
import HarnessDisabledNotice from './subcomponents/HarnessDisabledNotice';
import { resolveEffectiveEngine } from './subcomponents/engineGuard';
import WsConnectionBadge from './subcomponents/WsConnectionBadge';
import { withSteerPrefix } from '../utils/steerCommand';
import CommandResultModal from './subcomponents/CommandResultModal';
import BtwOverlay from './subcomponents/BtwOverlay';
import SessionHeaderControls from './subcomponents/SessionHeaderControls';
import { useTeamRoomHistory } from '../../internal-session-chat/useTeamRoomHistory';
import { useMentionDeepLink } from '../../mention-notifications/useMentionDeepLink';
import { useNotifications } from '../../mention-notifications/NotificationsProvider';
import MentionDeepLinkStatus from '../../mention-notifications/MentionDeepLinkStatus';
import type { CredentialNotLinkedInfo } from '../../credential-link/credentialNotLinked';


type PendingViewSession = {
  sessionId: string | null;
  startedAt: number;
  clientMsgId?: string | null;
  /** B-1386: the project this send started under (see useChatComposerState). */
  projectId?: string | null;
};

function ChatInterface({
  sessionHeaderTarget,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  latestMessage,
  onFileOpen,
  onInputFocusChange,
  onSessionActive,
  onSessionInactive,
  onSessionProcessing,
  onSessionNotProcessing,
  processingSessions,
  onNavigateToSession,
  onShowSettings,
  autoExpandTools,
  showRawParameters,
  showThinking,
  showToolCalls,
  hideErrors,
  autoScrollToBottom,
  externalMessageUpdate,
  newSessionTrigger,
  newChatNotice,
  onNewSession,
  onSelectedSessionClosedChange,
}: ChatInterfaceProps) {
  const { t } = useTranslation('chat');
  const {
    isConnected, wsStatus, controlFrames, controlEvents, controlReceipts, streamFrames, reconnectEpoch, reconnect, bufferedAmount, connectionEpoch,
  } = useWebSocket();
  // ADR-249: the pasted sessions the composer preview kept; read by the send path.
  const excerptIncludeRef = useRef<readonly string[]>([]);
  const getExcerptInclude = useCallback(() => excerptIncludeRef.current, []);
  const internalSessionChatCapability = useInternalSessionChatCapability();

  // Manual refresh state — prevents double-clicks and shows a spinner.
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Ephemeral error message surfaced from server error events with error codes.
  // ‏T-1294: العدّ يبدأ حين تصير الصفحة أمام المستخدم لا لحظة وصول الخطأ —
  // والمنطق (والتنظيف عند التفكيك) في `useServerErrorBanner`.
  const { serverError, showServerError: handleServerError } = useServerErrorBanner();

  // Guard: blocks concurrent reconnect-fetches that can trigger on rapid WS flaps.
  // One fetch per reconnect event; additional events within the same inflight
  // window are no-ops (the fetch already covers them idempotently).
  const reconnectInFlightRef = useRef(false);
  // The realtime hook below owns both the session list callbacks and pending Workflows.
  const applySessionIdleRef = useRef<(sessionId: string) => void>(() => {});
  const reconnectControllerRef = useRef<AbortController | null>(null);
  const reconnectSessionRef = useRef(selectedSession?.id);
  reconnectSessionRef.current = selectedSession?.id;
  useEffect(() => () => {
    reconnectControllerRef.current?.abort();
    reconnectInFlightRef.current = false;
  }, [selectedSession?.id]);

  const sessionStore = useSessionStore();

  // Only canonical user identity proves delivery; text and assistant replies do not.
  // The check reads the transcript tail and merges it by id: a whole-history
  // replace here once wiped the loaded conversation mid-compaction. A row past
  // the 50-row tail still has the independent receipt check below.
  const verifyMessageDelivered = useCallback(async (sessionId: string, clientMsgId: string, provider?: string, signal?: AbortSignal) => {
    const matches = () => hasOutboxDeliveryEvidence(
      sessionStore.getSessionSlot(sessionId)?.serverMessages ?? [], sessionId, clientMsgId,
    );
    if (matches()) return true;
    if (canAutomaticallyReadHistory(sessionStore.getSessionSlot(sessionId)?.historyError)) {
      await sessionStore.mergeTailFromServer(sessionId, { limit: 50, signal });
    }
    if (signal?.aborted) return 'unknown';
    if (matches()) return true;
    return verifyOutboxReceipt(sessionId, clientMsgId, provider, authenticatedFetch, signal);
  }, [sessionStore]);

  const streamTimerRef = useRef<number | null>(null);
  /**
   * مخزن البثّ **لكل جلسة على حدة**، لا سلسلة واحدة للتطبيق كله.
   *
   * كان مرجعاً نصّياً وحيداً: كل `stream_delta` يُضاف إليه أياً كانت جلسته، ثم
   * يُكتب المخزن **كاملاً** في صفّ البثّ للجلسة صاحبة آخر دفعة. فمتى عملت
   * محادثتان معاً — وهو الشائع هنا — ظهر نصّ إحداهما داخل الأخرى، ومسحُ
   * `stream_end` لإحداهما يبتر بثّ الأخرى. ولا يُصلح العرض إلا تحديث الصفحة
   * لأن السجلّ على الخادم سليم أصلاً.
   */
  const accumulatedStreamRef = useRef(new Map<string, StreamBuffer>());
  const pendingViewSessionRef = useRef<PendingViewSession | null>(null);

  const resetStreamingState = useCallback(() => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    accumulatedStreamRef.current.clear();
  }, []);

  const {
    providerAuthStatus,
    refreshProviderAuthStatuses,
  } = useProviderAuthStatus({ initialLoading: true });

  // TTL guard: avoid re-fetching auth status if last successful fetch was < 30 s ago.
  const lastAuthFetchRef = useRef<number>(0);
  const authFetchInFlightRef = useRef(false);

  /**
   * Refresh provider auth statuses.
   * @param force When true, skips the 30-second TTL so an explicit user action
   *   (e.g. the model-picker refresh button) always fetches a fresh status.
   *   Background/automatic callers omit this to avoid hammering the endpoint.
   */
  const refreshAuthStatus = useCallback(async (force?: boolean) => {
    if (authFetchInFlightRef.current) return;
    const now = Date.now();
    if (!force && now - lastAuthFetchRef.current < 30_000) return;
    authFetchInFlightRef.current = true;
    try {
      await refreshProviderAuthStatuses();
      lastAuthFetchRef.current = Date.now();
    } finally {
      authFetchInFlightRef.current = false;
    }
  }, [refreshProviderAuthStatuses]);

  // Fetch auth status once on mount.
  useEffect(() => {
    void refreshAuthStatus();
    // intentionally runs only once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const {
    provider,
    setProvider,
    engineProvider,
    setEngineProvider,
    selectClaudeEngineProvider,
    claudeModel,
    setClaudeModel,
    codexModel,
    setCodexModel,
    antigravityModel,
    setAntigravityModel,
    opencodeModel,
    setOpenCodeModel,
    kimiModel,
    setKimiModel,
    deepseekModel,
    setDeepSeekModel,
    glmModel,
    setGlmModel,
    dshModel,
    setDshModel,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    cyclePermissionMode,
    providerModelCatalog,
    offeredModelCatalog,
    providerModelCacheCatalog,
    providerModelStatus,
    providerModelsLoading,
    providerModelsRefreshing,
    refreshProviderModels,
    hardRefreshProviderModels,
    retryProviderModels,
    selectProviderModel,
    restampSessionEngine,
    clearSessionModel,
    keepProviderForNextChat,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
    newSessionTrigger,
  });

  // Sanitize selected provider after auth status resolves: if the current
  // provider is definitively not installed (installed===false, no error, not
  // loading), reset to the first qualified (installed===true) provider.
  // fail-open: only act on a confirmed installed===false, never during loading.
  useEffect(() => {
    // A retired/historical provider (gemini, or a removed harness) is never
    // an ActiveBodyProvider key of providerAuthStatus (T-1953): such a stale
    // `provider` value has no status row and must not be treated as installed.
    const currentStatus = providerAuthStatus[provider as ActiveBodyProvider];
    if (!currentStatus || !shouldResetProvider(currentStatus)) return;

    // Find the first qualified provider (installed), server default first.
    // Derived from PROVIDER_UI_CAPABILITIES (Record<ActiveBodyProvider, …>, so
    // TS enforces every provider is a key) instead of a hand-maintained literal —
    // the previous hard-coded list omitted deepseek/glm (and sakana),
    // so a user on one of those could be silently bounced to an unauthenticated
    // 'claude' the moment its auth status resolved to installed===false.
    // resolveFallbackProvider drops the globally disabled ids from that order
    // (deepseek/glm): they are absent from the picker and refused at the
    // dispatch seam, so landing on one is a dead end, not a fallback.
    const fallback = resolveFallbackProvider(
      Object.keys(PROVIDER_UI_CAPABILITIES) as ActiveBodyProvider[],
      providerAuthStatus,
    );

    setProvider(fallback);
  }, [providerAuthStatus, provider, setProvider]);

  // Provider used for in-conversation display (message logos, status badge).
  // Prefer the open session's own provider so an old Claude session keeps its
  // Claude branding even if the global (composer) selection is Antigravity.
  const displayProvider = selectedSession?.__provider ?? provider;
  // The quick-settings notch is mounted app-wide (AuthenticatedApp); it reads
  // this chat's provider from a shared store instead of a prop.
  usePublishQuickSettingsSessionProvider(displayProvider);

  // B-249: النموذج الفعّال للجلسة يُجلَب من الخادم لا يُشتقّ من الحالة العامة.
  // الحالة العامة (claudeModel/…) لا تعكس ما خزَّنه resolveResumeModel للجلسة —
  // جلسة بُدِّلت إلى X تعرض Y بعد remount بينما الاستئناف يستعمل X فعلاً.
  //
  // `fallbackGlobalModel`: قيمة المنتقي العام حين لا sessionId أو فشل الجلب.
  // تُستعمل لإظهار «النموذج الذي سيُطبَّق على الدور الأول» في جلسة جديدة.
  const fallbackGlobalModel = useMemo(() => {
    const dp = displayProvider;
    if (dp === 'codex') return codexModel;
    if (dp === 'antigravity') return antigravityModel;
    if (dp === 'opencode') return opencodeModel;
    if (dp === 'deepseek') return deepseekModel;
    if (dp === 'glm') return glmModel;
    if (dp === 'dsh') return dshModel;
    // A removed harness (ADR-229) can still be `displayProvider`
    // for a historical session (__provider), but never take a new turn — this
    // value only seeds "the model that would apply to a first turn", which is
    // moot for them. Falls through to the Claude default like any unknown id.
    return claudeModel;
  }, [displayProvider, claudeModel, codexModel,
      antigravityModel, opencodeModel, deepseekModel, glmModel, dshModel]);

  const {
    historyError,
    retryHistory,
    chatMessages,
    responseTurnDurationTotalMs,
    addMessage,
    withdrawOptimisticUserMessage,
    isLoading,
    setIsLoading,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    canAbortSession,
    setCanAbortSession,
    tokenBudget,
    onCodexCompacted,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    loadMoreMessages,
    loadAllMessages,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    requestDeferredHistory,
    requestStreamGapRecovery,
    claudeStatus,
    setClaudeStatus,
    probeSessionActivity,
    activitySourceAvailable,
    createDiff,
    scrollContainerRef,
    searchScrollActiveRef,
    searchScrollTimeoutRef,
    historyReveal,
    scrollToBottomAndReset,
    handleUserScrollIntent,
    handleScroll,
  } = useChatSessionState({
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    autoScrollToBottom,
    externalMessageUpdate,
    newSessionTrigger,
    processingSessions,
    resetStreamingState,
    pendingViewSessionRef,
    sessionStore,
  });
  // T-2166: a stored team room is history only (read-only in the timeline);
  // colleagues are written to with an @name person note (ADR-243).
  const teamRoom = useTeamRoomHistory({
    sessionId: selectedSession?.id ?? currentSessionId ?? null,
    enabled: internalSessionChatCapability.enabled,
  });
  // ADR-238 §6: /session/<id>?im=<messageId> from a mention notification.
  const mentionNotifications = useNotifications();
  const mentionDeepLink = useMentionDeepLink({
    sessionId: selectedSession?.id ?? null,
    enabled: internalSessionChatCapability.notifications,
    ready: !isLoadingSessionMessages && Boolean(selectedSession) && currentSessionId === selectedSession?.id,
    room: teamRoom?.deepLink ?? null,
    history: historyReveal,
    scrollContainerRef,
    searchScrollActiveRef,
    searchScrollTimeoutRef,
    onFailed: mentionNotifications?.refresh,
  });

  // B-1665: the single owner of "stay at the latest message" and of the arrow's state.
  const messagesContentRef = useRef<HTMLDivElement>(null);
  const stick = useStickToBottom({
    scrollRef: scrollContainerRef,
    contentRef: messagesContentRef,
    sessionKey: `${selectedProject?.projectId ?? ''}:${selectedSession?.id ?? ''}`,
    ready: !isLoadingSessionMessages && chatMessages.length > 0,
    follow: Boolean(autoScrollToBottom),
    suppressRef: searchScrollActiveRef,
  });
  const {
    pin: pinToBottom,
    release: releaseBottom,
    onScroll: onStickScroll,
    onWheel: onStickWheel,
    onTouchMove: onStickTouchMove,
  } = stick;
  /** Composer submit: `false` = "show my new message" (pin), `true` = let go. */
  const setComposerScrolledUp = useCallback((scrolledUp: boolean) => {
    if (scrolledUp) releaseBottom(); else pinToBottom();
  }, [pinToBottom, releaseBottom]);
  const handlePaneScroll = useCallback(() => {
    onStickScroll();
    void handleScroll();
  }, [onStickScroll, handleScroll]);
  const handlePaneWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    onStickWheel(event);
    handleUserScrollIntent();
  }, [onStickWheel, handleUserScrollIntent]);
  const handlePaneTouchMove = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    onStickTouchMove(event);
    handleUserScrollIntent();
  }, [onStickTouchMove, handleUserScrollIntent]);
  const loadOlderAndRelease = useCallback(() => { releaseBottom(); loadMoreMessages(); }, [releaseBottom, loadMoreMessages]);
  const loadAllAndRelease = useCallback(() => { releaseBottom(); loadAllMessages(); }, [releaseBottom, loadAllMessages]);
  const loadEarlierAndRelease = useCallback(() => { releaseBottom(); loadEarlierMessages(); }, [releaseBottom, loadEarlierMessages]);

  // T-1660: automatic recovery for a sticky "unavailable" history banner —
  // schedules capped-backoff retries and reads immediately on WS reconnect,
  // `online`, and tab visibility regain. See useHistoryAutoRetry for the full
  // rationale; retryHistory owns the per-operation path and de-dupes reads.
  const { recoverHistoryNow } = useHistoryAutoRetry({
    sessionId: selectedSession?.id,
    historyError,
    retryHistory,
    readHistoryError: useCallback(
      (id: string) => sessionStore.getSessionSlot(id)?.historyError ?? null,
      [sessionStore],
    ),
  });

  // B-249: مصدر الحقيقة الفعلي للنموذج — من الخادم لا من الحالة العامة.
  // sessionId = currentSessionId (من useChatSessionState) أو selectedSession.id.
  const sessionActiveModelId = currentSessionId || selectedSession?.id || null;
  /**
   * B-ENG / B-251: ختم المحرّك للجلسة المفتوحة تحديداً — لا الاختيار العام.
   * null = مسار Anthropic الرسمي العادي.
   * غير null = جسد Claude موجَّه إلى نقطة مورّد.
   * يُعاد تقييمه تلقائياً عند تغيّر sessionActiveModelId (درس T-915/T-882).
   *
   * B-352: صار **حالةً** لا useMemo، لأن الختم لم يعد يُكتب مرّة واحدة عند
   * الإنشاء: المبدّل صار يعيد ختمه وسط المحادثة، وuseMemo على معرّف الجلسة
   * وحده لا يلتقط كتابةً في localStorage فتبقى الواجهة تعرض المحرّك القديم
   * بينما الدور التالي يذهب إلى الجديد.
   */
  const [sessionEngineStamp, setSessionEngineStamp] = useState<string | null>(null);

  /**
   * isImageCropping — صحيح أثناء فتح مودال القص أو ترميز الناتج.
   * يُعطّل زر الإرسال (شرط qa-critic 7).
   */
  const [isImageCropping, setIsImageCropping] = useState(false);
  useEffect(() => {
    setSessionEngineStamp(
      sessionActiveModelId ? readSessionEngineProvider(sessionActiveModelId) : null,
    );
  }, [sessionActiveModelId]);

  const { user: currentAuthUser } = useAuth();
  const currentUserIdNum = typeof currentAuthUser?.id === 'number' ? currentAuthUser.id : null;
  const dshOwnerId = selectedSession?.__provider === 'dsh' && selectedSession.id === sessionActiveModelId
    && selectedSession.owner?.userId === currentUserIdNum && !sessionEngineStamp
    ? currentUserIdNum : null;
  const {
    dshSession,
    displayModel: sessionCurrentModel,
    setDisplayModel: setDisplayedModel,
    changed: sessionModelChanged,
    resetOverride: resetSessionModelOverride,
  } = useSessionActiveModel(displayProvider, sessionActiveModelId, fallbackGlobalModel, dshOwnerId);

  // عكس النموذج الفعّال في المتجر الانعكاسي (نفس نمط المزوّد والمحرّك): مكوّنٌ
  // بعيد كالهيدر يحتاجه ليعرف مورّد الفوترة الحقيقي، بلا prop-drilling وبلا
  // جلبٍ ثانٍ لنفس القيمة.
  useEffect(() => {
    mirrorSelectedActiveModel(sessionCurrentModel ?? null);
  }, [sessionCurrentModel]);

  // ومعه المحرّك **المُحلّ** لا الختم الخام: `resolveEffectiveEngine` (وحدة
  // engineGuard المشتركة، ‏B-311/B-312) = الختم ∪ الاستنباط من كتالوج المحرّك.
  // هنا وحده تتوفّر مدخلاتها الأربعة (الختم، الجسد، النموذج الفعّال، الكتالوج)،
  // ولذلك يُعكَس من هنا لا من useChatProviderState: كاتبٌ واحد لهذه الفتحة فلا
  // تتقافز القيمة بين مصدرين. والهيدر يستهلكها ليعرف **جهة الفوترة** الحقيقية.
  useEffect(() => {
    mirrorSelectedEngineProvider(
      resolveEffectiveEngine(engineProvider, displayProvider, sessionCurrentModel ?? '', providerModelCatalog),
    );
  }, [engineProvider, displayProvider, sessionCurrentModel, providerModelCatalog]);

  // ADR-273: which named credential this chat runs on. A local model spends none.
  const credentialEngine = isLocalModelId(sessionCurrentModel ?? '')
    ? LOCAL_ENGINE
    : resolveEffectiveEngine(sessionActiveModelId ? sessionEngineStamp : engineProvider, displayProvider, sessionCurrentModel ?? '', providerModelCatalog);
  const startChatOnCredential = useCallback(() => {
    // The unsent draft travels with the new-chat button (T-2206).
    keepProviderForNextChat(displayProvider as LLMProvider);
    onNewSession?.();
  }, [keepProviderForNextChat, displayProvider, onNewSession]);
  const credentialChoice = useCredentialChoice({
    provider: displayProvider,
    engine: credentialEngine,
    sessionId: sessionActiveModelId || null,
    enabled: currentAuthUser !== null && (!accountTraitsOf(displayProvider)?.startedChatsOnly || Boolean(dshSession)),
    modelsReadAt: providerModelCacheCatalog,
    onStartNewChat: startChatOnCredential,
  });
  // Read straight off the socket: `latestMessage` holds one frame, which a following one can replace.
  useEffect(() => {
    if (!ws) return undefined;
    const onFrame = (event: MessageEvent) => { ingestCredentialFrame(event.data); };
    ws.addEventListener('message', onFrame);
    return () => ws.removeEventListener('message', onFrame);
  }, [ws]);
  const usageCredential = credentialChoice.pinnedForUsage;
  const usageProvider = credentialChoice.modelsProvider;
  useEffect(() => {
    publishChatCredential(usageCredential && usageProvider ? { provider: usageProvider, credentialId: usageCredential } : null);
    return () => publishChatCredential(null);
  }, [usageCredential, usageProvider]);

  const {
    notice: contextFitNotice, show: showContextFitNotice, dismiss: dismissContextFitNotice,
  } = useContextFitNotice(currentSessionId ?? selectedSession?.id ?? null);

  // T-2274: the thinking level is part of the model id of this harness.
  const levelIsInModel = getProviderCapabilities(displayProvider).effort.fromModel === true;
  const {
    isSaving: isModelChangeSaving, hasFailed: hasModelChangeFailed, run: runModelChange, waitForSave: waitForModelChange,
  } = usePendingModelChange(sessionActiveModelId);
  const viewedModelChatRef = useRef(sessionActiveModelId);
  viewedModelChatRef.current = sessionActiveModelId;

  // T-1028 / B-247 / B-249: تبديل نموذج الجلسة — تفاؤلي ثم مصالحة مع الخادم.
  // يستعمل displayProvider لا provider العام (B-247) وsetSessionCurrentModel
  // للتحديث الفوري (B-249 optimistic).
  /**
   * B-352: المحوران يتحرّكان معاً — النموذج **ومحرّكه**.
   *
   * الحارس القديم عطّل المبدّل كلياً على أي جلسة محرَّكة، مبنيّاً على أن كتابة
   * معرّف Claude في جلسة موجَّهة إلى z.ai/Moonshot تُنتج دوراً فاشلاً — وهذا
   * صحيح ما دام الختم ثابتاً. لكن الختم ليس ثابتاً: يُقرأ في
   * dispatchProviderCommand لكل دور على حدة، فالمنع كان يقفل باباً مفتوحاً
   * فعلاً (نُقض ميدانياً على transcript واحد ضمّ kimi-k3 ثم kimi-k2.6 ثم
   * claude-opus-5 بنفس معرّف الجلسة).
   *
   * فالعلاج ليس المنع بل **الاقتران**: كل صفّ في المبدّل يحمل محرّكه، والاختيار
   * يعيد ختم المحرّك ثم يثبّت النموذج. لا يبقى تركيبٌ يُرسَل فيه معرّف لا يعرفه
   * المحرّك العامل، ويبقى القرار للمستخدم.
   *
   * `engine === undefined` (مستدعٍ قديم) = لا تمسّ المحور الثاني إطلاقاً؛
   * `null` = المسار الرسمي (Anthropic)؛ معرّف مورّد = وجّه الدور التالي إليه.
   */
  const handleChangeSessionModel = useCallback(async (
    model: string,
    engine?: EngineProvider,
  ): Promise<{ scope: 'session' | 'default'; model: string }> => {
    const sid = currentSessionId || selectedSession?.id || null;
    const previousModel = sessionCurrentModel;
    // T-2274: a late answer changes the display of its own chat only: the level button derives the
    // next id from what is displayed.
    const setSessionCurrentModel = (shown: string) => {
      if (viewedModelChatRef.current === sid) setDisplayedModel(shown);
    };
    const engineAxisMoves =
      engine !== undefined && sid && engine !== readSessionEngineProvider(sid)
      // ADR-227: a model change inside a local chat stays on its server — not an
      // engine move, even on a browser that lost the chat's local stamp.
      && !(engine === LOCAL_ENGINE && isLocalModelId(previousModel));

    // T-2087 / ADR-223: warn before pinning a model too small for the
    // conversation. Advisory and fail-open; the server refuses the turn itself.
    // Cancel keeps the current model and sends nothing. An engine move is not a
    // pin on this session's record, so it is not measured (no false
    // "couldn't verify" line); the server still guards the next turn.
    if (sid && !engineAxisMoves && model !== previousModel) {
      const proceed = await guardModelSwitch({
        fetcher: authenticatedFetch, provider: displayProvider, sessionId: sid, model, t,
        confirm: confirmDialog, onUnknown: (line) => showContextFitNotice(`${sid}:${model}`, line),
        isLevelChange: levelIsInModel && isLevelChange(
          offersOfAccount(offeredModelCatalog, credentialChoice)[displayProvider as LLMProvider]?.OPTIONS ?? [], previousModel, model,
        ),
      });
      if (!proceed) return { scope: 'session', model: previousModel };
    }

    if (displayProvider === 'dsh') {
      if (!dshSession || sid !== dshSession.sessionId || readSessionEngineProvider(sid)) {
        throw new Error('DSH cloud session unavailable');
      }
      return dshSession.select(model, engine);
    }

    // تحديث تفاؤلي: المستخدم يرى أثر نقرته فوراً
    setSessionCurrentModel(model);

    // ADR-099/T-1237: عبورُ محورِ المحرّك على جلسة قائمة ليس تثبيتَ نموذج.
    //
    // الختم العميلي وحده لا ينقل شيئاً: الخادم يقرأ sessions.engine_provider
    // ويفوز به (ADR-088)، و`null` في الحمولة تعني «لا إشارة» لا «رسمي» — وهذه
    // الفجوة التعبيرية بعينها هي ما جعل اختيار Opus على جلسة GLM يبقى على z.ai
    // (B-433). فالنقل يمرّ بالعقد الخادمي، والختم العميلي يتبعه لا يسبقه.
    if (engineAxisMoves && sid) {
      try {
        const moved = await restampSessionEngine(
          sid,
          engine ?? 'anthropic',
          model,
          // بلا بادئة `chat.` — الـnamespace محدَّد في useTranslation('chat')
          // أعلاه، فإضافتها تبحث عن chat.chat.* فيسقط i18next إلى طباعة
          // المفتاح نفسه في نافذة التأكيد.
          // Sends the transcript to another provider: destructive tone, so
          // focus starts on Cancel (T-2039 qa).
          (turns) => confirmDialog({ message: t('engineSwitch.exportWarning', { turns }), tone: 'danger' }),
        );
        setSessionCurrentModel(moved.model);
        stampSessionEngineProvider(sid, engine ?? null);
        if (viewedModelChatRef.current === sid) setSessionEngineStamp(engine ?? null);
        return { scope: 'session', model: moved.model };
      } catch (e) {
        setSessionCurrentModel(previousModel);
        throw e;
      }
    }

    try {
      // T-2274: this change locks the buttons, so it may not stay unanswered for ever.
      const result = levelIsInModel
        ? await withinModelChangeWait((signal) => selectProviderModel(displayProvider as LLMProvider, model, sid, signal))
        : await selectProviderModel(displayProvider as LLMProvider, model, sid);
      // مصالحة: قيمة مؤكَّدة من الخادم
      setSessionCurrentModel(result.model);

      // المحور الثاني بعد نجاح الأول فقط: فشلُ POST يترك الختم كما كان، فلا
      // تبقى جلسة موسومة بمحرّك لم يُثبَّت له نموذج.
      if (engine !== undefined) {
        if (sid) {
          stampSessionEngineProvider(sid, engine);
          if (viewedModelChatRef.current === sid) setSessionEngineStamp(engine);
        } else if (engine) {
          // لا جلسة بعد: الاختيار افتراضٌ للمحادثة القادمة، وهو نفس عقد
          // ProviderSelectionEmptyState (الجسد claude + المحرّك + النموذج).
          selectClaudeEngineProvider(engine, result.model);
        } else {
          setEngineProvider(null);
        }
      }

      // B-251: أعِد النطاق الفعلي للمبدّل كي يعرضه في شارة التأكيد
      return { scope: result.scope, model: result.model };
    } catch (e) {
      // T-2274: a save whose answer was lost may still be stored, so the server says what is in use.
      const stored = levelIsInModel && sid ? await readStoredModel(displayProvider, sid) : null;
      // POST فشل → تراجع للقيمة السابقة
      setSessionCurrentModel(stored ?? previousModel);
      if (stored === model) return { scope: 'session', model };
      throw e; // يُعيد الإغلاق الفوري في InlineModelSwitcher
    }
  }, [selectProviderModel, restampSessionEngine, t, displayProvider, currentSessionId, selectedSession?.id,
      sessionCurrentModel, setDisplayedModel, selectClaudeEngineProvider, dshSession,
      setEngineProvider, showContextFitNotice, levelIsInModel, offeredModelCatalog, credentialChoice]);
  // T-2274: such a turn runs on the model the server stored, so a send waits for the change.
  const changeSessionModel = useCallback((model: string, engine?: EngineProvider) => (
    levelIsInModel
      ? runModelChange(() => handleChangeSessionModel(model, engine))
      : handleChangeSessionModel(model, engine)
  ), [levelIsInModel, runModelChange, handleChangeSessionModel]);

  /**
   * B-252: يمسح تثبيت النموذج الصريح للجلسة (DELETE endpoint).
   * يُعيد النموذج الذي سيسري بعد المسح (افتراضي المزوّد الحالي).
   */
  const handleClearSessionModel = useCallback(async (): Promise<{ model: string }> => {
    const sid = currentSessionId || selectedSession?.id || null;
    if (!sid) throw new Error('Missing session for model reset');
    const result = await clearSessionModel(displayProvider, sid);
    // DELETE is idempotent. Only a confirmed effective model can replace the pin.
    if (!result.model?.trim()) throw new Error('Missing effective model after reset');
    resetSessionModelOverride(result.model);
    return { model: result.model };
  }, [clearSessionModel, displayProvider, currentSessionId, selectedSession?.id, resetSessionModelOverride]);

  // Frozen-session indicator: pause the status spinner while the underlying
  // provider process is kill -STOP'd (state 'T'), instead of spinning forever.
  const sessionProcessState = useSessionProcessState(currentSessionId ?? selectedSession?.id ?? null);
  const isSessionFrozen = sessionProcessState === 'frozen';

  // T-849 (+ الجزء العميلي من T-881): قناة «/btw» الجانبية. تستقبل إطارات btw-*
  // من نفس فتحة latestMessage وتعرضها في overlay مستقل — بلا مساس بسجلّ المحادثة
  // (useChatRealtimeHandlers يتجاهل إطارات btw-* لأنها بلا حقل kind). تُستدعى قبل
  // useChatComposerState كي يُمرَّر startBtwQuery إليه كمُعترِض التوجيه.
  const closeBtwRef = useRef<(() => void) | null>(null);
  //
  // T-1090: نجاح الفرك ← نغلق الـoverlay وننتقل إلى المحادثة الجديدة، فيتابع
  // المستخدم الحوار الجانبي فيها بدل بقائه سؤالاً معزولاً.
  const handleBtwForked = useCallback(
    (forkedSessionId: string) => {
      closeBtwRef.current?.();
      onNavigateToSession?.(forkedSessionId);
    },
    [onNavigateToSession],
  );

  const {
    activeBtw,
    startBtwQuery,
    closeBtw,
    forkBtw,
  } = useBtwSideChannel({
    sessionId: currentSessionId ?? selectedSession?.id ?? null,
    latestMessage,
    sendMessage,
    onForked: handleBtwForked,
  });
  // closeBtw يُعرَّف بعد handleBtwForked، فنمرّره عبر ref لكسر الدورة.
  closeBtwRef.current = closeBtw;

  // T-1903 (ADR-190): حالة التوجيه أثناء الدور — نفس فتحة latestMessage
  // المشتركة (steer-turn-state/steer-queued/steer-delivered/steer-rejected كلها
  // تحمل `type` صريحاً فتمرّ عبر useChatRealtimeHandlers دون أن يلتقطها).
  const {
    turnState: steerTurnState,
    events: steerEvents,
    canSteer,
    memberSteer,
    sendSteer,
  } = useSessionSteer({
    sessionId: currentSessionId ?? selectedSession?.id ?? null,
    currentUserId: typeof currentAuthUser?.id === 'number' ? currentAuthUser.id : null,
    controlEvents,
    controlFrames,
    sendMessage,
    reconnect,
    bufferedAmount,
  });
  // T-1904 e2e (BLOCKER) — لا نشترط `isLoading` هنا: وصول steer-turn-state
  // نفسه دليلٌ قاطع على أن دوراً جارٍ لهذه الجلسة، وقد يسبق (أو يتأخّر عن)
  // إشارة isLoading المحلّية للمشاهد (سباقٌ ميدانيٌّ مثبَت — مشاهدٌ كان على
  // الصفحة قبل بدء الدور لم ير الشريط إطلاقاً رغم أن الخادم أرسل الحالة).
  const isRunActiveForViewer = Boolean(steerTurnState) || isLoading;
  // T-1904 — بادئ الدور الجاري: steer-turn-state أولاً (مصدر خادميّ موثوق
  // الآن حتى لغير القابل للتوجيه، ولانضمام متأخّر — إصلاح 44e8ccc4e)، وإلا
  // آخر رسالة type:'user' إنسانية حقيقية (لا coordinatorPrompt ولا injected)
  // في نافذة الجلب الحالية — بديلٌ فوريّ محلّي (لا ينتظر جولة شبكة) يعمل حتى
  // حين لا steer-turn-state إطلاقاً (دورٌ غير قابل للتوجيه من الأساس).
  const fallbackRunStarterUserId = useMemo(() => {
    if (!isRunActiveForViewer) return null;
    for (let i = chatMessages.length - 1; i >= 0; i -= 1) {
      const message = chatMessages[i];
      if (message.type === 'user' && !message.originKind && !message.injected && typeof message.userId === 'number') {
        return message.userId;
      }
    }
    return null;
  }, [chatMessages, isRunActiveForViewer]);
  const runStarterUserId = steerTurnState?.starterUserId ?? fallbackRunStarterUserId;
  // ADR-173 P6: who holds a shared conversation, a refused stop, a creator-only provider.
  const {
    notice: sharedWritingNotice,
    setNotice: setSharedWritingNotice,
    dismiss: dismissSharedWritingNotice,
  } = useSharedWritingNotice({
    sessionId: currentSessionId ?? selectedSession?.id ?? null,
    provider: displayProvider,
    owner: selectedSession?.owner,
    currentUserId: currentUserIdNum,
  });
  // T-2046: ArrowUp/ArrowDown recall in the composer walks this session's own prompts.
  const userPrompts = useMemo(() => collectUserPrompts(chatMessages, currentUserIdNum), [chatMessages, currentUserIdNum]);
  /**
   * T-1904 e2e (BLOCKER) — فشلٌ مغلَق: لا افتراض «أنا البادئ» في غياب دليل.
   * `true` فقط حين نعرف هوية البادئ فعلاً وتُطابق المستخدم الحالي — لا حين
   * تغيب المعرفة (كانت `steerTurnState?.starterUserId == null` تُعامَل خطأً
   * كدليل على «لا أحد غيري»، فرأى مشاهدٌ ينضمّ أثناء أول دورٍ شريط CLAUDE +
   * STOP الكامل، وأوقف Esc عندهم دور المالك).
   */
  const isKnownStarter =
    runStarterUserId != null && currentUserIdNum != null && Number(currentUserIdNum) === Number(runStarterUserId);
  // T-2276: a relayed turn runs on its sender's account, but in this member's session: the server lets him stop it.
  const ownsRelayedTurn = useOwnsRelayedTurn(currentSessionId ?? selectedSession?.id ?? null, selectedSession?.owner?.userId, currentUserIdNum);
  const mayStopTurn = isKnownStarter || ownsRelayedTurn;
  const isKnownNonStarter =
    runStarterUserId != null && currentUserIdNum != null && Number(currentUserIdNum) !== Number(runStarterUserId);
  const isViewerOfOthersRun = isRunActiveForViewer && isKnownNonStarter;
  // يُستعمَل لتحويل معرّف بادئ الدور إلى اسمٍ، لملاحظة صندوق الكتابة (T-1903)
  // ولتسمية شريط الحالة (T-1904) معاً — نفس مصدر ChatMessagesPane لاسم المؤلّف.
  const { participants: steerParticipants } = useSessionParticipants(
    currentSessionId ?? selectedSession?.id ?? null,
    canSteer || isViewerOfOthersRun || Boolean(sharedWritingNotice) || isKnownNonStarter,
  );
  /** ADR-173 P6: users.id → display name (live roster, then the session row's own list). */
  const resolveMemberName = useCallback((userId: number | null): string | null => {
    if (userId == null) return null;
    const live = steerParticipants.find((p) => String(p.userId) === String(userId));
    if (live?.username) return live.username;
    const row = selectedSession?.participants?.find((p) => p.userId === userId);
    if (row?.username) return row.username;
    return selectedSession?.owner?.userId === userId ? selectedSession.owner.username : null;
  }, [steerParticipants, selectedSession?.participants, selectedSession?.owner]);
  const steerStarterName = useMemo(() => {
    if (runStarterUserId == null) return null;
    const found = steerParticipants.find((p) => String(p.userId) === String(runStarterUserId));
    return found?.username ?? null;
  }, [steerParticipants, runStarterUserId]);
  const viewerStarterName = isViewerOfOthersRun ? steerStarterName : null;
  const latestSteerEventForStarter = steerEvents.length > 0 ? steerEvents[steerEvents.length - 1] : null;
  const [steerSendFeedback, setSteerSendFeedback] = useState<{ code: string; text: string } | null>(null);
  const handleSteerSend = useCallback(
    (text: string, images?: unknown[], files?: SteerFileUpload[], autoSteer?: true):
      Promise<boolean | 'turn_not_active' | 'unproven' | PeerTurnRefusal> => {
      setSteerSendFeedback(null);
      // F7: the composer keeps its text and attachments unless this resolves true.
      return sendSteer(text, images, files, autoSteer).then((outcome) => {
        if (outcome.ok) return true;
        if (outcome.peerTurn) return outcome.peerTurn;
        // B-2239: the composer sends it as a normal message, or asks for the notice below.
        if (outcome.code === 'turn_not_active') return outcome.code;
        // B-2278: no answer is not a refusal. The composer looks for the proof before it says anything.
        if (outcome.code === 'detached' || outcome.code === 'timeout') return 'unproven';
        setSteerSendFeedback({ code: outcome.code, text });
        return false;
      });
    },
    [sendSteer],
  );
  const handleSteerUnproven = useCallback((text: string, code: string) => setSteerSendFeedback({ code, text }), []);
  const handleSteerTurnEnded = useCallback(
    (text: string) => setSteerSendFeedback({ code: 'turn_not_active', text }),
    [],
  );

  const handleMessageForked = useCallback(
    (forkedSessionId: string) => onNavigateToSession?.(forkedSessionId),
    [onNavigateToSession],
  );
  // T-2083: a reply fork refused because no account is linked keeps a notice
  // with the way out until dismissed or the conversation changes.
  const [credentialNotice, setCredentialNotice] = useState<CredentialNotLinkedInfo | null>(null);
  const dismissCredentialNotice = useCallback(() => setCredentialNotice(null), []);
  const credentialNoticeSessionId = currentSessionId ?? selectedSession?.id ?? null;
  useEffect(() => { setCredentialNotice(null); }, [credentialNoticeSessionId]);
  const handleMessageForkError = useCallback((code: string, message?: string, credential?: CredentialNotLinkedInfo) => {
    if (credential) {
      setCredentialNotice(credential);
      return;
    }
    // Codes are intentionally rendered locally. The server's message is only
    // a fallback for a newer code the current client does not know yet.
    handleServerError(t(`messageFork.errors.${code}`, {
      defaultValue: message || t('messageFork.errors.fork_failed', {
        defaultValue: "Couldn't fork this reply — please try again.",
      }),
    }));
  }, [handleServerError, t]);
  const { forkFromMessage, isForking: isForkingMessage } = useMessageFork({
    sessionId: currentSessionId ?? selectedSession?.id ?? null,
    latestMessage,
    sendMessage,
    onForked: handleMessageForked,
    onError: handleMessageForkError,
  });
  // ADR-173 P6: "branch to my account" forks at the newest reply that has a transcript id.
  const sharedWritingForkTarget = useMemo(() => lastForkableMessageId(chatMessages), [chatMessages]);
  // ADR-173 P6: a stuck colleague turn is stopped through the existing abort
  // message. Sent directly: the busy refusal leaves `canAbortSession` false
  // (the turn is not the viewer's), which would make the composer's stop a no-op.
  const handleStopStuckTurn = useCallback(() => {
    const targetSessionId = currentSessionId ?? selectedSession?.id ?? null;
    if (!targetSessionId) return;
    sendMessage({ type: 'abort-session', sessionId: targetSessionId, provider: displayProvider });
  }, [currentSessionId, selectedSession?.id, sendMessage, displayProvider]);

  // T-1933 (B-1401): `useChatRealtimeHandlers` (يُستدعى أدناه بعد
  // `useChatComposerState`، فمعرّفه غير متاح بعدُ نحوياً هنا) يملك
  // `forgetPendingWorkflows` الحقيقية. جسرٌ بمرجع كي يستدعيها مسار الإرسال
  // (الأبكر في هذا المكوّن) بمعرّفٍ مستقرّ لا يتغيّر مع كل تصيير.
  const forgetPendingWorkflowsRef = useRef<(sessionId: string | null | undefined) => void>(() => {});
  const forgetPendingWorkflows = useCallback((sessionId: string | null | undefined) => {
    forgetPendingWorkflowsRef.current(sessionId);
  }, []);

  // Also answers a waiting send (B-2278): the reply restores the running state this page may have missed.
  const requestSessionStatus = useCallback((sessionId: string) => {
    sendMessage({
      type: 'check-session-status', sessionId, provider: resolveHarness(displayProvider) as LLMProvider,
      lastSeq: sessionStore.getLastSeq?.(sessionId) ?? 0,
    });
  }, [displayProvider, sendMessage, sessionStore]);

  const {
    enterSends,
    input,
    setInput,
    autoSteerRef,
    steerOptOutRef,
    restoreRejectedSend,
    peerSendStatus,
    cancelPeerSend,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    thinkingMode,
    setThinkingMode,
    composerMode,
    setComposerMode,
    agentModeAvailable,
    coordinationLevel,
    setCoordinationLevel,
    coordinationLevelAvailable,
    isSubmitSealed,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    isCommandExecutionDisabled,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    filteredPeople,
    selectedMentionIndex,
    selectedFileIndex,
    renderInputWithMentions,
    noteAddressees,
    selectFile,
    selectPerson,
    attachedImages,
    setAttachedImages,
    setImageErrors,
    setUploadingImages,
    uploadingImages,
    imageErrors,
    attachedFiles,
    setAttachedFiles,
    draftAttachmentsVolatile,
    uploadingFiles,
    fileErrors,
    handleImageFiles,
    getRootProps,
    getInputProps,
    isDragActive,
    openImagePicker,
    handleSubmit,
    handleInputChange,
    insertTextAtCursor,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    startFreshSession,
    commandModalPayload,
    closeCommandModal,
    executingCommand,
    sendError,
    saveRecovery,
    attachmentSendStatus,
    dismissAttachmentAlerts,
    outboxEntries,
    retryOutboxEntry,
    editOutboxEntry,
    deleteOutboxEntry,
    verifyOutboxEntry,
  } = useChatComposerState({
    selectedProject,
    controlReceipts,
    selectedSession,
    currentSessionId,
    newSessionTrigger,
    provider,
    displayProvider,
    engineProvider,
    permissionMode,
    cyclePermissionMode,
    claudeModel,
    codexModel,
    antigravityModel,
    opencodeModel,
    deepseekModel,
    glmModel,
    dshModel,
    dshSession,
    isLoading,
    canAbortSession,
    tokenBudget,
    onCodexCompacted,
    sendMessage,
    onBtwQuery: startBtwQuery,
    onSteerSend: handleSteerSend,
    reconnect,
    bufferedAmount,
    connectionEpoch,
    requestSessionStatus,
    steerContext: { controlEvents, controlFrames, memberSteer: ownsRelayedTurn ? null : memberSteer, turnId: steerTurnState?.turnId, connected: isConnected, epoch: reconnectEpoch },
    onSteerTurnEnded: handleSteerTurnEnded,
    onSteerUnproven: handleSteerUnproven,
    steerAvailable: canSteer,
    onSessionActive,
    onSessionProcessing,
    forgetPendingWorkflows,
    onInputFocusChange,
    onFileOpen,
    onShowSettings,
    pendingViewSessionRef,
    scrollToBottom: pinToBottom,
    addMessage,
    setIsLoading,
    setCanAbortSession,
    setClaudeStatus,
    setIsUserScrolledUp: setComposerScrolledUp,
    setPendingPermissionRequests,
    withdrawOptimisticUserMessage,
    verifyMessageDelivered,
    outboxHistory: sessionStore.getSessionSlot(currentSessionId || selectedSession?.id || '')?.serverMessages,
    userPrompts,
    getExcerptInclude,
    credentialGate: credentialChoice,
    waitForModelChange: levelIsInModel ? waitForModelChange : undefined,
  });

  useOpenChoiceOnRefusal(outboxEntries, credentialChoice);

  // صندوق كتابة ذكي: أثناء دورٍ قابلٍ للتوجيه يُسبَق «/steer » لأوّل نصّ يُكتب،
  // ويُزال حين ينتهي الدور قبل الإرسال (تفاصيل القواعد في الخطّاف).
  useAutoSteerPrefix({
    input, setInput, canSteer, autoSteerRef, steerOptOutRef, hasAttachments: attachedImages.length + attachedFiles.length > 0, textareaRef,
  });

  const excerptPreview = useSessionExcerptPreview({
    input,
    sessionId: sessionActiveModelId,
    projectPath: selectedProject?.fullPath || selectedProject?.path || null,
    ws,
    sendMessage,
  });
  excerptIncludeRef.current = excerptPreview.includeIds;

  // T-1904 e2e (bug 2) — يسجّل كلّ توجيهٍ أُدرِج محلياً (نصّه وجلسته ووقته)
  // ليطابقه isDuplicateSteerInjection أدناه ضد الإطار الحيّ العام، فلا يُضاف
  // صفّاً أزرق مكرَّراً بجانب SteerBubble. الإدراج نفسه (مرّةً واحدة لكل توجيه
  // طوال عمر الصفحة، لا لكل تركيب) في useSteerQueuedInsertion.
  const steerInjectionsRef = useRef<Map<string, { text: string; sessionId: string; at: number }>>(new Map());
  const steerSessionId = currentSessionId ?? selectedSession?.id ?? undefined;
  const applySteerDeliveryStatus = useCallback((clientMsgId: string, status: SteerDeliveryStatus, unanswered?: true) => {
    if (steerSessionId) sessionStore.setSteerDeliveryStatus(steerSessionId, clientMsgId, status, unanswered);
  }, [sessionStore, steerSessionId]);
  useSteerQueuedInsertion({
    events: steerEvents,
    sessionId: steerSessionId,
    addMessage,
    trackedInjections: steerInjectionsRef.current,
    applyDeliveryStatus: applySteerDeliveryStatus,
  });

  // T-1904 e2e (bug 2) — مطابقة أولى بمعرّف العميل (steerClientMsgId أو
  // clientMsgId، إذ لا يُعرف بعد اسم الحقل الذي يحمله الإطار الحيّ)، وبديلٌ
  // بمطابقة النصّ + الجلسة ضمن نافذة 30 ثانية حين لا يحمل الإطار أيّ معرّف.
  const isDuplicateSteerInjection = useCallback(
    (msg: { sessionId?: string; content?: string; clientMsgId?: string; steerClientMsgId?: string }): boolean =>
      isDuplicateSteerInjectionMatch(steerInjectionsRef.current, msg),
    [],
  );

  // T-1904 (ADR-190): زرّ التوجيه في شريط الحالة يضع «/steer » في صندوق
  // الكتابة ويُركِّز عليه — لا إرسال تلقائي.
  const handleSteerButtonClick = useCallback(() => {
    autoSteerRef.current = false;
    cancelPeerSend();
    // غير مُدمِّر وغير مكرِّر: يُسبَق «/steer » للنصّ الموجود، ونقرة ثانية على
    // إدخال يبدأ به أصلاً تكتفي بالتركيز.
    setInput((current) => withSteerPrefix(current));
    const textarea = textareaRef.current;
    textarea?.focus();
    // المؤشّر في النهاية بعد أن يُطبَّق الإدخال الجديد على الـtextarea.
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [setInput, textareaRef, autoSteerRef, cancelPeerSend]);

  // T-2027 (ADR-209): زرّ ردّ سريع يملأ صندوق الكتابة ويُركّز عليه — لا إرسال.
  const handleQuickReply = useQuickReplyInsert(setInput, textareaRef, currentSessionId ?? selectedSession?.id ?? null);
  // T-2201: «اقتباس» نصٍّ محدَّد من رسالة إلى صندوق الكتابة أو إلى محادثة جديدة — لا إرسال.
  const quoteActions = useQuoteInsert({ setInput, textareaRef, onNewSession });
  // ADR-282: whoever was not added to the project reads it only.
  const readOnlyProject = selectedProject?.canWrite === false;
  const quickReplyGate = useMemo(() => buildQuickReplyGate({
    isRunActiveForViewer,
    isLoading,
    pendingPermissionCount: pendingPermissionRequests.length,
    isConnected: isConnected && !readOnlyProject,
    executingCommand,
    isImageCropping,
  }), [isRunActiveForViewer, isLoading, pendingPermissionRequests.length, isConnected, readOnlyProject, executingCommand, isImageCropping]);

  // T-1903 (ADR-190): «إرسال كرسالة عادية» — زرّ إجراء واحد على رفض 409
  // turn_not_active. يعيد نصّ التوجيه المرفوض إلى صندوق الإدخال العادي بدل
  // ابتلاعه؛ يظهر حين يتعذّر الإرسال التلقائي (B-2239، useSteerResend).
  const handleSteerSendAsNormalMessage = useCallback(
    (text: string) => {
      setSteerSendFeedback(null);
      setInput(text);
    },
    [setInput],
  );

  /**
   * handleReplaceImage — يستبدل الصورة الأصلية بالمقصوصة.
   *
   * يبحث بهوّية الكائن (File object identity) لا باسم الملف — شرط qa-critic 7:
   * إن غابت الصورة الأصلية من القائمة (مثلاً أزالها المستخدم أثناء القص)
   * يُغلق المودال بصمت.
   *
   * يُنظّف imageErrors وuploadingImages للاسم القديم — شرط qa-critic 9.
   */
  const handleReplaceImage = useCallback(
    (original: File, next: File) => {
      // شرط جودة: حجم الناتج المقصوص لا يتجاوز 5MB (نفس حد التحقق في useChatComposerState)
      if (next.size > 5 * 1024 * 1024) {
        setImageErrors((prev) => {
          const updated = new Map(prev);
          updated.set(original.name, 'File too large (max 5MB)');
          return updated;
        });
        // المودال مغلق فعلاً من ImageAttachment قبل استدعاء هذه الدالة
        return;
      }

      setAttachedImages((prev) => replaceAttachedImage(prev, original, next));
      // تنظيف حالات الرفع والأخطاء للاسم القديم
      setImageErrors((prev) => {
        if (!prev.has(original.name)) return prev;
        const next2 = new Map(prev);
        next2.delete(original.name);
        return next2;
      });
      setUploadingImages((prev) => {
        if (!prev.has(original.name)) return prev;
        const next2 = new Map(prev);
        next2.delete(original.name);
        return next2;
      });
    },
    [setAttachedImages, setImageErrors, setUploadingImages],
  );

  // On WebSocket reconnect, recover any messages that were produced while the
  // socket was dead (stream-orphaned payloads): re-register as a live mirror
  // so future events are delivered, then merge the transcript tail via REST so
  // already-completed content is not stuck in the frozen spinner.
  //
  // Two-step strategy:
  //   1. check-session-status — re-registers this socket as a session mirror
  //      (future WS payloads arrive) and triggers RingBuffer differential replay
  //      (fills the gap between socket death and now).
  //   2. mergeTailFromServer — idempotent REST merge of the last 20 messages:
  //      preserves live content until the same run's persisted reply covers it,
  //      then merges messages by id (lightweight and safe to retry).
  //      Independent of writer-swap success: works whether the run is active or
  //      already complete (no-writer). One transient retry respects Retry-After;
  //      permanent failures remain visible for manual recovery.
  // Ordering: WS re-register first so we don't miss the tail of an active run
  // during the REST round-trip; REST merge second to catch already-complete runs.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    // Idempotency guard: concurrent calls from rapid WS flaps share one fetch.
    if (reconnectInFlightRef.current) return;
    reconnectInFlightRef.current = true;
    const controller = new AbortController();
    reconnectControllerRef.current = controller;
    // A local send can precede provider registration while history is merging.
    // A session-status snapshot alone must still allow a fresh activity check.
    const turnEpoch = readSessionTurnEpoch(selectedSession.id);
    const sameTurn = () => readSessionTurnEpoch(selectedSession.id) === turnEpoch;
    const isCurrent = () => !controller.signal.aborted && reconnectSessionRef.current === selectedSession.id;
    try {
      const resolvedProvider = resolveHarness(selectedSession.__provider) as LLMProvider;

      // Step 1: re-register as mirror + trigger server-side RingBuffer replay
      // (seq > lastSeq). No-op when SESSION_REGISTRY_claude is off — REST merge
      // covers that case anyway.
      sendMessage({
        type: 'check-session-status',
        sessionId: selectedSession.id,
        provider: resolvedProvider,
        lastSeq: sessionStore.getLastSeq?.(selectedSession.id) ?? 0,
      });

      // Step 2: merge the tail idempotently.
      // Keep live content through failed/lagging reads, and fetch only the last
      // 20 messages. A matching persisted run can retire the captured live row;
      // newer deltas arriving during this request are preserved.
      const opts = {
        signal: controller.signal,
        provider: resolvedProvider,
        // Use DB projectId; legacy folder-derived projectName is no longer accepted here.
        projectId: selectedProject.projectId,
        projectPath: selectedProject.fullPath || selectedProject.path || '',
      };
      const previousFailure = sessionStore.getSessionSlot(selectedSession.id)?.historyError;
      const mayRead = canAutomaticallyReadHistory(previousFailure);
      const ok = mayRead ? await sessionStore.mergeTailFromServer(selectedSession.id, opts) : true;

      if (!isCurrent()) return;
      const failure = sessionStore.getSessionSlot(selectedSession.id)?.historyError;
      const retryDelay = !ok && failure ? historyRetryDelay(failure) : null;
      if (retryDelay !== null) {
        await new Promise<void>((resolve) => {
          const finish = () => { window.clearTimeout(timer); controller.signal.removeEventListener('abort', finish); resolve(); };
          const timer = window.setTimeout(finish, retryDelay);
          controller.signal.addEventListener('abort', finish, { once: true });
        });
        if (!isCurrent()) return;
        await sessionStore.mergeTailFromServer(selectedSession.id, opts);
      }
      if (!isCurrent() || !sameTurn()) return;

      // B-208 (بند 6 + حرج 3): كان المسح غير مشروط ويعتمد على مصادفة أن ترفعه
      // مزامنةُ `processingSessions` مجدداً (وهي أحادية الاتجاه: ترفع ولا
      // تُنزل). صار داخل نظام الـepoch وبقرار **قاطع** فقط: نرفع epoch الجلسة
      // (فتُهمَل أي لقطة أُطلقت قبل المسار)، نطلق لقطة، ولا نُنزِل المؤشّر إلا
      // على `'idle'` صريحة. على `'unknown'` (النقطة غير منشورة بعد / شبكة)
      // نترك المؤشّر كما هو — إنزاله كان يُخفي البطاقة وزر STOP لبقية التشغيل.
      bumpSessionActivityEpoch(selectedSession.id);
      const outcome = await probeSessionActivity(selectedSession.id);
      if (isCurrent() && sameTurn() && shouldClearLoadingAfterRecovery(outcome)) {
        applySessionIdleRef.current(selectedSession.id);
      }
    } finally {
      if (reconnectControllerRef.current === controller) {
        reconnectInFlightRef.current = false;
        reconnectControllerRef.current = null;
      }
      // T-1660: a reconnect means the network is back — retry a still-sticky
      // banner even if its backoff cap was already spent during the outage.
      // (mergeTailFromServer above only clears a 'reconnect'-operation error;
      // an 'initial'/'older'/'deferred' failure needs its own operation retried.)
      recoverHistoryNow();
    }
  }, [
    selectedProject,
    selectedSession,
    sessionStore,
    sendMessage,
    probeSessionActivity,
    recoverHistoryNow,
  ]);

  // Manual refresh: re-fetches messages from the server and, if the WebSocket
  // is not connected, the auto-reconnect mechanism will handle it on its own —
  // we only need to trigger the message fetch here.
  const handleManualRefresh = useCallback(async () => {
    if (isRefreshing || !selectedProject || !selectedSession) return;
    setIsRefreshing(true);
    try {
      await handleWebSocketReconnect();
    } finally {
      setIsRefreshing(false);
    }
  }, [isRefreshing, selectedProject, selectedSession, handleWebSocketReconnect]);

  // T-2087 / ADR-223: the two ways out of a context guard refusal. The refused
  // message stays in its outbox card; neither action sends anything by itself.
  const handleContextGuardSwitchBack = useCallback((model: string) => {
    void changeSessionModel(model).catch(() => {
      handleServerError(t('serverError.unknown'));
    });
  }, [changeSessionModel, handleServerError, t]);
  const handleContextGuardCompact = useCallback(() => {
    // Never overwrite what the user is typing; an empty box gets the command.
    setInput((current) => (current.trim() ? current : COMPACT_COMMAND));
    textareaRef.current?.focus();
  }, [setInput, textareaRef]);

  const {
    requestStreamGapRecovery: resumeStreamRecovery,
    forgetPendingWorkflows: forgetPendingWorkflowsImpl,
    applySessionIdle,
  } = useChatRealtimeHandlers({
    latestMessage,
    reconnectEpoch,
    controlFrames,
    controlEvents,
    streamFrames,
    provider,
    selectedSession,
    currentSessionId,
    setCurrentSessionId,
    setIsLoading,
    setCanAbortSession,
    setClaudeStatus,
    setTokenBudget,
    setPendingPermissionRequests,
    pendingViewSessionRef,
    streamTimerRef,
    accumulatedStreamRef,
    onSessionInactive,
    onSessionActive,
    onSessionProcessing,
    onSessionNotProcessing,
    onNavigateToSession,
    onWebSocketReconnect: handleWebSocketReconnect,
    onServerError: handleServerError,
    onRejectedSendRestore: restoreRejectedSend,
    currentUserId: currentUserIdNum,
    onSharedWritingNotice: setSharedWritingNotice,
    onRequestExpandedHistory: requestStreamGapRecovery,
    sessionStore,
    isDuplicateSteerInjection,
  });

  useEffect(() => {
    forgetPendingWorkflowsRef.current = forgetPendingWorkflowsImpl;
    applySessionIdleRef.current = applySessionIdle;
  }, [applySessionIdle, forgetPendingWorkflowsImpl]);

  // T-1904 e2e (BLOCKER) — Esc يوقف الدور فقط حين يُعرَف صراحةً أن المستخدم
  // الحالي هو البادئ (أو صاحب جلسة يعمل فيها دورٌ مُرحَّل، `mayStopTurn`، فشلٌ مغلَق — انظر تعليقه أعلاه). لا
  // فرضية افتراضية عند غياب الدليل بعد الآن.
  const canEscapeAbortTurn = mayStopTurn;

  useEffect(() => {
    if (!isLoading || !canAbortSession || !canEscapeAbortTurn) {
      return;
    }

    const handleGlobalEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) {
        return;
      }

      event.preventDefault();
      handleAbortSession();
    };

    document.addEventListener('keydown', handleGlobalEscape, { capture: true });
    return () => {
      document.removeEventListener('keydown', handleGlobalEscape, { capture: true });
    };
  }, [canAbortSession, canEscapeAbortTurn, handleAbortSession, isLoading]);

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  // At most one answerable AskUserQuestion per session: stale prompts (settled
  // in the transcript or replaced by a newer ask) render read-only.
  const pendingQuestionStates = useMemo(
    () => classifyPendingQuestions(pendingPermissionRequests, chatMessages),
    [pendingPermissionRequests, chatMessages],
  );

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
    // ADR-173 M-c: tool cards answering a prompt (PlanDisplay) follow the banner's role rule.
    answerRole: (request: PendingPermissionRequest) =>
      permissionAnswerRole(request, currentUserIdNum, runStarterUserId ?? null),
  }), [pendingPermissionRequests, handlePermissionDecision, currentUserIdNum, runStarterUserId]);

  // Real start of the current run — see resolveRunStartedAt's doc (extracted,
  // T-1862 round 2 qa M-3, for standalone unit tests).
  const runStartedAt = useMemo(() => resolveRunStartedAt(chatMessages), [chatMessages]);

  // Task/agent progress snapshot for the ClaudeStatus indicators. Scans the
  // FULL transcript (not the windowed visibleMessages) once per change; reads no
  // clock, so it never recomputes on the per-second tick. Empty while idle,
  // except that a plan reported once per turn (capability `turn`) stays as a
  // settled snapshot until the next human prompt (ADR-199).
  // ADR-199: the computed task bar shows only for providers whose adapter
  // emits a plan; the agent-declared percent shows for every provider.
  const progressCapability = getProviderCapabilities(displayProvider).progress;
  const progressPlanTiming = progressCapability.plan;
  const progressOptions = useMemo(() => ({
    keepPlanAfterStop: progressCapability.plan === 'turn',
    statusSubagents: progressCapability.subagents === 'turn',
  }), [progressCapability.plan, progressCapability.subagents]);
  const scannedRunProgress = useRunProgress(chatMessages, isLoading, progressOptions);
  const progressSubagentTiming = progressCapability.subagents;
  // Subagents that arrive only once settled show only when finished (ADR-199 Decision 18).
  const baseRunProgress = useMemo(
    () => gateTurnSubagents(gateComputedProgress(scannedRunProgress, progressPlanTiming), progressSubagentTiming),
    [scannedRunProgress, progressPlanTiming, progressSubagentTiming],
  );
  const workflowStripAgents = useWorkflowStripAgents(currentSessionId || selectedSession?.id || null);
  const sessionSkills = useSessionSkills(selectedSession?.id ?? currentSessionId, displayProvider, isLoading || workflowStripAgents.some(agent => agent.status === 'running'), !isLoadingSessionMessages);
  const runProgress = useMemo(() => ({ ...baseRunProgress, agents: attachObservedSkills(baseRunProgress.agents, sessionSkills.projection, sessionSkills.stale) }), [baseRunProgress, sessionSkills.projection, sessionSkills.stale]);
  // Full-session total is returned independently of the current history page.
  // Never reconstruct it from visible messages or the cost snapshot.
  const completedWorkDurationMs = responseTurnDurationTotalMs;

  // Agents of this session's background workflows. Server-sourced (the polled
  // `/workflows/active` store), because a `Workflow` run leaves no container row
  // in the transcript for `useRunProgress` to find — the reason the strip stayed
  // empty for workflow-heavy sessions. Independent of `isLoading`: these keep
  // running long after the reply that launched them ended.
  const observedWorkflowAgents = useMemo(() => attachObservedSkills(workflowStripAgents, sessionSkills.projection, sessionSkills.stale), [workflowStripAgents, sessionSkills.projection, sessionSkills.stale]);
  // The verdict for those same rows. Same session key and same store, so the two
  // cannot describe different workflows.
  const workflowStripStatus = useWorkflowStripStatus(currentSessionId || selectedSession?.id || null);
  // ADR-218: the server registry of this session's agents, so agents of earlier
  // turns (background, resumed by SendMessage, or alive after a reload) show too.
  const sessionAgents = useSessionAgents(currentSessionId || selectedSession?.id || null);

  // كلفة المحادثة للشارة العلوية + خريطة الأدوار للتذييلات (T-1676 / B-1021).
  // نستدعي الخطّاف هنا بدل جلب ثانٍ في ConversationCostChip لأن المصدر
  // واحد: النتيجة تُمرَّر عبر ConversationCostContext (للشارة)
  // و TurnCostContext (للتذييلات).
  const { cost: turnCostData, status: costStatus, refresh: costRefresh } = useConversationCost(
    selectedSession?.id ?? currentSessionId ?? null,
    { isLoading, historyReady: !isLoadingSessionMessages },
  );
  const turnsMap = useMemo(() => buildTurnsMap(turnCostData), [turnCostData]);
  const conversationCostContextValue = useMemo(
    () => ({ cost: turnCostData, status: costStatus, refresh: costRefresh }),
    [turnCostData, costStatus, costRefresh],
  );
  // التحديث اليدوي يسترجع ذيل السجل أولاً، ثم يجدّد اللقطة التي تغذّي
  // الشريط العلوي وتذييلات الردود من المصدر نفسه.
  const handleManualRefreshWithCost = useCallback(async () => {
    await handleManualRefresh();
    costRefresh();
  }, [handleManualRefresh, costRefresh]);

  // حجم السياق الحالي لتنبيه خمول الجلسة (T-1764).
  // المصدر: tokenBudget.used (نفس TokenUsageSummary:379-381) لا cumulative tokens.
  // يُحسب فقط حين يدعم المزوّد عدّاد التوكنز؛ وإلّا null → جملة بلا رقم.
  const idleContextTokens = useMemo(() => {
    if (!getProviderCapabilities(displayProvider).tokenCounter.supported) return null;
    const usage = tokenBudget;
    const breakdown =
      usage?.breakdown && typeof usage.breakdown === 'object'
        ? (usage.breakdown as Record<string, unknown>)
        : null;
    const readNum = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
    const input = readNum(usage?.inputTokens ?? breakdown?.input);
    const output = readNum(usage?.outputTokens ?? breakdown?.output);
    const used = readNum(usage?.used) || (input + output);
    return used > 0 ? used : null;
  }, [displayProvider, tokenBudget]);

  // عتبة تنبيه الخمول حسب الهارنس (T-1765): مدة الكاش كما يعلنها المزوّد أو null
  // فلا تنبيه. لـClaude يقرؤها الخادم من usage.cache_creation ويضعها في tokenBudget.
  const claudeCacheTtlMinutes = typeof tokenBudget?.cacheTtlMinutes === 'number'
    ? tokenBudget.cacheTtlMinutes
    : null;
  const idleThresholdMs = useMemo(() => resolveIdleThresholdMs({
    provider: displayProvider,
    model: sessionCurrentModel,
    engine: resolveEffectiveEngine(engineProvider, displayProvider, sessionCurrentModel ?? '', providerModelCatalog),
    claudeCacheTtlMinutes,
  }), [displayProvider, sessionCurrentModel, engineProvider, providerModelCatalog, claudeCacheTtlMinutes]);

  // مخرج الطوارئ: القرار في دالّة صرفة مختبَرة (انظر التعليق عند موضع الزرّ).
  const showManualRefresh = shouldShowManualRefresh({
    hasHistoryError: Boolean(historyError),
    hasSession: Boolean(currentSessionId ?? selectedSession?.id),
    isLoading,
    activitySourceAvailable,
  });

  // ADR-258 D6: an old conversation of a harness the owner switched off stays
  // readable; the composer gives way to a notice unless a turn is still live.
  const harnessAvailability = useHarnessAvailabilitySnapshot();
  const harnessComposer = harnessComposerMode({
    sessionProvider: selectedSession?.__provider,
    enabled: harnessAvailability.enabled,
    runActive: isLoading || isRunActiveForViewer || pendingPermissionRequests.length > 0,
  });

  // T-1821: زرّ موحَّد — يُظهَر حين المستخدم مرَّ للأعلى أو حين showManualRefresh أو historyError.
  // للحد الأدنى من السطور: يُحتسب showResync هنا لتمريره إلى ChatComposer.
  // ADR-229: a conversation of a removed tool can never be re-read, so the
  // arrow must not offer a refresh that only repeats the same answer.
  const historyRemoved = isProviderRemovedHistory(historyError);
  const showResync = showManualRefresh || Boolean(historyError);

  // T-1821: المعالج الموحَّد — يستخدم resolveScrollResyncRoute (دالة صرفة مُصدَّرة ومختبَرة).
  const handleScrollToBottomWithResync = useCallback(async () => {
    scrollToBottomAndReset();
    pinToBottom();
    const route = resolveScrollResyncRoute({
      historyError: Boolean(historyError),
      showManualRefresh,
      historyRemoved,
    });
    if (route === 'retryHistory') {
      // retryAt يُحترم داخل retryHistory/useHistoryAutoRetry — نستدعي دائماً
      retryHistory?.();
      return;
    }
    if (route === 'manualRefresh') {
      await handleManualRefreshWithCost();
    }
    // scrollOnly: تشغيل حيّ قبل /activity → انزل فقط (B-208).
  }, [scrollToBottomAndReset, pinToBottom, historyError, historyRemoved, retryHistory, showManualRefresh, handleManualRefreshWithCost]);

  // T-1821: مزامنة تلقائية عند العودة للتبويب/الإنترنت/التركيز (خارج historyError —
  // useHistoryAutoRetry يتولّى حالة historyError). الشرط: showManualRefresh = لا تشغيل
  // حيّ قبل /activity (بوّابة B-208). reconnectInFlightRef يضمن عدم التوازي.
  useEffect(() => {
    const trigger = () => {
      if (historyError || !selectedSession || !selectedProject) return;
      if (!showManualRefresh || isRefreshing) return;
      void handleManualRefreshWithCost();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') trigger(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', trigger);
    window.addEventListener('online', trigger);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', trigger);
      window.removeEventListener('online', trigger);
    };
  }, [historyError, selectedSession, selectedProject, showManualRefresh, isRefreshing, handleManualRefreshWithCost]);

  // T-1821: فحص مؤشّر عالق — يُطلق handleWebSocketReconnect إذا بقي isLoading صحيحاً
  // 45 ثانية. يُعاد التسليح ما دام العالق قائماً (حدّ أقصى 3 محاولات لمنع العقد اللانهائية).
  // chatMessages.length كوكيل رخيص لإطارات WS: كل رسالة جديدة تُعيد صفر العدّاد.
  // ⚠ قيد معروف: خلال بثّ رسالة واحدة طويلة لا يتغيّر الطول ولا يُعاد الضبط،
  //   فقد يُطلق مسباراً واحداً قبل انتهاء الرد. بما أنّ handleWebSocketReconnect
  //   يُعيد الاتصال فقط (لا يقطع الجلسة)، المخاطرة مقبولة مقابل بساطة التنفيذ.
  const [stuckProbeCount, setStuckProbeCount] = useState(0);
  useEffect(() => {
    if (!isLoading || !selectedSession) { setStuckProbeCount(0); return; }
    if (stuckProbeCount >= 3) return;
    const timer = window.setTimeout(() => {
      setStuckProbeCount((c) => c + 1);
      void handleWebSocketReconnect();
    }, 45_000);
    return () => window.clearTimeout(timer);
  // chatMessages.length يُعيد الضبط حين تصل رسالة جديدة (وكيل إطار WS).
   
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, selectedSession, stuckProbeCount, handleWebSocketReconnect, chatMessages.length]);

  // T-1862 round 2 (qa HIGH): إشارة السهم منفصلة عن showResync/showManualRefresh
  // — تلك تعود true لمجرّد الخمول فيظهر السهم دوماً حتى في آخر المحادثة تماماً.
  // «عالقة» هنا = مسبار واحد على الأقل أُطلق أثناء تشغيلٍ حيّ ولم يُحسم بعد
  // (stuckProbeCount من المؤقّت أعلاه)، لا الخمول العادي. انظر shouldShowResyncArrow.
  const arrowNeedsResync = shouldShowResyncArrow({
    hasHistoryError: Boolean(historyError),
    isStuck: isLoading && stuckProbeCount >= 1,
    historyRemoved,
  });

  // T-1822: إخطار مخزن الاستخدام المشترك عند انتهاء الدور (isLoading: true→false).
  // isLoading يصبح false فقط حين ينتهي الرد فعلاً — مؤشّر آمن لانتهاء الدور.
  const prevIsLoadingRef = useRef(isLoading);
  useEffect(() => {
    const prev = prevIsLoadingRef.current;
    prevIsLoadingRef.current = isLoading;
    if (prev && !isLoading) notifyClaudeUsageTurnEnd();
  }, [isLoading]);

  // An edited picture from the image viewer enters the composer through the
  // same validation as a pasted or dropped one.
  const composerAttach = useMemo<ComposerAttach>(() => ({
    attachImage: (file) => {
      const outcome = attachOutcomeFor(file, attachedImages.length);
      if (outcome === 'attached') handleImageFiles([file]);
      return outcome;
    },
  }), [handleImageFiles, attachedImages.length]);

  if (!selectedProject) {
    // T-224 (م0): getProviderDisplayName من الواصف — hermes/kimi/deepseek/glm تظهر
    // بأسمائها الصحيحة بدل «Claude» (المزوّدات المعروفة غير متأثرة بصرياً).
    const selectedProviderLabel = getProviderDisplayName(provider);

    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }

  return (
    <ComposerAttachContext.Provider value={composerAttach}>
    <ConversationCostContext.Provider value={conversationCostContextValue}>
    <TurnCostContext.Provider value={turnsMap}>
    <PermissionContext.Provider value={permissionContextValue}>
      <div data-chat-reading-surface style={{ backgroundColor: 'var(--chat-reading-surface, transparent)' }} className="flex h-full flex-col">
        {sessionHeaderTarget && createPortal(
          <SessionHeaderControls>
          <SessionParticipantsBar
            key={selectedSession?.id ?? currentSessionId}
            skills={sessionSkills}
            sessionId={selectedSession?.id ?? currentSessionId ?? null}
            isLoading={isLoading}
            workDurationMs={completedWorkDurationMs}
            closed={selectedSession?.closed ?? false}
            onClosedChange={(closed) => {
              const sessionId = selectedSession?.id ?? currentSessionId;
              if (sessionId) onSelectedSessionClosedChange?.(sessionId, closed);
            }}
            historyReady={!isLoadingSessionMessages && (!selectedSession || currentSessionId === selectedSession.id)}
          />
          </SessionHeaderControls>,
          sessionHeaderTarget,
        )}
        {/* Top floating column: WsConnectionBadge فقط (T-1821: زرّ التحديث الدائري
            حُذف وأُدمج في زرّ jump-down في ChatComposer). */}
        {wsStatus !== 'connected' && (
          <div className="relative z-10 h-0">
            <div className="absolute end-[14px] top-2 flex flex-col items-center gap-1 sm:end-[18px]">
              <WsConnectionBadge status={wsStatus} />
            </div>
          </div>
        )}
        <MentionDeepLinkStatus
          failure={mentionDeepLink.failure}
          statusRef={mentionDeepLink.statusRef}
          onDismiss={mentionDeepLink.dismiss}
        />
        <ChatMessagesPane
          scrollContainerRef={scrollContainerRef}
          contentRef={messagesContentRef}
          onWheel={handlePaneWheel}
          onTouchStart={stick.onTouchStart}
          onTouchMove={handlePaneTouchMove}
          onScroll={handlePaneScroll}
          newChatNotice={newChatNotice}
          historyError={historyError}
          isLoadingSessionMessages={isLoadingSessionMessages}
          chatMessages={chatMessages}
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          provider={provider}
          displayProvider={displayProvider}
          setProvider={(nextProvider) => setProvider(nextProvider as Provider)}
          engineProvider={engineProvider}
          setEngineProvider={setEngineProvider}
          onSelectClaudeEngineProvider={selectClaudeEngineProvider}
          textareaRef={textareaRef}
          claudeModel={claudeModel}
          setClaudeModel={setClaudeModel}
          codexModel={codexModel}
          setCodexModel={setCodexModel}
          antigravityModel={antigravityModel}
          setAntigravityModel={setAntigravityModel}
          opencodeModel={opencodeModel}
          setOpenCodeModel={setOpenCodeModel}
          kimiModel={kimiModel}
          setKimiModel={setKimiModel}
          deepseekModel={deepseekModel}
          setDeepSeekModel={setDeepSeekModel}
          glmModel={glmModel}
          setGlmModel={setGlmModel}
          dshModel={dshModel}
          setDshModel={setDshModel}
          providerModelCatalog={providerModelCatalog}
          offeredModelCatalog={offeredModelCatalog}
          providerModelStatus={providerModelStatus}
          onRetryProviderModels={retryProviderModels}
          providerModelsLoading={providerModelsLoading}
          providerModelsRefreshing={providerModelsRefreshing}
          providerAuthStatus={providerAuthStatus}
          onRefreshProviderModels={refreshProviderModels}
          onHardRefreshProviderModels={hardRefreshProviderModels}
          onRefreshAuthStatus={refreshAuthStatus}
          setInput={setInput}
          isLoadingMoreMessages={isLoadingMoreMessages}
          hasMoreMessages={hasMoreMessages}
          totalMessages={totalMessages}
          sessionMessagesCount={chatMessages.length}
          visibleMessageCount={visibleMessageCount}
          visibleMessages={visibleMessages}
          internalMessages={teamRoom?.messages}
          onOpenPeerSession={onNavigateToSession}
          loadEarlierMessages={loadEarlierAndRelease}
          loadMoreMessages={loadOlderAndRelease}
          loadAllMessages={loadAllAndRelease}
          allMessagesLoaded={allMessagesLoaded}
          isLoadingAllMessages={isLoadingAllMessages}
          loadAllJustFinished={loadAllJustFinished}
          onRequestDeferredHistory={requestDeferredHistory}
          onResumeStreamRecovery={resumeStreamRecovery}
          createDiff={createDiff}
          onFileOpen={onFileOpen}
          onShowSettings={onShowSettings}
          onGrantToolPermission={handleGrantToolPermission}
          onStartNewSession={startFreshSession}
          onForkFromMessage={forkFromMessage}
          isForkingMessage={isForkingMessage}
          autoExpandTools={autoExpandTools}
          showRawParameters={showRawParameters}
          showThinking={showThinking}
          showToolCalls={showToolCalls}
          hideErrors={hideErrors}
          selectedProject={selectedProject}
          isStreaming={isLoading}
          contextTokens={idleContextTokens}
          idleThresholdMs={idleThresholdMs}
          onNewSession={onNewSession}
          isUserScrolledUp={stick.isScrolledUp}
          hasMessages={chatMessages.length > 0}
          showResync={arrowNeedsResync}
          isResyncing={isRefreshing || (Boolean(historyError) && isLoadingSessionMessages)}
          retryUntil={historyError?.retryAt ?? null}
          onScrollToBottom={handleScrollToBottomWithResync}
          quickReplyGate={quickReplyGate}
          onQuickReply={handleQuickReply}
          onQuoteInReply={quoteActions.quoteInReply}
          onQuoteInNewSession={quoteActions.quoteInNewSession}
        />

        {isKnownStarter && latestSteerEventForStarter && latestSteerEventForStarter.deliveryStatus !== 'rejected' && (
          <SteerStarterNotice
            senderName={latestSteerEventForStarter.sender.displayName}
            onStopTurn={handleAbortSession}
            canStopTurn={canAbortSession}
          />
        )}

        {steerSendFeedback && (
          <div
            role="alert"
            className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive sm:mx-0"
          >
            <span>{t(`steer.errors.${steerSendFeedback.code}`, { defaultValue: t('steer.errors.internal_error', { defaultValue: "Couldn't send the steer." }) })}</span>
            {steerSendFeedback.code === 'turn_not_active' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => handleSteerSendAsNormalMessage(steerSendFeedback.text)}
              >
                {t('steer.errors.sendAsNormalMessage', { defaultValue: 'Send as normal message' })}
              </Button>
            )}
          </div>
        )}

        {/* T-1956: for the starter's own turn the `/steer` hint moved into a
            tooltip on the running bar (showSteerHint below); the composer keeps
            only the quota-attribution note for a non-starter. */}
        <SteerComposerNote
          starterName={canSteer && !isKnownStarter ? steerStarterName : null}
          peerSendStatus={peerSendStatus === 'sending' && attachmentSendStatus?.phase === 'uploading' ? null : peerSendStatus}
          onCancel={cancelPeerSend}
        />

        {sharedWritingNotice && (
          <SharedWritingNotice
            notice={sharedWritingNotice}
            resolveName={resolveMemberName}
            providerName={getProviderDisplayName(
              sharedWritingNotice.kind === 'unsupported' ? sharedWritingNotice.provider : displayProvider,
            )}
            onStop={() => { cancelPeerSend(); handleStopStuckTurn(); }}
            onFork={sharedWritingForkTarget ? () => forkFromMessage(sharedWritingForkTarget) : undefined}
            isForking={isForkingMessage}
            onDismiss={dismissSharedWritingNotice}
          />
        )}

        {harnessComposer !== 'composer' && (
          <HarnessDisabledNotice
            providerName={getProviderDisplayName(displayProvider)}
            notReadyOnWindows={harnessAvailability.notReadyOnWindows?.some((id) => id === displayProvider)}
          />
        )}

        {harnessComposer !== 'notice' && <ChatComposer
          permissionViewerUserId={currentUserIdNum}
          permissionRunStarterUserId={runStarterUserId ?? null}
          resolveMemberName={resolveMemberName}
          pendingPermissionRequests={pendingPermissionRequests}
          pendingQuestionStates={pendingQuestionStates}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          claudeStatus={claudeStatus}
          isLoading={isLoading}
          isSubmitSealed={isSubmitSealed}
          isSessionFrozen={isSessionFrozen}
          runStartedAt={runStartedAt}
          runProgress={runProgress}
          workflowAgents={observedWorkflowAgents}
          sessionAgents={sessionAgents.agents}
          workflowStatus={workflowStripStatus}
          isViewerOfOthersRun={isViewerOfOthersRun}
          viewerStarterName={viewerStarterName}
          steerable={canSteer}
          runActiveOverride={isRunActiveForViewer && !isLoading}
          isConfirmedStarter={mayStopTurn}
          showSteerHint={canSteer && Boolean(steerStarterName) && isKnownStarter}
          onSteerClick={handleSteerButtonClick}
          readOnlyProject={readOnlyProject}
          onAbortSession={handleAbortSession}
          provider={provider}
          displayProvider={displayProvider}
          permissionMode={permissionMode}
          onModeSwitch={cyclePermissionMode}
          thinkingMode={thinkingMode}
          setThinkingMode={setThinkingMode}
          composerMode={composerMode}
          setComposerMode={setComposerMode}
          agentModeAvailable={agentModeAvailable}
          coordinationLevel={coordinationLevel}
          setCoordinationLevel={setCoordinationLevel}
          coordinationLevelAvailable={coordinationLevelAvailable}
          tokenBudget={tokenBudget}
          slashCommandsCount={slashCommandsCount}
          onToggleCommandMenu={handleToggleCommandMenu}
          hasInput={Boolean(input.trim())}
          onClearInput={handleClearInput}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          attachedImages={attachedImages}
          onRemoveImage={(index) =>
            setAttachedImages((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          onReplaceImage={handleReplaceImage}
          onCropStateChange={setIsImageCropping}
          isImageCropping={isImageCropping}
          uploadingImages={uploadingImages}
          imageErrors={imageErrors}
          attachedFiles={attachedFiles}
          draftAttachmentsVolatile={draftAttachmentsVolatile}
          onRemoveFile={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          uploadingFiles={uploadingFiles}
          fileErrors={fileErrors}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredPeople={filteredPeople}
          selectedMentionIndex={selectedMentionIndex}
          onSelectPerson={selectPerson}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          isCommandDisabled={isCommandExecutionDisabled}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openImagePicker={openImagePicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          noteAddressees={noteAddressees}
          textareaRef={textareaRef}
          input={input}
          excerptItems={excerptPreview.items}
          onRemoveExcerpt={excerptPreview.remove}
          excerptInclude={excerptPreview.includeIds}
          onVoiceInsert={insertTextAtCursor}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          onInputFocusChange={handleInputFocusChange}
          placeholder={t('input.placeholder', {
            // T-224 (م0): اسم العرض من الواصف — لا ترناريات مكرّرة.
            // مزوّد الجلسة المعروضة لا الاختيار العام: داخل جلسة Codex يجب ألّا
            // يظهر «ask OpenCode anything» لمجرّد أن المزوّد العام opencode.
            provider: getProviderDisplayName(displayProvider),
          })}
          isTextareaExpanded={isTextareaExpanded}
          enterSends={enterSends}
          isWsConnected={isConnected}
          executingCommand={executingCommand}
          saveRecovery={saveRecovery}
          sendError={sendError ?? serverError ?? (hasModelChangeFailed ? t('modelChange.failed') : null)}
          attachmentSendStatus={attachmentSendStatus}
          onDismissAttachmentAlerts={dismissAttachmentAlerts}
          credentialNotice={credentialNotice}
          credentialChoice={credentialChoice}
          onDismissCredentialNotice={dismissCredentialNotice}
          outboxEntries={outboxEntries}
          onOutboxRetry={retryOutboxEntry}
          onOutboxEdit={editOutboxEntry}
          onOutboxDelete={deleteOutboxEntry}
          onOutboxVerify={verifyOutboxEntry}
          onContextGuardSwitchBack={handleContextGuardSwitchBack}
          onContextGuardCompact={handleContextGuardCompact}
          contextFitNotice={contextFitNotice}
          onDismissContextFitNotice={dismissContextFitNotice}
          sessionCurrentModel={sessionCurrentModel}
          providerModelCatalog={providerModelCatalog}
          offeredModelCatalog={offeredModelCatalog}
          providerModelStatus={providerModelStatus}
          onRetryProviderModels={retryProviderModels}
          onRefreshProviderModels={refreshProviderModels}
          onChangeSessionModel={displayProvider === 'dsh' && !dshSession ? undefined : changeSessionModel}
          isModelChangeSaving={isModelChangeSaving}
          sessionId={sessionActiveModelId}
          sessionStartedAt={selectedSession?.created_at ?? null}
          sessionActiveModelChanged={sessionModelChanged}
          onClearSessionModel={handleClearSessionModel}
          sessionEngineProvider={sessionEngineStamp}
        />}
      </div>


      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelCacheCatalog={providerModelCacheCatalog}
        providerModelsRefreshing={providerModelsRefreshing}
        offeredModelCatalog={offeredModelCatalog}
        providerModelStatus={providerModelStatus}
        onRetryProviderModels={retryProviderModels}
        onHardRefreshProviderModels={hardRefreshProviderModels}
        currentSessionId={currentSessionId || selectedSession?.id || null}
        // /models والمنتقي المدمج يكتبان عبر المعالج نفسه: هو مصدر الحقيقة
        // للجلسة ويحدّث `sessionCurrentModel` فوراً ثم يصالح ردّ الخادم.
        onSelectProviderModel={async (_provider, model) => changeSessionModel(model)}
        activeSessionModel={sessionCurrentModel}
        sessionEngineProvider={sessionEngineStamp}
      />

      <BtwOverlay
        state={activeBtw}
        onClose={closeBtw}
        onFork={forkBtw}
        supportsFork={getProviderCapabilities(displayProvider).sideChannel.supportsFork === true}
      />
    </PermissionContext.Provider>
    </TurnCostContext.Provider>
    </ConversationCostContext.Provider>
    </ComposerAttachContext.Provider>
  );
}

export default React.memo(ChatInterface);
