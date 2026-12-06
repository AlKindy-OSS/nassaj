/**
 * B-1857: the one place that decides whether a tool result is rendered as an error.
 *
 * Engines flag some results `is_error` that are not failures:
 *  - `relay-success`: a PreToolUse hook answered the call by DENYING it and carrying the
 *    real result in the deny reason (nassaj peer-relay "Alternative 3" for
 *    ListAgents/SendMessage), e.g. `PreToolUse:ListAgents hook error: SUCCESS (not an
 *    error): your nassaj sessions …`. The `SUCCESS (not an error):` marker is the contract.
 *  - `nonzero-exit-with-output`: a shell command exited non-zero but printed output
 *    (`Exit code 1\n<output>`, e.g. a pipeline whose last `grep` matched nothing) that
 *    carries none of the FAILURE_SIGNATURES; with a signature it stays `error`.
 * Everything else flagged as an error stays `error`; unflagged results are `ok`.
 */

export type ToolResultKind = 'ok' | 'relay-success' | 'nonzero-exit-with-output' | 'error';

export interface ToolResultClassification {
  kind: ToolResultKind;
  /** Content to render: the original for `ok`/`error`, the cleaned text otherwise. */
  content: unknown;
  /** Whether the result is styled as an error. */
  isError: boolean;
  /** Exit code shown as a muted badge for `nonzero-exit-with-output`. */
  exitCode?: number;
}

const OPENER = String.raw`(\[|<tool_use_error>)?\s*`;
const RELAY_SUCCESS = new RegExp(
  String.raw`^\s*${OPENER}(?:PreToolUse:[^\s:]*\s+hook error:\s*)?${OPENER}`
  + String.raw`SUCCESS \(not an error\):[ \t]*([\s\S]*)$`,
);
const CLOSER: Record<string, string> = { '[': ']', '<tool_use_error>': '</tool_use_error>' };
const TOOL_USE_ERROR = /^<tool_use_error>([\s\S]*)<\/tool_use_error>$/;
const NONZERO_EXIT = /^Exit code (\d+)\n([\s\S]*)$/;

/**
 * Output that marks a non-zero exit as a real failure, so it stays `error` (red).
 * A HEURISTIC, not a parser: patterns are anchored to line starts or word boundaries so
 * ordinary data (e.g. `src/errorBoundary.tsx`) does not match; unknown failure output
 * with no signature still renders neutrally with its exit-code badge.
 */
const FAILURE_SIGNATURES: readonly RegExp[] = [
  /command not found/,
  /No such file or directory/,
  /Permission denied/,
  /Traceback \(most recent call last\)/,
  /\bUncaught\b/,
  /\btriggerUncaughtException\b/,
  /\b[A-Za-z]*(?:Error|Exception|error):/,
  /\bERR!/,
  /\bFATAL\b/,
  /^fatal:/m,
  /\bTimeout\b[^\n]*\bexceeded\b/,
  /Segmentation fault/,
  /^panic:/m,
  /^Killed\b/m,
  /^\s*FAIL\s/m,
  /\bTests?\s+\d+\s+failed\b/,
  /[✗✖]/,
];

function stripCloser(body: string, opener: string | undefined): string {
  const closer = opener ? CLOSER[opener] : undefined;
  return closer && body.endsWith(closer) ? body.slice(0, -closer.length).trimEnd() : body;
}

function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const texts = content.map((block) =>
    block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
      ? (block as { text: string }).text
      : null);
  return texts.every((text) => text !== null) ? texts.join('\n') : null;
}

function relaySuccess(text: string): ToolResultClassification | null {
  const match = RELAY_SUCCESS.exec(text);
  if (!match) return null;
  const content = stripCloser(stripCloser(match[3].trimEnd(), match[2]), match[1]);
  return { kind: 'relay-success', content, isError: false };
}

function nonzeroExit(text: string): ToolResultClassification | null {
  const unwrapped = TOOL_USE_ERROR.exec(text.trim())?.[1] ?? text;
  const match = NONZERO_EXIT.exec(unwrapped);
  const output = match?.[2].trimEnd() ?? '';
  if (!match || !output.trim()) return null;
  if (FAILURE_SIGNATURES.some((signature) => signature.test(output))) return null;
  return { kind: 'nonzero-exit-with-output', content: output, isError: false, exitCode: Number(match[1]) };
}

/** Classify a tool result for rendering; pure, never throws. */
export function classifyToolResult(content: unknown, isError: boolean): ToolResultClassification {
  if (!isError) return { kind: 'ok', content, isError: false };
  const text = contentText(content);
  const reclassified = text === null ? null : relaySuccess(text) ?? nonzeroExit(text);
  return reclassified ?? { kind: 'error', content, isError: true };
}
