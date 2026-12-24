/**
 * chosen-slot-key — the vendor key a member's CURRENT choice spends (READ rule, ADR-273
 * §3.2): their own slot, a grantor's slot, or the extra credential they chose. One helper,
 * so a reader (status, catalog, balance, delegate tool) can never answer for another key
 * than the one a turn would use.
 */
import { credentialChoiceOf } from './credential-choice.js';
import { extraHandleKey, isExtraHandle } from './credential-extras.js';
import { resolveSlotKey } from './provider-slot-key.js';

/**
 * The key a decided handle spends for `slot`: the extra it names, else its owner's slot.
 * @param {{ principalId: unknown, isPrimary?: boolean }|null} handle
 * @param {import('./provider-slot-key.js').SlotProvider} slot
 * @returns {import('./provider-slot-key.js').ResolvedSlotKey|null}
 */
export function resolveHandleSlotKey(handle, slot) {
  if (!isExtraHandle(handle)) return resolveSlotKey(handle?.principalId ?? null, slot);
  const key = extraHandleKey(handle);
  return key ? { key, scope: 'user' } : null;
}

/**
 * The key `user`'s current choice for `slot` spends, or null.
 * @param {string|number|null|undefined} user
 * @param {import('./provider-slot-key.js').SlotProvider} slot
 * @returns {import('./provider-slot-key.js').ResolvedSlotKey|null}
 */
export function resolveChosenSlotKey(user, slot) {
  return resolveHandleSlotKey(credentialChoiceOf(user, slot), slot);
}
