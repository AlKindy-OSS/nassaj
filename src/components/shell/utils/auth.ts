import type { ProjectSession } from '../../../types/app';
import { CODEX_DEVICE_AUTH_URL } from '../constants/constants';

export function isCodexLoginCommand(command: string | null | undefined): boolean {
  return typeof command === 'string' && /\bcodex\s+login\b/i.test(command);
}

export function resolveAuthUrlForDisplay(command: string | null | undefined, authUrl: string): string {
  if (isCodexLoginCommand(command)) {
    return CODEX_DEVICE_AUTH_URL;
  }

  return authUrl;
}

export function getSessionDisplayName(session: ProjectSession | null | undefined): string | null {
  if (!session) {
    return null;
  }

  return session.summary || 'New Session';
}

export const CODEX_DEVICE_COMMAND = 'codex login --device-auth';

/**
 * Read only the three complete lines of Codex's device prompt, per socket.
 * Keep at most one unfinished line, never a transcript. Join split SGR
 * sequences before stripping colours and ignore an entire oversized line.
 */
export function createCodexDeviceCodeReader(onCode: (code: string | null) => void) {
  let expected: 'url' | 'instruction' | 'code' = 'url';
  let pending = '';
  let displayed = false;
  const maxLine = 256;

  function acceptLine(raw: string) {
    const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
    if (!line) return;
    if (line === CODEX_DEVICE_AUTH_URL) {
      if (displayed) onCode(null);
      displayed = false;
      expected = 'instruction';
    } else if (expected === 'instruction' && line === '2. Enter this one-time code (expires in 15 minutes)') {
      expected = 'code';
    } else {
      if (expected === 'code' && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(line)) {
        displayed = true;
        onCode(line);
      }
      expected = 'url';
    }
  }

  return (chunk: string) => {
    for (const character of chunk) {
      if (character === '\n') {
        if (pending.length <= maxLine) acceptLine(pending);
        else expected = 'url';
        pending = '';
      } else if (pending.length <= maxLine) {
        pending += character;
      }
    }
  };
}
