/**
 * TEST FIXTURE ONLY (ADR-240 D3): the API-key write fence of a user as stored
 * right now. Production code never reads the fence from the database; a route
 * takes it from the request's authenticated principal (apiKeyFenceOf(req.user)).
 */
import { getConnection } from '@/modules/database/connection.js';
import type { ApiKeyWriteFence } from '@/modules/database/repositories/api-keys.js';

/** Reads the user's current generation and password stamp as a fence. */
export function currentApiKeyFence(userId: number): ApiKeyWriteFence {
  const row = getConnection().prepare(`SELECT authorization_generation AS authorizationGeneration,
    password_changed_at AS passwordChangedAt FROM users WHERE id = ?`).get(userId) as
    | ApiKeyWriteFence
    | undefined;
  if (!row) throw new Error('fixture_user_missing');
  return { authorizationGeneration: row.authorizationGeneration, passwordChangedAt: row.passwordChangedAt };
}
