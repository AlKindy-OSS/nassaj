import webPush from 'web-push';

import { notificationPreferencesDb, pushSubscriptionsDb, sessionsDb } from '../modules/database/index.js';

import { getAppTitle } from './branding-config.js';
import { createPushOutbox } from './push-outbox.js';

const KIND_TO_PREF_KEY = {
  action_required: 'actionRequired',
  stop: 'stop',
  error: 'error'
};

const PROVIDER_LABELS = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  system: 'System'
};

const DEDUPE_WINDOW_MS = 20000;

function shouldSendPush(preferences, event) {
  const webPushEnabled = Boolean(preferences?.channels?.webPush);
  const prefEventKey = KIND_TO_PREF_KEY[event.kind];
  const eventEnabled = prefEventKey ? Boolean(preferences?.events?.[prefEventKey]) : true;

  return webPushEnabled && eventEnabled;
}

/** Events an 'important' device still receives: failures, approvals and warnings (T-2202). */
function isImportantEvent(event) {
  return event.kind === 'error'
    || event.kind === 'action_required'
    || event.requiresUserAction === true
    || event.severity === 'error'
    || event.severity === 'warning';
}

/** Per-device filter; an unknown or missing level behaves as 'all' (today's behaviour). */
function deviceAccepts(level, event) {
  if (level === 'none') return false;
  if (level === 'important') return isImportantEvent(event);
  return true;
}

/** In-memory duplicate suppression within DEDUPE_WINDOW_MS, one map per orchestrator. */
function createDedupe(now) {
  const recentEventKeys = new Map();
  return (userId, event) => {
    const at = now();
    for (const [key, timestamp] of recentEventKeys.entries()) {
      if (at - timestamp > DEDUPE_WINDOW_MS) recentEventKeys.delete(key);
    }
    const identity = event.dedupeKey || `${event.provider}:${event.kind || 'info'}:${event.code || 'generic'}:${event.sessionId || 'none'}`;
    const key = userId + ":" + identity;
    if (recentEventKeys.has(key)) return true;
    recentEventKeys.set(key, at);
    return false;
  };
}

function createNotificationEvent({
  provider,
  sessionId = null,
  kind = 'info',
  code = 'generic.info',
  meta = {},
  severity = 'info',
  dedupeKey = null,
  requiresUserAction = false
}) {
  return {
    provider,
    sessionId,
    kind,
    code,
    meta,
    severity,
    requiresUserAction,
    dedupeKey,
    createdAt: new Date().toISOString()
  };
}

function normalizeErrorMessage(error) {
  if (typeof error === 'string') {
    return error;
  }

  if (error && typeof error.message === 'string') {
    return error.message;
  }

  if (error == null) {
    return 'Unknown error';
  }

  return String(error);
}

function normalizeSessionName(sessionName) {
  if (typeof sessionName !== 'string') {
    return null;
  }

  const normalized = sessionName.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function resolveSessionName(event) {
  const explicitSessionName = normalizeSessionName(event.meta?.sessionName);
  if (explicitSessionName) {
    return explicitSessionName;
  }

  if (!event.sessionId || !event.provider) {
    return null;
  }

  return normalizeSessionName(sessionsDb.getSessionName(event.sessionId, event.provider));
}

/** Push services refuse a payload over about 4 KB, which a long reminder in full would pass. */
const REMINDER_PUSH_TEXT_MAX = 300;

/** ADR-281 §5: the reminder's own text, with no harness label in front, and a tag of its own. */
function buildReminderPushBody({ code, meta }) {
  const text = [...meta.text];
  return {
    title: getAppTitle(),
    body: text.length > REMINDER_PUSH_TEXT_MAX ? `${text.slice(0, REMINDER_PUSH_TEXT_MAX).join('')}…` : meta.text,
    data: { code, reminderId: meta.reminderId, sessionId: null, tag: `reminder:${meta.reminderId}` }
  };
}

function buildPushBody(event) {
  if (event.code === 'reminder.due') return buildReminderPushBody(event);
  const CODE_MAP = {
    'permission.required': event.meta?.toolName
      ? `Action Required: Tool "${event.meta.toolName}" needs approval`
      : 'Action Required: A tool needs your approval',
    'run.stopped': event.meta?.stopReason || 'Run Stopped: The run has stopped',
    'run.failed': event.meta?.error ? `Run Failed: ${event.meta.error}` : 'Run Failed: The run encountered an error',
    'agent.notification': event.meta?.message ? String(event.meta.message) : 'You have a new notification',
    update_awaiting_confirmation: 'A deferred update is staged and awaiting your confirmation.',
    update_awaiting_idle: 'An update is ready. It activates by itself when the server is idle; nothing to confirm.',
    'push.enabled': 'Push notifications are now enabled!',
    'retention.review': `${Number(event.meta?.count) || 0} conversations are past the retention period; `
      + 'review and confirm in Storage settings'
  };
  const providerLabel = PROVIDER_LABELS[event.provider] || 'Assistant';
  const sessionName = resolveSessionName(event);
  const message = CODE_MAP[event.code] || 'You have a new notification';

  return {
    // Resolved per event (not at module load) so a branding title change is
    // reflected in the very next push without a server restart.
    title: sessionName || getAppTitle(),
    body: `${providerLabel}: ${message}`,
    data: {
      sessionId: event.sessionId || null,
      code: event.code,
      provider: event.provider || null,
      sessionName,
      tag: `${event.provider || 'assistant'}:${event.sessionId || 'none'}:${event.code}`
    }
  };
}

/** Persists the push for every device of the user whose level accepts the event. */
function enqueueWebPush(outbox, userId, event) {
  const devices = pushSubscriptionsDb.getSubscriptions(userId)
    .filter((device) => deviceAccepts(device.event_level, event));
  if (!devices.length) return;
  const details = buildPushBody(event);
  for (const device of devices) {
    const binding = pushSubscriptionsDb.deviceBinding(userId, device.endpoint, device.keys_p256dh);
    outbox.enqueue(userId, device, JSON.stringify({
      title: getAppTitle(),
      protectedPush: { binding, ...details },
    }));
  }
}

function runStoppedEvent({ provider, sessionId = null, stopReason = 'completed', sessionName = null }) {
  return createNotificationEvent({
    provider,
    sessionId,
    kind: 'stop',
    code: 'run.stopped',
    meta: { stopReason, sessionName },
    severity: 'info',
    dedupeKey: `${provider}:run:stop:${sessionId || 'none'}:${stopReason}`
  });
}

function runFailedEvent({ provider, sessionId = null, error, sessionName = null }) {
  const errorMessage = normalizeErrorMessage(error);
  return createNotificationEvent({
    provider,
    sessionId,
    kind: 'error',
    code: 'run.failed',
    meta: { error: errorMessage, sessionName },
    severity: 'error',
    dedupeKey: `${provider}:run:error:${sessionId || 'none'}:${errorMessage}`
  });
}

/** A prompt waits for the member (the event claude-sdk.js canUseTool sends for Claude). */
function permissionRequiredEvent({ provider, sessionId = null, toolName, requestId, sessionName = null }) {
  return createNotificationEvent({
    provider,
    sessionId,
    kind: 'action_required',
    code: 'permission.required',
    meta: { toolName, sessionName },
    severity: 'warning',
    requiresUserAction: true,
    dedupeKey: `${provider}:permission:${sessionId || 'none'}:${requestId}`
  });
}

/** ADR-281 §9: its own dedupe key, so two reminders due together both arrive; a warning, so 'important' devices get it. */
function reminderDueEvent({ reminderId, text }) {
  return createNotificationEvent({
    provider: 'system',
    code: 'reminder.due',
    meta: { reminderId, text },
    severity: 'warning',
    dedupeKey: `reminder:${reminderId}`
  });
}

/** A prepared update waits at restart_queued: for the node to go idle, or for its owner to confirm (B-2284). */
function updateQueuedEvent({ jobId, activatesByItself }) {
  const code = activatesByItself ? 'update_awaiting_idle' : 'update_awaiting_confirmation';
  return createNotificationEvent({
    provider: 'system',
    kind: 'update',
    code,
    // Unchanged for both: it also decides whether an "important only" device gets the push.
    requiresUserAction: true,
    dedupeKey: `system:${code}:${jobId}`
  });
}

const defaultSendNotification = (subscription, payload) => webPush.sendNotification(subscription, payload);

/**
 * Builds an orchestrator bound to one durable outbox. The module exports a
 * default instance; tests build their own (a second instance on the same
 * database is what a restarted process looks like).
 */
function createNotificationOrchestrator({
  sendNotification = defaultSendNotification, now = Date.now, autoDrain = true
} = {}) {
  const outbox = createPushOutbox({ sendNotification, now, autoDrain });
  const isDuplicate = createDedupe(now);

  function notifyUserIfEnabled({ userId, event }) {
    if (!userId || !event) return;
    try {
      const preferences = notificationPreferencesDb.getPreferences(userId);
      if (!shouldSendPush(preferences, event) || isDuplicate(userId, event)) return;
      enqueueWebPush(outbox, userId, event);
    } catch (error) {
      // Code only: a SQLite or push error can quote an endpoint or payload.
      console.error('[web-push] enqueue failed', { error: error?.code || error?.name || 'unknown' });
    }
  }

  return {
    notifyUserIfEnabled,
    notifyRunStopped: (args) => notifyUserIfEnabled({ userId: args.userId, event: runStoppedEvent(args) }),
    notifyRunFailed: (args) => notifyUserIfEnabled({ userId: args.userId, event: runFailedEvent(args) }),
    notifyPermissionRequired: (args) => notifyUserIfEnabled({ userId: args.userId, event: permissionRequiredEvent(args) }),
    notifyReminderDue: (args) => notifyUserIfEnabled({ userId: args.userId, event: reminderDueEvent(args) }),
    drainOutbox: () => outbox.drain(),
    startOutbox: () => outbox.start(),
    stopOutbox: () => outbox.stop(),
  };
}

/**
 * ADR-259 F7: tells an owner that conversations are past the retention period and wait
 * for review in Storage settings. Counts only; the sweep sends it once per
 * (hold reason, retention days). Never throws.
 */
function notifyRetentionReview({ userId, count, retentionDays, holdReason }) {
  notifyUserIfEnabled({
    userId,
    event: createNotificationEvent({
      provider: 'system',
      kind: 'info',
      code: 'retention.review',
      meta: { count, retentionDays, holdReason },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `system:retention:${holdReason}:${retentionDays}`
    })
  });
}
const defaultOrchestrator = createNotificationOrchestrator();

/** Queues a push for the user's devices when their preferences allow the event. */
const notifyUserIfEnabled = (args) => defaultOrchestrator.notifyUserIfEnabled(args);
/** Queues the "run stopped" push. */
const notifyRunStopped = (args) => defaultOrchestrator.notifyRunStopped(args);
/** Queues the "run failed" push. */
const notifyRunFailed = (args) => defaultOrchestrator.notifyRunFailed(args);
/** Queues the "your answer is needed" push of a waiting prompt. */
const notifyPermissionRequired = (args) => defaultOrchestrator.notifyPermissionRequired(args);
/** Queues the push of a reminder no open tab showed. */
const notifyReminderDue = (args) => defaultOrchestrator.notifyReminderDue(args);
/** Boot hook: resumes pushes a previous process queued but did not send. */
const startPushOutbox = () => defaultOrchestrator.startOutbox();

export {
  createNotificationEvent,
  createNotificationOrchestrator,
  notifyUserIfEnabled,
  notifyRunStopped,
  notifyRunFailed,
  notifyPermissionRequired,
  notifyReminderDue,
  notifyRetentionReview,
  startPushOutbox,
  updateQueuedEvent
};
