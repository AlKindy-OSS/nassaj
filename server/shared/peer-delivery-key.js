/**
 * Server-only key of a relayed message's descriptor on dispatch options (ADR-280): its presence
 * marks a turn the relay started. A symbol cannot arrive over JSON, so no client can set it.
 */
export const PEER_DELIVERY_TURN = Symbol.for('nassaj.peer-relay.delivery-turn');
