'use strict';

/**
 * In the place of the launcher (resources/launcher/main.cjs): passes every line between Nassaj.exe and the test,
 * so the test plays the launcher of PROTOCOL.md itself. A line of the test beginning with `!` is for this program.
 */
const net = require('node:net');
const readline = require('node:readline');

const WATCHED = /^(NODE_|OPENSSL_|WEBVIEW2_|HTTPS?_PROXY$|NO_PROXY$|ALL_PROXY$|NASSAJ_WINDOWS_PROXY$)/i;
const test = net.connect(Number(process.env.NASSAJ_STAND_IN_PORT), '127.0.0.1');
const tell = (what, more) => test.write(`${JSON.stringify({ standIn: what, ...more })}\n`);

const orders = {
  exit: () => process.exit(0),
  error: (text) => process.stderr.write(`${text}\n`),
};

tell('start', {
  pid: process.pid, parent: process.ppid, options: process.execArgv, cwd: process.cwd(),
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => WATCHED.test(name))),
});
readline.createInterface({ input: process.stdin }).on('line', (line) => test.write(`${line}\n`))
  .on('close', () => test.end(`${JSON.stringify({ standIn: 'input-ended' })}\n`, () => process.exit(0)));
readline.createInterface({ input: test }).on('line', (line) => {
  const [, order, text] = /^!(\w+) ?(.*)$/.exec(line) ?? [];
  if (order) orders[order](text);
  else process.stdout.write(`${line}\n`);
});
test.on('error', () => process.exit(1)).on('close', () => process.exit(0));
