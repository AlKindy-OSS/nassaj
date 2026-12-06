// ADR-239 §1: @tokens in a main-chat user bubble are highlighted outside code
// only, and never for a path or a call (`@types/node`, `@Injectable()`).
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { MENTION_CODE_TABLE } from '../../../shared/mention-code';

import ChatMentionText from './ChatMentionText';

afterEach(cleanup);

const tokensIn = (text: string) => {
  const { container } = render(<div><ChatMentionText text={text} /></div>);
  const found = [...container.querySelectorAll('bdi')].map((el) => el.textContent);
  expect(container.textContent).toBe(text);
  cleanup();
  return found;
};

describe('ChatMentionText', () => {
  it('matches the server rule on the shared parity table', () => {
    for (const [text, expected] of MENTION_CODE_TABLE) {
      expect(tokensIn(text), JSON.stringify(text)).toEqual(expected.map((token) => `@${token}`));
    }
  });

  it('keeps plain text and isolates each token as LTR', () => {
    const { container } = render(<p><ChatMentionText text={'راجع @sara و `@omar` @types/node'} /></p>);
    const tokens = [...container.querySelectorAll('bdi')];
    expect(tokens.map((el) => el.textContent)).toEqual(['@sara']);
    expect(tokens[0].getAttribute('dir')).toBe('ltr');
  });

  it('T-9: an Arabic name keeps its reading order (rtl isolate); a Latin name stays ltr', () => {
    const { container } = render(<p dir="rtl"><ChatMentionText text={'مرحبا @سارة و @sara'} /></p>);
    const tokens = [...container.querySelectorAll('bdi')];
    expect(tokens.map((el) => [el.textContent, el.getAttribute('dir')])).toEqual([['@سارة', 'rtl'], ['@sara', 'ltr']]);
  });
});
