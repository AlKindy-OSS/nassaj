import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { Project } from '../../../types/app';
import ProviderLoginTerminal from './ProviderLoginTerminal';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let receive: (value: string | null) => void;
vi.mock('../../standalone-shell/view/StandaloneShell', () => ({
  default: ({ onDeviceCode }: { onDeviceCode: typeof receive }) => {
    receive = onDeviceCode;
    return null;
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('B-2305 expires each prompt at its own first deadline, including interleaved replays', () => {
  vi.useFakeTimers();
  render(<ProviderLoginTerminal project={{} as Project} provider="codex"
    command="codex login --device-auth" onClose={vi.fn()} />);
  const minute = 60_000;
  const first = 'ABCD-1234';
  const second = 'EFGH-5678';
  act(() => receive(first));
  act(() => receive(null));
  act(() => vi.advanceTimersByTime(14 * minute));
  act(() => receive(second));
  act(() => vi.advanceTimersByTime(minute));
  expect(screen.queryByText(second)).not.toBeNull();
  act(() => receive(first));
  expect(screen.queryByText(first)).toBeNull();
  act(() => receive(second));
  act(() => vi.advanceTimersByTime(14 * minute - 1));
  expect(screen.queryByText(second)).not.toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByText(second)).toBeNull();
});
