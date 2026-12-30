/** Read the same transport switch for each Antigravity turn and each capability response. */
export function isAgyAcpEnabled(env = process.env): boolean {
  return ['1', 'true', 'on', 'yes'].includes(String(env.NASSAJ_AGY_ACP ?? '').trim().toLowerCase());
}
