/**
 * B-2278 — is the connection dead, or only slow? One rule for everyone who may redial the
 * shared socket, because redialling cuts off whatever else is still leaving through it.
 *
 * `bufferedAmount` is a poor progress bar: Firefox reports a frame whole until its last byte
 * has left, Chromium lowers it in large steps. So no progress is a sign of a dead connection
 * only after the time these bytes would need on the slowest link worth waiting for.
 */
export const UPLINK_TICK_MS = 1_000;
/** 32 KB/s. */
export const SLOW_BYTES_PER_TICK = 32 * 1024;
const MIN_STALLED_TICKS = 20;

export class UplinkStall {
  private bytesLeft = 0;
  private ticks = 0;

  /** Called once per tick with the bytes still to leave; true when the connection is dead. */
  isDead(bytesLeft: number): boolean {
    this.ticks = bytesLeft > 0 && this.bytesLeft > 0 && bytesLeft >= this.bytesLeft ? this.ticks + 1 : 0;
    this.bytesLeft = bytesLeft;
    return this.ticks >= Math.max(MIN_STALLED_TICKS, Math.ceil(bytesLeft / SLOW_BYTES_PER_TICK));
  }
}
