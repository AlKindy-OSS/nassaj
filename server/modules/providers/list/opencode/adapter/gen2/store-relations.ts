/**
 * ADR-268 §5 gen-2 store relations: `session_v2`, `session_message` and `session_part`, read
 * in the gen-1 row shapes so every reader runs one query on both generations.
 *
 * Measured on 2.6.4 (fixture `store-migrated.sql`, captured from real binaries):
 *  - `session_v2` carries every column of the legacy `session` table under the same name.
 *  - A message's role is the `type` column (`user`, `assistant`, plus `idle`, `system` and
 *    `synthetic`, which have no gen-1 row and are not read); the model is `model.{id,providerID}`.
 *    The migration keeps the gen-1 message ids and `time_created`.
 *  - Parts of a gen-2 message are rows of `session_part` keyed by `(message_id, ordinal)` (no id
 *    column); a migrated message keeps its parts inside `data.content`; a user message keeps
 *    its text in `data.text` and its attachments in `data.files`. Each becomes one part row
 *    whose id is the message id plus a fixed, zero-padded position: stable across reads.
 *  - A tool part names its call `id` (gen 1: `callID`) and its tool `name` (gen 1: `tool`); its
 *    output is the text items of `state.content` (gen 1: `state.output`).
 */
import type { OpenCodeStoreRelations } from '../store-generation.js';

/** A gen-2 part (JSON text `value`) in the gen-1 part shape. */
const legacyPart = (value: string): string => `CASE WHEN json_extract(${value}, '$.type') = 'tool' THEN json_set(${value},
    '$.callID', json_extract(${value}, '$.id'),
    '$.tool', json_extract(${value}, '$.name'),
    '$.state.output', (SELECT group_concat(json_extract(out.value, '$.text'), '')
      FROM json_each(${value}, '$.state.content') AS out WHERE json_extract(out.value, '$.type') = 'text'))
  ELSE ${value} END`;

const MESSAGES = `(SELECT id, session_id, time_created, time_updated,
    json_set(data, '$.role', type, '$.modelID', json_extract(data, '$.model.id'),
      '$.providerID', json_extract(data, '$.model.providerID')) AS data
  FROM session_message WHERE type IN ('user', 'assistant'))`;

const PARTS = `(SELECT message_id || ':' || printf('%06d', ordinal) AS id, message_id, session_id, time_created, time_updated,
    ${legacyPart('data')} AS data
  FROM session_part
  UNION ALL
  SELECT m.id || ':c' || printf('%06d', c.key), m.id, m.session_id, m.time_created, m.time_updated, ${legacyPart('c.value')}
  FROM session_message AS m, json_each(m.data, '$.content') AS c WHERE m.type = 'assistant'
  UNION ALL
  SELECT m.id || ':t', m.id, m.session_id, m.time_created, m.time_updated,
    json_object('type', 'text', 'text', json_extract(m.data, '$.text'))
  FROM session_message AS m WHERE m.type = 'user' AND json_type(m.data, '$.text') = 'text'
  UNION ALL
  SELECT m.id || ':f' || printf('%06d', f.key), m.id, m.session_id, m.time_created, m.time_updated,
    json_set(f.value, '$.type', 'file')
  FROM session_message AS m, json_each(m.data, '$.files') AS f WHERE m.type = 'user')`;

/** Gen-2 relations in the gen-1 row shapes. */
export const OPENCODE_GEN2_STORE_RELATIONS: OpenCodeStoreRelations = Object.freeze({
  sessions: 'session_v2',
  messages: MESSAGES,
  parts: PARTS,
});
