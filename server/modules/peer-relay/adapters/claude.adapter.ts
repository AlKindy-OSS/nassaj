/** ADR-280 §3 — Claude's row of the adapter table: exactly what the relay did before it had one. */

import { modeCategory } from '../peer-policy.js';
import type { PeerSteerTarget } from '../peer-steer.js';
import { isPeerDeliveryProof } from '../peer-wire.js';
import type { RelayAdapter } from '../relay-adapters.js';

export type ClaudeAdapterSeams = {
  isLive: (sessionId: string) => boolean;
  abort: (sessionId: string, turnKey?: string) => Promise<unknown> | unknown;
  steer?: (sessionId: string) => PeerSteerTarget | null;
  reachable: () => Promise<boolean>;
  isUnsupportedPath: () => boolean;
};

/** Claude: the mode is only ever the recorded one, and a session answers with its own tools. */
export function createClaudeAdapter(seams: ClaudeAdapterSeams): RelayAdapter {
  return {
    label: 'Claude',
    replyTool: 'SendMessage',
    commandType: 'claude-command',
    isLive: seams.isLive,
    abort: seams.abort,
    steer: seams.steer ?? null,
    reachable: seams.reachable,
    isUnsupportedPath: seams.isUnsupportedPath,
    isProof: isPeerDeliveryProof,
    account: null,
    store: null,
    modeFromRecord: () => null,
    modeCategory: (_jsonlPath, recordedMode) => modeCategory(recordedMode),
    finalAnswer: null,
  };
}
