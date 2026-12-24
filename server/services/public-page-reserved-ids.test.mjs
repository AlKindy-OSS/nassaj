/**
 * T-1804 — حارسُ الأسماء المحجوزة.
 *
 * كلُّ مسارٍ جذريّ يملكه موجّهُ الواجهة (`src/App.tsx`) لا يجوز أن يأخذه موقعٌ
 * منشور. والحارسُ يقرأ الملفّ نفسه لا نسخةً منه: مسارٌ جذريّ جديد يُضاف غداً
 * يُسقط هذا الاختبار، بدل أن يُكتشف بموقعٍ نُشر ثمّ لم يُخدَم أبداً.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import ts from 'typescript';

import { PUBLIC_SITE_ID, PUBLIC_SITE_RESERVED_IDS, isReservedPublicSiteId } from './public-page-manifest.mjs';

/** Read the callback literal without loading browser-only authentication code. */
function oidcReturnPath() {
  const source = readFileSync(new URL('../../src/components/auth/oidc.ts', import.meta.url), 'utf8');
  const match = source.match(/^export const OIDC_RETURN_PATH = (['"])(\/[^'"]+)\1;/m);
  assert.ok(match, 'Cannot resolve OIDC_RETURN_PATH');
  return match[2];
}

/** Unsupported expressions must fail the check instead of silently skipping a route. */
function routePath(initializer) {
  const value = initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer;
  if (value && ts.isStringLiteral(value)) return value.text;
  if (value && ts.isIdentifier(value) && value.text === 'OIDC_RETURN_PATH') return oidcReturnPath();
  assert.fail('Unknown Route path expression');
}

/** Collect JSX routes only, ignoring stale examples in comments. */
function clientRootRoutes(source) {
  const file = ts.createSourceFile('App.tsx', source, ts.ScriptTarget.Latest, true);
  const segments = new Set();
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText() === 'path' && node.parent.parent.tagName.getText() === 'Route') {
      const first = routePath(node.initializer).replace(/^\//, '').split('/')[0];
      if (first && first !== '*' && !first.startsWith(':')) segments.add(first);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...segments];
}

test('unresolved route expressions cannot bypass the reservation check', () => {
  assert.throws(() => clientRootRoutes('<Route path={OTHER_PATH} />'), /Unknown Route path expression/);
});

test('every client root route is a reserved publication id', () => {
  const routes = clientRootRoutes(readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8'));
  assert.ok(routes.length >= 5, `القراءة فشلت أو الموجّه تغيّر شكله: ${routes.join(',')}`);
  // B-1469: AppContent handles these two roots inside the wildcard route.
  for (const route of [...routes, 'session', 'scheduled']) {
    assert.ok(isReservedPublicSiteId(route), `المسار الجذري "${route}" غير محجوز`);
  }
});

test('every reserved name is either a real slug or too short to ever be one', () => {
  // اسمٌ محجوزٌ لا يطابق نحو المعرّف حجزٌ لا أثر له. والاستثناء الوحيد المقبول
  // أن يكون أقصرَ من الحدّ الأدنى (`ws`، `sw`) فيستحيل طلبُه أصلاً — فيبقى في
  // القائمة توثيقاً لا حراسة.
  for (const reserved of PUBLIC_SITE_RESERVED_IDS) {
    if (reserved.length < 3) continue;
    assert.match(reserved, PUBLIC_SITE_ID, reserved);
  }
  for (const short of [...PUBLIC_SITE_RESERVED_IDS].filter((id) => id.length < 3)) {
    assert.doesNotMatch(short, PUBLIC_SITE_ID, `${short} صار طلبُه ممكناً فاحرسه فعلاً`);
  }
});

test('a non-string or unknown slug is not reserved', () => {
  for (const value of [null, undefined, 42, {}, 'uqud-sitedemo', 'SESSION']) {
    assert.equal(isReservedPublicSiteId(value), false, String(value));
  }
});
