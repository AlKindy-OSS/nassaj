/**
 * B-2038 Stage 1, guard G2: the composer descriptor derives its matrix fields
 * from `shared/harness-capabilities.contract.ts` and changes no value.
 *
 * - The snapshot (`providerCapabilities.matrix.snapshot.json`) was captured from
 *   the descriptor BEFORE the matrix existed; every value must stay equal.
 * - Each matrix field (attachments, permission modes, progress, shared writing)
 *   equals the matrix cell of that provider, for body ids and run-id overlays.
 * - The descriptor file holds no literal for a matrix field any more (AST).
 *
 * RUNNER: vitest (`npm run test:client`).
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  HARNESS_CAPABILITIES,
  RUN_ID_CAPABILITY_OVERLAYS,
  declaredCapabilitiesOf,
} from '../../../../shared/harness-capabilities.contract';

import snapshot from './providerCapabilities.matrix.snapshot.json';
import {
  PROVIDER_UI_CAPABILITIES,
  getProgressCapability,
  getProviderCapabilities,
  getSharedWritingSupport,
} from './providerCapabilities';

type SnapshotEntry = { capabilities?: unknown; progress?: unknown; sharedWriting: unknown };
const SNAPSHOT = snapshot as Record<string, SnapshotEntry>;

function idOf(key: string): string | null {
  if (key === '<null>') return null;
  return key === '<empty>' ? '' : key;
}

describe('provider descriptor: no behaviour change (snapshot taken before the matrix)', () => {
  it.each(Object.keys(SNAPSHOT))('%s keeps every derived value', (key) => {
    const id = idOf(key);
    const expected = SNAPSHOT[key];
    // `toString` has no capabilities entry: the descriptor lookup returns the
    // inherited function there (pre-existing; JSON cannot hold it), unchanged here.
    if ('capabilities' in expected) expect(getProviderCapabilities(id)).toEqual(expected.capabilities);
    else expect(typeof getProviderCapabilities(id)).toBe('function');
    expect(getSharedWritingSupport(id)).toBe(expected.sharedWriting);
    if (id !== null) expect(getProgressCapability(id)).toEqual(expected.progress);
  });
});

describe('G2: descriptor cells equal the matrix', () => {
  const ids = Object.keys(PROVIDER_UI_CAPABILITIES);

  it('every descriptor id resolves to a matrix cell', () => {
    for (const id of ids) expect(declaredCapabilitiesOf(id), id).not.toBeNull();
  });

  it.each(ids)('%s reads attachments, modes, progress and shared writing from the matrix', (id) => {
    const cell = declaredCapabilitiesOf(id)!;
    const descriptor = getProviderCapabilities(id);
    expect(descriptor.command).toEqual({ supportsImages: cell.input.images, supportsFiles: cell.input.files });
    expect(descriptor.permissions.modes).toEqual([...cell.permissionModes]);
    expect(descriptor.progress).toEqual(cell.progress);
    expect(getSharedWritingSupport(id)).toBe(cell.sharedWriting);
  });

  it('progress and shared writing cover every body and overlay id', () => {
    for (const id of [...Object.keys(HARNESS_CAPABILITIES), ...Object.keys(RUN_ID_CAPABILITY_OVERLAYS)]) {
      const cell = declaredCapabilitiesOf(id)!;
      expect(getProgressCapability(id), id).toEqual(cell.progress);
      expect(getSharedWritingSupport(id), id).toBe(cell.sharedWriting);
    }
  });
});

/** Property names whose value must come from the matrix, never a literal in the descriptor. */
const MATRIX_FIELDS = new Set(['supportsImages', 'supportsFiles', 'modes', 'plan', 'subagents']);

describe('G2: the descriptor file holds no literal for a matrix field', () => {
  it('no object literal assigns a literal to a matrix field, and no harness-id set remains', () => {
    const file = path.resolve(process.cwd(), 'src/components/chat/constants/providerCapabilities.ts');
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const offenders: string[] = [];
    const isLiteral = (node: ts.Node): boolean => node.kind === ts.SyntaxKind.TrueKeyword
      || node.kind === ts.SyntaxKind.FalseKeyword || ts.isStringLiteral(node)
      || (ts.isArrayLiteralExpression(node) && node.elements.some(ts.isStringLiteral));
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && MATRIX_FIELDS.has(node.name.text)
        && isLiteral(node.initializer)) {
        // `modes` of the effort selector is a UI-only list (effort ids), not permission modes.
        const owner = node.parent.parent;
        const ownerName = ts.isPropertyAssignment(owner) && ts.isIdentifier(owner.name) ? owner.name.text : '';
        if (!(node.name.text === 'modes' && ownerName === 'effort')) {
          offenders.push(`${node.name.text}@${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Set') {
        offenders.push(`new Set@${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    // The unknown-provider fallback keeps its fail-closed literals on purpose.
    const fallback = /function safeFallbackCapabilities[\s\S]*?\n}\n/.exec(source.text)?.[0] ?? '';
    const fallbackStart = source.getLineAndCharacterOfPosition(source.text.indexOf(fallback)).line + 1;
    const fallbackEnd = fallbackStart + fallback.split('\n').length;
    const outsideFallback = offenders.filter((entry) => {
      const line = Number(entry.split('@')[1]);
      return line < fallbackStart || line > fallbackEnd;
    });
    expect(outsideFallback).toEqual([]);
  });
});
