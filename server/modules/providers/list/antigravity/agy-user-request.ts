import { DOCUMENT_SHARING_TAG } from '../../../../../shared/documentSharingInstructions.js';
import { NASSAJ_INJECTED_PROMPT_TAGS } from '../../../../../shared/injectedPromptTags.js';

import { stripTaggedBlocks, taggedText } from './agy-tagged-text.js';

/** Tags that can open a prompt Nassaj sends; the instructions or the coordination block came first in older versions. */
const PREFIX_TAGS = [...NASSAJ_INJECTED_PROMPT_TAGS, 'instructions'];

/** The prompt prefix plus the blocks agy itself adds. */
const INJECTED_USER_INPUT_TAGS = [
  ...PREFIX_TAGS,
  'ADDITIONAL_METADATA',
  'USER_SETTINGS_CHANGE',
  'SYSTEM_MESSAGE',
];

/** agy's own wrapper around the prompt it was given. */
const REQUEST_TAG = 'USER_REQUEST';

/** What agy writes in place of the middle of a long USER_INPUT in transcript.jsonl. */
const TRUNCATION_MARKER = /\n<truncated \d+ bytes>\n/;

/** A closing tag on its own line, as the prompt builders write one. */
const BLOCK_CLOSER = new RegExp(`(?<=\\n)</(${INJECTED_USER_INPUT_TAGS.join('|')})>(?=\\n\\n|$)`, 'g');

/** True when `text` opens an injected block, or is the cut-off start of one. */
function startsInjectedBlock(text: string): boolean {
  return INJECTED_USER_INPUT_TAGS.some((tag) => {
    const opener = `<${tag}>`;
    return text.startsWith(opener) || opener.startsWith(text);
  });
}

/** The cut end of a closing tag at the start of the kept tail, with nothing after it but a blank line. */
function closerRemainder(tail: string): string | null {
  const [firstLine] = tail.split('\n\n', 1);
  return firstLine && INJECTED_USER_INPUT_TAGS.some((tag) => `</${tag}>`.endsWith(firstLine)) ? firstLine : null;
}

/** The kept tail after the rest of a block whose opener agy cut away; null when it holds no such rest. */
function afterCutBlock(tail: string): string | null {
  const remainder = closerRemainder(tail);
  if (remainder) return tail.slice(remainder.length);
  const firstOpener = new Map<string, number>();
  for (const match of tail.matchAll(BLOCK_CLOSER)) {
    const tag = match[1];
    const opener = firstOpener.get(tag) ?? tail.indexOf(`<${tag}>\n`);
    firstOpener.set(tag, opener);
    if (opener === -1 || opener > match.index) {
      return tail.slice(match.index + match[0].length);
    }
  }
  return null;
}

/** A USER_INPUT step; `truncated_fields` names what agy cut and nothing restored. */
export type AgyUserInput = { content?: unknown; truncated_fields?: unknown };

export type AgyUserRequest = {
  text: string;
  /** True when agy cut away the beginning of what the member typed. */
  startLost: boolean;
};

function isContentCut(step: AgyUserInput): boolean {
  return Array.isArray(step.truncated_fields) && step.truncated_fields.includes('content');
}

/** The text agy wrapped, or the raw content when the wrapper is missing. */
export function agyPromptOf(content: string): string {
  return taggedText(content, REQUEST_TAG) ?? content;
}

/**
 * B-2131: agy keeps only the head and tail of a long prompt, so injected blocks
 * lose their openers or closers and no paired match can remove them. Acts only
 * on a prompt that starts with Nassaj's sharing block and was cut inside the
 * injected part; a cut inside the member's own message is left as written.
 */
function dropTruncatedInjection(text: string): AgyUserRequest {
  const untouched = { text, startLost: false };
  if (!text.startsWith(`<${DOCUMENT_SHARING_TAG}>\n`)) return untouched;
  const marker = TRUNCATION_MARKER.exec(text);
  if (!marker) return untouched;
  const headLeft = stripTaggedBlocks(text.slice(0, marker.index), INJECTED_USER_INPUT_TAGS).trim();
  if (headLeft && !startsInjectedBlock(headLeft)) return untouched;
  const tail = text.slice(marker.index + marker[0].length);
  const afterBlock = afterCutBlock(tail);
  if (afterBlock !== null) return { text: afterBlock, startLost: false };
  // A tail that opens with a whole block was cut between two blocks, before the typed text.
  return { text: tail, startLost: !startsInjectedBlock(tail.trimStart()) };
}

/**
 * The user-authored text of a USER_INPUT step.
 *
 * agy wraps the actual prompt in `<USER_REQUEST>...</USER_REQUEST>` and appends
 * environment metadata blocks after it. If the markers are missing we fall back
 * to the raw content so we never drop a user turn just because the wrapper drifts.
 *
 * Blocks injected by Nassaj and agy are stripped because the human did not type
 * them. A block is removed only as an opener/closer pair (or as the remains of
 * agy's truncation), so a tag name written in prose stays.
 */
export function readAgyUserRequest(step: AgyUserInput): AgyUserRequest {
  if (typeof step.content !== 'string') return { text: '', startLost: false };
  const body = agyPromptOf(step.content);
  const { text, startLost } = isContentCut(step) ? dropTruncatedInjection(body) : { text: body, startLost: false };
  return { text: stripTaggedBlocks(text, INJECTED_USER_INPUT_TAGS).trim(), startLost };
}

/** {@link readAgyUserRequest}, text only. */
export function extractAgyUserRequest(step: AgyUserInput): string {
  return readAgyUserRequest(step).text;
}

/**
 * True when a USER_INPUT step shows that Nassaj already sent its project
 * instructions. The tag counts only behind a prefix Nassaj wrote, never in the
 * member's own words. When agy cut the text and no whole copy exists, the
 * sharing block at its start answers: Nassaj sends that block with every
 * prompt, and the instructions with the first of them.
 */
export function promptCarriesInstructions(step: AgyUserInput): boolean {
  if (typeof step.content !== 'string') return false;
  // A cut can also take the wrapper's closing tag, so only its opener is relied on here.
  const wrapper = `<${REQUEST_TAG}>`;
  const content = step.content.trimStart();
  const body = content.startsWith(wrapper) ? content.slice(wrapper.length).trimStart() : content;
  if (isContentCut(step) && body.startsWith(`<${DOCUMENT_SHARING_TAG}>\n`)) return true;
  return PREFIX_TAGS.some((tag) => body.startsWith(`<${tag}>\n`)) && body.includes('<instructions>');
}

const MARKUP = new RegExp(`<(?=\\s*/?\\s*(?:${[REQUEST_TAG, ...INJECTED_USER_INPUT_TAGS].join('|')})\\b)`, 'gi');

/** Another session's text with this markup disarmed, so it cannot end the request around it or pass for a system block. */
export function escapeAgyMarkup(text: string): string {
  return text.replace(MARKUP, '&lt;');
}
