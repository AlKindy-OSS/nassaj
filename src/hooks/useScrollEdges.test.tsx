/**
 * useScrollEdges — tells which inline edges of a horizontal scroller hide content,
 * so the composer tools row can fade only the edge that actually has more to scroll.
 *
 * RTL scrollers report scrollLeft from 0 (inline-start, the right edge) down to
 * -(scrollWidth - clientWidth); LTR from 0 up. Both must map onto start/end.
 *
 * Run: NODE_ENV=test npx vitest run src/hooks/useScrollEdges.test.tsx
 */
import { useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useScrollEdges } from './useScrollEdges';

type Metrics = { scrollWidth: number; clientWidth: number; scrollLeft: number };

function Probe({ dir, onEdges }: { dir: 'rtl' | 'ltr'; onEdges: (e: { start: boolean; end: boolean }) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  onEdges(useScrollEdges(ref));
  return <div ref={ref} dir={dir} data-testid="row" />;
}

function setup(dir: 'rtl' | 'ltr', metrics: Metrics) {
  let edges = { start: false, end: false };
  const view = render(<Probe dir={dir} onEdges={(e) => { edges = e; }} />);
  const row = view.getByTestId('row');
  const m = { ...metrics };
  Object.defineProperty(row, 'scrollWidth', { get: () => m.scrollWidth });
  Object.defineProperty(row, 'clientWidth', { get: () => m.clientWidth });
  Object.defineProperty(row, 'scrollLeft', { get: () => m.scrollLeft });
  const scrollTo = (left: number) => act(() => { m.scrollLeft = left; row.dispatchEvent(new Event('scroll')); });
  act(() => { window.dispatchEvent(new Event('resize')); });
  return { scrollTo, edges: () => edges };
}

afterEach(cleanup);

describe('useScrollEdges', () => {
  it('reports no hidden edge when the row fits', () => {
    const { edges } = setup('rtl', { scrollWidth: 300, clientWidth: 300, scrollLeft: 0 });
    expect(edges()).toEqual({ start: false, end: false });
  });

  it('RTL: at rest only the inline-end (left) edge hides controls; scrolled fully, only the start', () => {
    const { edges, scrollTo } = setup('rtl', { scrollWidth: 500, clientWidth: 300, scrollLeft: 0 });
    expect(edges()).toEqual({ start: false, end: true });
    scrollTo(-100);
    expect(edges()).toEqual({ start: true, end: true });
    scrollTo(-200);
    expect(edges()).toEqual({ start: true, end: false });
  });

  it('LTR: positive scrollLeft maps the same way', () => {
    const { edges, scrollTo } = setup('ltr', { scrollWidth: 500, clientWidth: 300, scrollLeft: 0 });
    expect(edges()).toEqual({ start: false, end: true });
    scrollTo(200);
    expect(edges()).toEqual({ start: true, end: false });
  });

  it('ignores sub-pixel remainders at either end', () => {
    const { edges, scrollTo } = setup('rtl', { scrollWidth: 500.4, clientWidth: 300, scrollLeft: -0.4 });
    expect(edges()).toEqual({ start: false, end: true });
    scrollTo(-199.8);
    expect(edges()).toEqual({ start: true, end: false });
  });
});
