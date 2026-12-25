'use strict';

/** A stand-in server that speaks the launcher channel; `mode` picks how it misbehaves. */
const SERVER = `
const http = require('node:http'); const { createHash } = require('node:crypto');
const mode = process.argv[2]; let digest = null;
if (mode === 'refuse') { process.send({ type: 'refused', code: 'desktop_owner_required' }, () => process.exit(1)); }
if (mode === 'die') { console.error('fixture failure'); process.exit(3); }
const preparation = { slow: 900, 'slow-close': 900, 'dies-preparing': 500 }[mode] ?? 0;
if (preparation) process.send({ type: 'preparing' });
const prepared = new Promise((resolve) => setTimeout(resolve, preparation));
if (mode === 'dies-preparing') void prepared.then(() => process.exit(4));
process.on('message', async (message) => {
  await prepared;
  if (message.type === 'activity' && mode !== 'silent') process.send({ type: 'activity', id: message.id, busy: mode === 'busy', terminals: 2 });
  else if (message.type === 'stop-if-idle' && mode === 'late') setTimeout(() => {
    console.log(Date.now() <= message.until ? 'acted too late' : 'ignored');
  }, 400);
  else if (message.type === 'stop-if-idle' && mode !== 'silent') {
    const stopping = mode !== 'busy';
    process.send({ type: 'stop-if-idle', id: message.id, result: stopping ? 'stopping' : 'busy' });
    if (stopping && mode !== 'stuck') { console.log('drained'); setTimeout(() => process.exit(mode === 'unclean' ? 7 : 0), 100); }
  } else if (message.type === 'identity') {
    digest = createHash('sha256').update(mode === 'impostor' ? 'other' : message.nonce).digest('hex');
    process.send({ type: 'identity', nonce: mode === 'liar' ? 'x'.repeat(43) : message.nonce });
  } else if (message.type === 'shutdown' && mode !== 'stuck') { console.log('drained'); process.exit(0); }
});
if (mode !== 'refuse' && mode !== 'die') http.createServer((request, response) => {
  if (mode === 'redirect') { response.writeHead(302, { Location: 'http://127.0.0.1:1/' }); return response.end(); }
  response.end(JSON.stringify({ desktopIdentitySha256: digest }));
}).listen(Number(process.env.SERVER_PORT), process.env.HOST);
`;

module.exports = SERVER;
