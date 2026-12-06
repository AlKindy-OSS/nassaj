import { describe, expect, it } from 'vitest';

import { classifyToolResult } from './toolResultClassification';

const LISTING = 'your nassaj sessions ...\n - nassaj:abc — t';
const RELAY = `PreToolUse:ListAgents hook error: SUCCESS (not an error): ${LISTING}`;
const EXIT_OUTPUT = 'social-studies-solution-saf6-fsl1: ...';
const EXIT = `Exit code 1\n${EXIT_OUTPUT}`;

const err = (content: unknown) => classifyToolResult(content, true);

describe('classifyToolResult: relay-success (B-1857)', () => {
  it('reclassifies the exact peer-relay listing, stripping prefix and marker', () => {
    expect(err(RELAY)).toEqual({ kind: 'relay-success', content: LISTING, isError: false });
  });

  it('accepts the bare marker, leading whitespace and any tool name', () => {
    expect(err(`SUCCESS (not an error): ${LISTING}`).content).toBe(LISTING);
    expect(err('\n  PreToolUse:mcp__x__send hook error:  SUCCESS (not an error): ok').content).toBe('ok');
  });

  it('unwraps [...] and <tool_use_error> wrappers around either part', () => {
    expect(err('[PreToolUse:SendMessage hook error: SUCCESS (not an error): queued]').content).toBe('queued');
    expect(err('PreToolUse:SendMessage hook error: [SUCCESS (not an error): queued]').content).toBe('queued');
    expect(err('<tool_use_error>SUCCESS (not an error): held</tool_use_error>').content).toBe('held');
  });

  it('keeps a trailing bracket that has no opener', () => {
    expect(err('SUCCESS (not an error): list [a]').content).toBe('list [a]');
  });

  it('reads text blocks from array content', () => {
    const blocks = [{ type: 'text', text: 'SUCCESS (not an error): a' }, { type: 'text', text: 'b' }];
    expect(err(blocks)).toEqual({ kind: 'relay-success', content: 'a\nb', isError: false });
  });
});

describe('classifyToolResult: nonzero-exit-with-output (B-1857)', () => {
  it('reclassifies the exact Bash pipeline result, keeping the output and the code', () => {
    expect(err(EXIT)).toEqual({
      kind: 'nonzero-exit-with-output', content: EXIT_OUTPUT, isError: false, exitCode: 1,
    });
  });

  it('keeps multi-line output and any exit code', () => {
    expect(err('Exit code 127\na\n\nb\n')).toMatchObject({ content: 'a\n\nb', exitCode: 127 });
    expect(err('<tool_use_error>Exit code 2\nout</tool_use_error>')).toMatchObject({ content: 'out', exitCode: 2 });
  });

  it('a bare exit code with no or blank output stays an error', () => {
    expect(err('Exit code 1').kind).toBe('error');
    expect(err('Exit code 1\n').kind).toBe('error');
    expect(err('Exit code 1\n   \n\t').kind).toBe('error');
  });
});

describe('classifyToolResult: failure signatures keep an exit code red (B-1857)', () => {
  it('a real failure with a non-zero exit stays an error', () => {
    const content = "Exit code 1\n/bin/bash: line 16: fuser: command not found\n403\n"
      + 'node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\n\n'
      + 'page.waitForSelector: Timeout 30000ms exceeded.\nCall log:\n'
      + "  - waiting for locator('#relay') to be visible\n\nNode.js v24.18.1";
    expect(err(content)).toEqual({ kind: 'error', content, isError: true });
  });

  it('plain data output stays neutral with its badge', () => {
    expect(err('Exit code 2\nvite.config.js')).toEqual({
      kind: 'nonzero-exit-with-output', content: 'vite.config.js', isError: false, exitCode: 2,
    });
    const data = 'social-studies-solution-saf6-fsl1: حل الوحدة الاولى التاريخ|...';
    expect(err(`Exit code 1\n${data}`)).toEqual({
      kind: 'nonzero-exit-with-output', content: data, isError: false, exitCode: 1,
    });
  });

  it('"error" inside a file name or path is data, not a failure', () => {
    for (const out of ['src/errorBoundary.tsx', 'src/ErrorBoundary.tsx:12: export', 'errors.log', 'no-errors-found']) {
      expect(err(`Exit code 1\n${out}`).kind).toBe('nonzero-exit-with-output');
    }
  });

  it('each signature family keeps the result red', () => {
    for (const out of [
      'ls: cannot access x: No such file or directory', 'bash: ./x: Permission denied',
      'Traceback (most recent call last):\n  File "a.py"', 'Uncaught ReferenceError: x',
      'TypeError: x is undefined', 'Error: boom', 'src/a.ts:1: error: bad', 'npm ERR! code 1',
      'FATAL: db down', 'fatal: not a git repository', 'java.lang.IllegalStateException: x',
      'Segmentation fault (core dumped)', 'panic: runtime error', 'Killed',
      ' FAIL  src/a.test.ts', 'Tests  3 failed | 2 passed (5)', '✗ case one', '✖ 2 problems',
      'Timeout of 2000ms exceeded',
    ]) {
      expect(err(`Exit code 1\n${out}`).kind, out).toBe('error');
    }
  });
});

describe('classifyToolResult: error and ok (B-1857)', () => {
  it('genuine errors, refusals, denials and spoofed markers stay errors untouched', () => {
    for (const content of [
      'PreToolUse:SendMessage hook error: nassaj refused: unknown session',
      'Command failed: SUCCESS (not an error): spoof later in text',
      'success (not an error): wrong case',
      'User denied tool use',
      'Error: Exit code 1\nout',
      '', null, undefined, 42, { text: 'SUCCESS (not an error): x' }, [], [{ type: 'image' }],
    ]) {
      expect(err(content)).toEqual({ kind: 'error', content, isError: true });
    }
  });

  it('a non-error result passes through untouched, even with a marker', () => {
    expect(classifyToolResult(RELAY, false)).toEqual({ kind: 'ok', content: RELAY, isError: false });
    expect(classifyToolResult(EXIT, false)).toEqual({ kind: 'ok', content: EXIT, isError: false });
  });
});
