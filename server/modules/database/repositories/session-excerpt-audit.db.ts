import { getConnection } from '@/modules/database/connection.js';
import { guardSchemaGroup } from '@/modules/database/schema-catchup-registry.js';

/** ADR-249 §10: one audit row; ids, counts and a code only — never excerpt text or titles. */
export type SessionExcerptAuditInput = {
  requesterSessionId: string | null;
  sourceSessionId: string;
  senderUserId: number;
  clientMsgId: string | null;
  turnsIncluded: number;
  turnsOmitted: number;
  tokenEstimate: number;
  outcome: string;
};

const count = (value: number): number => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

const sessionExcerptAuditDbUnguarded = {
  /** Appends one row. */
  record(input: SessionExcerptAuditInput): void {
    getConnection().prepare(
      `INSERT INTO session_excerpt_audit
        (requester_session_id, source_session_id, sender_user_id, client_msg_id,
         turns_included, turns_omitted, token_estimate, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.requesterSessionId, input.sourceSessionId, input.senderUserId, input.clientMsgId,
      count(input.turnsIncluded), count(input.turnsOmitted), count(input.tokenEstimate),
      input.outcome.slice(0, 64), new Date().toISOString(),
    );
  },
};

/** ADR-242 C-1: refuses with 503 when the session_excerpt catch-up group failed. */
export const sessionExcerptAuditDb = guardSchemaGroup('session_excerpt', sessionExcerptAuditDbUnguarded);
