/**
 * ADR-268 §4 / S5: a member's provider keys on gen 2. The vendor CLI is the only writer of the
 * `credential` table; Nassaj never writes that table and never reads a key value from it.
 *
 * Measured on 2.6.4 (fixture `auth-list.json`):
 *  - `auth import` reads a JSON array from stdin (`id` required); an id already present is
 *    skipped, and a second credential for an integration is stored inactive, so a replace is
 *    "log out every key of the target, then import one";
 *  - `auth logout <target> <credential id>` removes one credential without a terminal;
 *  - `auth list --format json` names each integration's connections (`id`, `method`) and no
 *    secret. A custom provider (`glm`) is listed and can be logged out only when the inline
 *    config declares it;
 *  - the key a turn sends is the active credential of its provider: an imported key reached
 *    the next turn, and after a logout the next turn sent none.
 *
 * A connection whose method is not `key` is a login (OAuth) Nassaj did not store: it is never
 * replaced or removed (B-377). auth.json is kept current as the rollback copy for gen 1 and is
 * checked by the same guard before the CLI runs.
 *
 * B-2083 (measured on 2.6.4): a key imported beside another is stored inactive, and logging out
 * the active key makes the remaining one active. So a save imports the new key FIRST and only
 * then logs the old ones out: a failed import leaves the old key in place, and a failed logout
 * logs the new key out again. Saves and removals of one member's store run one at a time.
 *
 * Status never runs the CLI (a 270 MB binary that would also migrate an unmigrated store): a
 * migrated store answers from a read-only query of `credential` that selects the provider id
 * and the record type only (the method the list reports; never the key); a store not migrated
 * yet (or a table of an unexpected shape) answers from auth.json, which OpenCode 2 imports when
 * it migrates and the writer keeps current.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import Database from 'better-sqlite3';

import { AppError, readObjectRecord, readOptionalString } from '@/shared/utils.js';

import {
  assertAuthFileTargetIsKey,
  credentialIsLoginError,
  OPENCODE_AUTH_FILE_CREDENTIALS,
} from '../../opencode-auth-file.js';
import type { OpenCodeCredentialTarget, OpenCodeCredentials } from '../opencode-adapter.js';
import { isOpenCodeStoreMigrated } from '../store-generation.js';

import { gen2StandaloneArgv } from './argv.js';
import { type OpenCode2CliRunner, runOpenCode2Cli } from './cli.js';

/** Inline config of every credential call: no plugins; `glm` declared so its keys are listed. */
const CLI_CONFIG = JSON.stringify({ plugins: [], providers: { glm: { package: '@ai-sdk/openai-compatible' } } });
const KEY_METHOD = 'key';

type Connection = { id: string; method: string };

const writeFailed = (why: string) => new AppError(`OpenCode did not store the key (${why}). Please try again.`, {
  code: 'OPENCODE_CREDENTIAL_WRITE_FAILED', statusCode: 502,
});

/** The target's connections from `auth list --format json` output. */
export function connectionsOf(listJson: string, target: string): Connection[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(listJson);
  } catch {
    throw writeFailed('unreadable credential list');
  }
  if (!Array.isArray(parsed)) throw writeFailed('unreadable credential list');
  const integration = parsed.map(readObjectRecord).find((entry) => entry?.id === target);
  const connections = Array.isArray(integration?.connections) ? integration.connections : [];
  return connections.map(readObjectRecord).flatMap((connection) => {
    const id = readOptionalString(connection?.id);
    return id ? [{ id, method: readOptionalString(connection?.method) ?? '' }] : [];
  });
}

/** Per-store queue: one save or removal at a time for a member's store. */
const storeQueues = new Map<string, Promise<unknown>>();

/** Runs `work` after every earlier write queued on the same store. */
async function serializedOnStore<T>(dataHome: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(dataHome);
  const previous = storeQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  const settled = run.catch(() => undefined);
  storeQueues.set(key, settled);
  try {
    return await run;
  } finally {
    if (storeQueues.get(key) === settled) storeQueues.delete(key);
  }
}

/** Read-only: does the migrated store at `dbPath` hold a key record for `target`? */
function storeHasKey(dbPath: string, target: string): boolean {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare("SELECT 1 FROM credential WHERE integration_id = ? AND json_extract(value, '$.type') = ? LIMIT 1")
      .get(target, KEY_METHOD) !== undefined;
  } finally {
    db.close();
  }
}

/** The gen-2 credential store over a CLI runner (injectable for tests). */
export function createOpenCode2Credentials(run: OpenCode2CliRunner = runOpenCode2Cli): OpenCodeCredentials {
  const call = async (at: OpenCodeCredentialTarget, sub: string[], rest: string[] = [], stdin?: string): Promise<string> => {
    if (!at.binary) throw writeFailed('opencode CLI not found');
    await at.beforeCall?.(at.dataHome);
    const result = await run(at.binary, gen2StandaloneArgv(['auth', ...sub], rest), {
      dataHome: at.dataHome, configContent: CLI_CONFIG, stdin,
    });
    if (result.code !== 0) throw writeFailed(`auth ${sub[0]} exited ${result.code}`);
    return result.stdout;
  };
  const list = async (at: OpenCodeCredentialTarget) => connectionsOf(await call(at, ['list'], ['--format', 'json']), at.target);

  /** Every key connection of the target, after the B-377 checks on both stores. */
  const ownKeys = async (at: OpenCodeCredentialTarget): Promise<Connection[]> => {
    assertAuthFileTargetIsKey(at);
    const connections = await list(at);
    const login = connections.find((connection) => connection.method !== KEY_METHOD);
    if (login) throw credentialIsLoginError(at.target, login.method || 'unknown');
    return connections;
  };
  const logoutAll = async (at: OpenCodeCredentialTarget, connections: readonly Connection[]) => {
    for (const connection of connections) await call(at, ['logout'], [at.target, connection.id]);
  };

  /** Import first, then log the old keys out; a failed logout takes the new key out again. */
  const replaceKey = async (at: OpenCodeCredentialTarget, apiKey: string) => {
    const previous = await ownKeys(at);
    const id = `cred_nassaj_${randomBytes(12).toString('hex')}`;
    const record = { id, integrationID: at.target, label: 'API key', active: true, value: { type: KEY_METHOD, key: apiKey } };
    await call(at, ['import'], [], JSON.stringify([record]));
    try {
      await logoutAll(at, previous);
    } catch (error) {
      await call(at, ['logout'], [at.target, id]).catch(() => undefined);
      throw error;
    }
    const stored = await list(at);
    if (stored.length !== 1 || stored[0].id !== id) throw writeFailed('the new key is not the active one');
    await OPENCODE_AUTH_FILE_CREDENTIALS.setKey(at, apiKey);
  };

  return Object.freeze({
    async setKey(at: OpenCodeCredentialTarget, apiKey: string) {
      await serializedOnStore(at.dataHome, () => replaceKey(at, apiKey));
    },
    async deleteKey(at: OpenCodeCredentialTarget) {
      await serializedOnStore(at.dataHome, async () => {
        await logoutAll(at, await ownKeys(at));
        if ((await list(at)).length > 0) throw writeFailed('a key is still stored');
        await OPENCODE_AUTH_FILE_CREDENTIALS.deleteKey(at);
      });
    },
    async isConfigured(at: OpenCodeCredentialTarget) {
      const dbPath = path.join(at.dataHome, 'opencode.db');
      if (isOpenCodeStoreMigrated(dbPath, false)) {
        try {
          return storeHasKey(dbPath, at.target);
        } catch {
          // An unexpected table shape: auth.json is kept current beside the store (ADR §4).
        }
      }
      return OPENCODE_AUTH_FILE_CREDENTIALS.isConfigured(at);
    },
  });
}

/** Gen-2 credentials through the real CLI. */
export const OPENCODE_GEN2_CREDENTIALS = createOpenCode2Credentials();
