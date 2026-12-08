/**
 * ADR-243 (T-2154) — the person-note bubble follows the active theme.
 *
 * `--session-note-*` used to be fixed AlKindy navy/gold hex, which clashed with
 * every other preset. They now derive from theme tokens, so this guard asserts
 * (1) no literal hex survives and (2) the derived colours still clear WCAG 2.2
 * AA on every preset × mode: label text ≥4.5:1 on the note surface (1.4.3) and
 * the margin rule ≥3:1 against both the surface and the page background (1.4.11).
 *
 * `color-mix(in oklab, A p%, B)` is reproduced here in OKLab so the measured
 * surface is the one the browser paints, not an approximation.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_CUSTOM_COLORS, PRESET_ORDER, applyThemePreset, type ThemePresetId } from './theme-presets';

type Rgb = [number, number, number];

const css = readFileSync(join(__dirname, '../index.css'), 'utf8');

/** The single-line `--session-note-*` declaration block for `:root` or `.dark`. */
function noteDecl(name: string, dark: boolean): string {
  const selector = dark ? '\\.dark' : ':root';
  const m = css.match(new RegExp(`^${selector} \\{[^}\\n]*${name}:\\s*([^;]+);`, 'm'));
  if (!m) throw new Error(`${name} not declared at top level for ${dark ? '.dark' : ':root'}`);
  return m[1].trim();
}

/** Base-layer HSL value of a theme token, for the `default` preset (no inline tokens). */
function baseToken(name: string, dark: boolean): string {
  const start = css.indexOf(dark ? '  .dark {' : '  :root {', css.indexOf('@layer base'));
  const scope = css.slice(start, css.indexOf('\n  }', start));
  const m = scope.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (!m) throw new Error(`${name} missing from base layer`);
  return m[1].trim();
}

function hslToRgb(token: string): Rgb {
  const m = token.match(/^(-?[\d.]+)\s+(-?[\d.]+)%\s+(-?[\d.]+)%$/);
  if (!m) throw new Error(`not an HSL token: "${token}"`);
  const [h, s, l] = [((+m[1] % 360) + 360) % 360, +m[2] / 100, +m[3] / 100];
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4)];
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function rgbToOklab([r, g, b]: Rgb): Rgb {
  const [lr, lg, lb] = [r, g, b].map(toLinear);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToRgb([L, A, B]: Rgb): Rgb {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const lin: Rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return lin.map((c) => Math.min(1, Math.max(0, toGamma(c)))) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** Resolves one declaration (`hsl(var(--x))` or a two-stop oklab color-mix) against the live tokens. */
function resolve(decl: string, read: (token: string) => string): Rgb {
  const single = decl.match(/^hsl\(var\((--[\w-]+)\)\)$/);
  if (single) return hslToRgb(read(single[1]));
  const mix = decl.match(/^color-mix\(in oklab, hsl\(var\((--[\w-]+)\)\) ([\d.]+)%, hsl\(var\((--[\w-]+)\)\)\)$/);
  if (!mix) throw new Error(`unsupported note declaration: ${decl}`);
  const p = +mix[2] / 100;
  const a = rgbToOklab(hslToRgb(read(mix[1])));
  const b = rgbToOklab(hslToRgb(read(mix[3])));
  return oklabToRgb(a.map((v, i) => v * p + b[i] * (1 - p)) as Rgb);
}

const NOTE_TOKENS = ['--session-note-accent', '--session-note-surface', '--session-note-rule'] as const;
const PRESETS: ThemePresetId[] = ['default', ...PRESET_ORDER];

describe('--session-note-* derive from the active theme', () => {
  for (const dark of [false, true]) {
    it(`${dark ? '.dark' : ':root'}: every note token references theme variables, no literal hex`, () => {
      for (const name of NOTE_TOKENS) {
        const decl = noteDecl(name, dark);
        expect(decl, name).toMatch(/var\(--/);
        expect(decl, name).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      }
    });
  }
});

describe('note bubble clears WCAG 2.2 AA on every preset and mode', () => {
  beforeEach(() => {
    document.documentElement.style.cssText = '';
  });

  for (const preset of PRESETS) {
    for (const dark of [false, true]) {
      it(`${preset} / ${dark ? 'dark' : 'light'}: text ≥4.5:1, rule ≥3:1`, () => {
        applyThemePreset({ preset, custom: DEFAULT_CUSTOM_COLORS }, dark);
        const style = document.documentElement.style;
        const read = (t: string) => style.getPropertyValue(t).trim() || baseToken(t, dark);
        const [accent, surface, rule] = NOTE_TOKENS.map((n) => resolve(noteDecl(n, dark), read));
        const page = hslToRgb(read('--background'));
        const ratios = {
          text: contrast(accent, surface),
          ruleOnSurface: contrast(rule, surface),
          ruleOnPage: contrast(rule, page),
        };
        const label = `${preset}/${dark ? 'dark' : 'light'} ${JSON.stringify(ratios)}`;
        expect(ratios.text, label).toBeGreaterThanOrEqual(4.5);
        expect(ratios.ruleOnSurface, label).toBeGreaterThanOrEqual(3);
        expect(ratios.ruleOnPage, label).toBeGreaterThanOrEqual(3);
      });
    }
  }
});
