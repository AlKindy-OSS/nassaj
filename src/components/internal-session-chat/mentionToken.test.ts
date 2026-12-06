// @vitest-environment node
// ADR-238 §1 (L12): one token rule. The table mirrors the server's
// MENTION_TOKEN_TABLE (mentions.test.ts); both must yield the same names.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { MENTION_TOKEN_SOURCE } from './mentionToken';
import { MENTION_PARITY_TABLE, mentionCandidateNames, mentionCandidates } from './mentionToken.fixture';
import { splitMentions } from './TeamMessageBubble';

// vitest runs from the repository root.
const serverSource = (file: string) =>
  readFileSync(path.join(process.cwd(), 'server/modules/internal-session-chat', file), 'utf8');

describe('mention token rule (client/server parity)', () => {
  it.each(MENTION_PARITY_TABLE)('%j', (body, expected) => {
    expect(mentionCandidateNames(body)).toEqual(expected);
  });

  it('splitMentions highlights exactly the tokens the server resolves', () => {
    for (const [body, expected] of MENTION_PARITY_TABLE) {
      const tokens = splitMentions(body).filter((part) => part.mention).map((part) => part.text.slice(1));
      expect([...new Set(tokens.flatMap(mentionCandidates))]).toEqual(expected);
      expect(splitMentions(body).map((part) => part.text).join('')).toBe(body);
    }
  });

  it('uses the server pattern source verbatim', () => {
    const match = /MENTION_TOKEN_PATTERN = \/(.+)\/gu;/.exec(serverSource('mentions.ts'));
    expect(match?.[1]).toBe(MENTION_TOKEN_SOURCE);
  });

  it('carries every body of the server test table', () => {
    const source = serverSource('mentions.test.ts');
    const quoted = (body: string) => `'${JSON.stringify(body).slice(1, -1)}'`;
    const serverRows = source.match(/^ {2}\['/gm)?.length ?? 0;
    expect(serverRows).toBe(MENTION_PARITY_TABLE.length);
    for (const [body] of MENTION_PARITY_TABLE) expect(source).toContain(`[${quoted(body)}, [`);
  });
});
