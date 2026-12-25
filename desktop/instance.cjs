'use strict';

/**
 * What a new launcher waits for before it touches the data or a port: the launcher before it (ADR-276
 * R4), and an installer that an update started and that is still at work.
 */
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { INSTALLER_NAME } = require('./product.cjs');

const PREVIOUS_LAUNCHER_MS = 25_000;
/** An installer that opens the new version ends a moment later. Its own wait for Nassaj.exe is six times as long. */
const INSTALLER_END_MS = 10_000;
const POLL_MS = 200;
/** How Windows and Linux refuse to open a running program for writing. */
const RUNNING = new Set(['EBUSY', 'ETXTBSY']);
const { name: INSTALLER } = path.parse(INSTALLER_NAME);

/** Hold `pipe` until this process ends, however it ends; false when another process has it. */
function hold(pipe) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once('error', () => resolve(false));
    server.listen(pipe, () => {
      server.unref();
      resolve(true);
    });
  });
}

/** Wait until the previous launcher has ended and take its place; false when it is still there at the limit. */
async function awaitPreviousLauncher(pipe, timeoutMs = PREVIOUS_LAUNCHER_MS) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(POLL_MS)) {
    if (await hold(pipe)) return true;
  }
  return false;
}

function isRunning(file) {
  try {
    fs.closeSync(fs.openSync(file, 'r+'));
    return false;
  } catch (error) {
    return RUNNING.has(error.code);
  }
}

/** True when an installer in `folder`, where updates are kept, runs and does not end within the limit. */
async function isInstalling(folder, timeoutMs = INSTALLER_END_MS) {
  if (!fs.existsSync(folder)) return false;
  const installers = fs.readdirSync(folder).filter((name) => name.startsWith(INSTALLER)).map((name) => path.join(folder, name));
  for (const deadline = Date.now() + timeoutMs; installers.some(isRunning); await delay(POLL_MS)) {
    if (Date.now() >= deadline) return true;
  }
  return false;
}

module.exports = { awaitPreviousLauncher, isInstalling };
