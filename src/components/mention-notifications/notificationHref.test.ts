// ADR-239 §7 (Slice 1): a chat_mention row opens its session; a room row keeps the ADR-238 deep link.
import { afterEach, describe, expect, it } from 'vitest';

import {
  getInternalSessionChatCapability, publishServerCapabilities, resetServerCapabilitiesForTests,
} from '../../stores/serverCapabilitiesStore';

import { notificationHref } from './notificationsApi';

afterEach(() => resetServerCapabilitiesForTests());

describe('notificationHref by kind', () => {
  it('chat_mention opens the session only', () => {
    expect(notificationHref({ kind: 'chat_mention', sessionId: 's 1', messageId: null })).toBe('/session/s%201');
  });
  it('chat_note (ADR-243 Slice 1) opens the session only', () => {
    expect(notificationHref({ kind: 'chat_note', sessionId: 's1', messageId: null })).toBe('/session/s1');
  });
  it('internal_mention keeps ?im=', () => {
    expect(notificationHref({ kind: 'internal_mention', sessionId: 's1', messageId: 'm1' })).toBe('/session/s1?im=m1');
  });
});

describe('chatMentions capability', () => {
  const health = (internal: Record<string, unknown>) => ({ capabilities: { internalSessionChat: internal } });
  it('is on only with notifications and chatMentions: 1', () => {
    publishServerCapabilities(health({ supported: true, enabled: true, schema: 1, notifications: 1, chatMentions: 1 }));
    expect(getInternalSessionChatCapability().chatMentions).toBe(true);
    publishServerCapabilities(health({ supported: true, enabled: true, schema: 1, chatMentions: 1 }));
    expect(getInternalSessionChatCapability().chatMentions).toBe(false);
    publishServerCapabilities(health({ supported: true, enabled: true, schema: 1, notifications: 1 }));
    expect(getInternalSessionChatCapability().chatMentions).toBe(false);
  });
});
