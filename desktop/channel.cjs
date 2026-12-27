'use strict';

/**
 * The launcher's end of the messages with Nassaj.exe (window/PROTOCOL.md): one JSON object per line.
 * What comes in is checked against the closed set below; a line that does not fit ends the
 * conversation and is never repeated anywhere, because it may hold a password.
 */
const { randomUUID } = require('node:crypto');

const PROTOCOL = 1;
const MAX_LINE_BYTES = 1024 * 1024;
const LINE_FEED = 10;

const isText = (value) => typeof value === 'string';
const oneOf = (...values) => (value) => values.includes(value);
/** Every message of the window, with a check for each of its fields. */
const FROM_WINDOW = {
  hello: { protocol: oneOf(PROTOCOL), language: oneOf('ar', 'en'), elevated: oneOf(true, false) },
  'install-component': {},
  'create-owner': { username: isText, password: isText },
  'restore-database': {},
  retry: {},
  'show-log': {},
  'open-update': {},
  answer: { id: isText, choice: isText },
  closing: { by: oneOf('user', 'windows') },
  resumed: {},
};

/** The message in `line`, or null when it is not exactly one of the set. */
function parseMessage(line) {
  let message;
  try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(line)); } catch { return null; }
  const fields = isText(message?.type) && Object.hasOwn(FROM_WINDOW, message.type) ? FROM_WINDOW[message.type] : null;
  return fields && Object.entries(fields).every(([name, fits]) => fits(message[name])) ? message : null;
}

/** Call `onLine` with the bytes of every complete line, and `onDefect` once when one is too long. */
function splitLines(input, { onLine, onDefect }) {
  let parts = [];
  let size = 0;
  const take = (bytes) => { parts.push(bytes); size += bytes.length; };
  input.on('data', (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(LINE_FEED); end >= 0; end = chunk.indexOf(LINE_FEED, start)) {
      take(chunk.subarray(start, end));
      if (size <= MAX_LINE_BYTES) onLine(Buffer.concat(parts));
      else onDefect();
      parts = [];
      size = 0;
      start = end + 1;
    }
    take(chunk.subarray(start));
    if (size > MAX_LINE_BYTES) onDefect();
  });
}

/** See createChannel. */
class Channel {
  #output;
  #on;
  #greeted = false;
  #over = false;
  #quit = false;
  /** Answers that are still awaited, by id: `{choices, resolve}` of a question, `{clicked}` of a notification. */
  #waiting = new Map();
  #questions = Promise.resolve();

  constructor({ input, output, onHello, onMessage, onLost }) {
    this.#output = output;
    this.#on = { onHello, onMessage, onLost };
    splitLines(input, { onLine: (line) => this.#receive(line), onDefect: () => this.#refuse() });
    input.once('end', () => this.#end());
    input.on('error', () => this.#end());
    output.on('error', () => this.#end()); // The window is gone; its end of the input says the same.
  }

  /** Send one message; after `quit` only `preparing` may follow. */
  send(type, fields = {}) {
    if (this.#over || (this.#quit && type !== 'preparing')) return;
    this.#quit ||= type === 'quit';
    this.#output.write(`${JSON.stringify({ type, ...fields })}\n`);
  }

  /** Show one notification; `clicked` runs if the user ever clicks it. */
  notify({ title, text }, clicked) {
    const id = randomUUID();
    this.#waiting.set(id, { choices: ['open'], resolve: clicked });
    this.send('notify', { id, title, text });
  }

  /**
   * Ask `{title, text, buttons, default, cancel}` and resolve to the id of the chosen button. The window
   * takes one question at a time, so a second one waits. After `quit` the answer is `cancel`.
   */
  ask(question) {
    const answer = this.#questions.then(() => this.#askNow(question));
    this.#questions = answer;
    return answer;
  }

  /** Resolves once everything sent so far has left this process. */
  flush() {
    return new Promise((resolve) => { this.#output.write('', () => resolve()); });
  }

  #askNow({ title, text, buttons, default: main, cancel }) {
    if (this.#quit || this.#over) return cancel;
    const id = randomUUID();
    return new Promise((resolve) => {
      this.#waiting.set(id, { choices: buttons.map((button) => button.id), resolve });
      this.send('ask', { id, title, text, buttons, default: main, cancel });
    });
  }

  #receive(line) {
    if (this.#over) return;
    const message = parseMessage(line);
    // `hello` comes first and only once.
    if (!message || (message.type === 'hello') === this.#greeted) this.#refuse();
    else if (message.type === 'hello') {
      this.#greeted = true;
      this.#on.onHello(message);
    } else if (message.type === 'answer') this.#answer(message);
    else this.#on.onMessage(message);
  }

  #answer({ id, choice }) {
    const waiting = this.#waiting.get(id);
    if (!waiting) return;
    if (!waiting.choices.includes(choice)) {
      this.#refuse();
      return;
    }
    this.#waiting.delete(id);
    waiting.resolve(choice);
  }

  #refuse() {
    if (this.#over) return;
    console.error('[CHANNEL] a message of the window does not fit the protocol');
    this.#end();
  }

  #end() {
    if (this.#over) return;
    this.#over = true;
    this.#on.onLost();
  }
}

/**
 * The conversation over `input` and `output`: `onHello({language, elevated})` once at the start, `onMessage` for
 * every other message except answers, and `onLost()` once when the window is gone or broke the protocol.
 */
const createChannel = (options) => new Channel(options);

module.exports = { createChannel };
