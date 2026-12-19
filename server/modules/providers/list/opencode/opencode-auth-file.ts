/**
 * T-866/B2: a member's keys in OpenCode's `<dataHome>/auth.json`, record shape
 * `{ "<target>": { "type": "api", "key": "..." } }`. Writes MERGE AT FILE LEVEL: only the
 * requested target is touched, every other entry is preserved byte-for-byte; deletes remove
 * the one target only. Writes are atomic (tmp+rename, 0600/0700) and a corrupt file degrades
 * to "not configured". The key value is never logged or echoed.
 *
 * Gen 1 reads this file at every turn. Gen 2 imports it once and then ignores it (ADR-268 S0),
 * so its writer keeps the file current only for a rollback to gen 1 (ADR-268 §4).
 */
import path from 'node:path';

import {
  readJsonObjectOrEmpty,
  writeJsonObjectAtomic,
} from '@/modules/providers/shared/credentials/atomic-json-file.js';
import { AppError, readObjectRecord, readOptionalString } from '@/shared/utils.js';

import type { OpenCodeCredentialTarget, OpenCodeCredentials } from './adapter/opencode-adapter.js';

/** auth.json inside a member's OpenCode data dir. */
export const openCodeAuthFilePath = (dataHome: string): string => path.join(dataHome, 'auth.json');

/** The 409 a store answers when asked to replace or remove a login it did not write (B-377). */
export function credentialIsLoginError(target: string, kind: string): AppError {
  return new AppError(
    `The "${target}" entry in opencode is a ${kind} login, not an API key. `
    + 'Sign out of it inside opencode first — nassaj will not overwrite a login it cannot restore.',
    { code: 'CREDENTIAL_IS_LOGIN', statusCode: 409 },
  );
}

/**
 * B-377 — refuses to replace a record this app did not create. The write ASSIGNS at target
 * level, so an `{"type":"oauth"}` record (a browser login with a refresh token nassaj never
 * held) would be destroyed by one paste. Fail-closed by shape: anything present that is not
 * `type: 'api'` is refused, so an auth kind opencode adds later is protected without an edit.
 */
function assertNotOverwritingLogin(existing: unknown, target: string): void {
  const type = readOptionalString(readObjectRecord(existing)?.type);
  if (type !== undefined && type !== 'api') throw credentialIsLoginError(target, type);
}

/** Throws the B-377 refusal when auth.json holds a login for `target`. Reads only. */
export function assertAuthFileTargetIsKey({ dataHome, target }: OpenCodeCredentialTarget): void {
  assertNotOverwritingLogin(readJsonObjectOrEmpty(openCodeAuthFilePath(dataHome))[target], target);
}

/** The target's API key from auth.json, or null (a login record is never a key). */
export function readAuthFileKey(dataHome: string, target: string): string | null {
  const record = readObjectRecord(readJsonObjectOrEmpty(openCodeAuthFilePath(dataHome))[target]);
  return record?.type === 'api' ? readOptionalString(record.key) ?? null : null;
}

/** auth.json as the member's credential store (gen 1; the rollback copy on gen 2). */
export const OPENCODE_AUTH_FILE_CREDENTIALS: OpenCodeCredentials = Object.freeze({
  async setKey({ dataHome, target }: OpenCodeCredentialTarget, apiKey: string) {
    const filePath = openCodeAuthFilePath(dataHome);
    const auth = readJsonObjectOrEmpty(filePath);
    assertNotOverwritingLogin(auth[target], target);
    auth[target] = { type: 'api', key: apiKey };
    writeJsonObjectAtomic(filePath, auth);
  },
  async deleteKey({ dataHome, target }: OpenCodeCredentialTarget) {
    const filePath = openCodeAuthFilePath(dataHome);
    const auth = readJsonObjectOrEmpty(filePath);
    if (!Object.prototype.hasOwnProperty.call(auth, target)) return;
    // "Remove the key I stored" must not sign the user out of a login nassaj never created.
    assertNotOverwritingLogin(auth[target], target);
    delete auth[target];
    // Only rewrite when something changed — never create a file on delete.
    writeJsonObjectAtomic(filePath, auth);
  },
  async isConfigured({ dataHome, target }: OpenCodeCredentialTarget) {
    const record = readObjectRecord(readJsonObjectOrEmpty(openCodeAuthFilePath(dataHome))[target]);
    return readOptionalString(record?.key) !== undefined;
  },
});
