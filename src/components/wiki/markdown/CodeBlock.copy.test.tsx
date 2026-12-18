import { fireEvent, render, screen, act } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CopyButton } from './CodeBlock';

const alert = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/dialogs/dialogService', () => ({ alertDialog: alert }));
vi.mock('../../../utils/clipboard', () => ({ copyTextToClipboard: async () => false }));
vi.mock('../view/WikiMermaidDiagram', () => ({ default: () => null }));

it('offers a manual fallback on wiki copy denial', async () => {
  render(<CopyButton code="example" />);
  await act(async () => { fireEvent.click(screen.getByRole('button')); });
  expect(alert).toHaveBeenCalledOnce();
});
