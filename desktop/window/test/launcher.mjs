/** The test as the launcher: every start of Nassaj.exe gives one connection of stand-in.cjs. */
import net from 'node:net';
import readline from 'node:readline';

import { until } from './session.mjs';

/** One launcher process, its messages in the order they came. */
class Launcher {
  constructor(socket) {
    this.socket = socket;
    this.received = [];
    this.read = 0;
    readline.createInterface({ input: socket }).on('line', (line) => this.received.push(JSON.parse(line)))
      .on('error', () => {}); // Its process was ended. The reader reports it, too.
    socket.on('error', () => {});
    this.closed = new Promise((resolve) => { socket.once('close', resolve); });
  }

  /** What the process saw of itself when it started. */
  async start() {
    return this.next((message) => message.standIn === 'start');
  }

  /** The next message that fits, from the last one taken on; `wanted` is a type or a test. */
  async next(wanted, timeoutMs = 20_000) {
    const fits = typeof wanted === 'string' ? (message) => message.type === wanted : wanted;
    return until(`message ${wanted}; there are ${JSON.stringify(this.received.slice(this.read)).slice(0, 500)}`, () => {
      const index = this.received.findIndex((message, place) => place >= this.read && fits(message));
      if (index < 0) return undefined;
      this.read = index + 1;
      return this.received[index];
    }, timeoutMs);
  }

  /** Types that came since the last `next`, without taking them. */
  waiting() { return this.received.slice(this.read).map(({ type, standIn }) => type ?? standIn); }

  send(message) { this.raw(JSON.stringify(message)); }
  raw(line) { this.socket.write(`${line}\n`); }
  exit() { this.raw('!exit'); return this.closed; }
}

export async function listenForLaunchers() {
  const all = [];
  const server = net.createServer((socket) => { all.push(new Launcher(socket)); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  let taken = 0;
  return {
    port: server.address().port,
    /** The launcher that connects next, after its `hello`. */
    async next(timeoutMs = 30_000) {
      const launcher = await until('a launcher', () => all[taken], timeoutMs);
      taken += 1;
      launcher.info = await launcher.start();
      launcher.hello = await launcher.next('hello');
      return launcher;
    },
    count: () => all.length,
    close: () => server.close(),
  };
}
