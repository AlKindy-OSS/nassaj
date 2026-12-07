import { afterEach, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { publishServerCapabilities, resetServerCapabilitiesForTests, useInternalSessionChatCapability } from './serverCapabilitiesStore';

afterEach(() => resetServerCapabilitiesForTests());

it('accepts only the enabled v1 internal-chat health capability', () => {
  const { result } = renderHook(() => useInternalSessionChatCapability());
  act(() => publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 1 } } }));
  expect(result.current).toEqual({ resolved: true, enabled: true, notifications: false, chatMentions: false, chatNotes: false });
  act(() => publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 2 } } }));
  expect(result.current).toEqual({ resolved: true, enabled: false, notifications: false, chatMentions: false, chatNotes: false });
});

it('ADR-238: notifications only with the enabled chat capability and notifications: 1', () => {
  const { result } = renderHook(() => useInternalSessionChatCapability());
  act(() => publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 1, notifications: 1 } } }));
  expect(result.current.notifications).toBe(true);
  act(() => publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: false, schema: 1, notifications: 1 } } }));
  expect(result.current.notifications).toBe(false);
  act(() => publishServerCapabilities({ capabilities: { internalSessionChat: { supported: true, enabled: true, schema: 1, notifications: 2 } } }));
  expect(result.current.notifications).toBe(false);
});
