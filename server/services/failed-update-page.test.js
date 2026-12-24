/** ADR-283 §3.6: a browser gets a readable page after a failed update; every other client keeps its JSON. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { renderFailedUpdatePage, sendFailedUpdatePage } from './failed-update-page.js';

const FACTS = { version: '2.5.0.1', database: 'started', restartReturns: false };
const HTML = 'text/html,application/xhtml+xml,*/*;q=0.8';

function request(options, read = () => FACTS) {
    const sent = {};
    const res = { writeHead: (status, headers) => Object.assign(sent, { status, headers }), end: (body) => { sent.body = body; } };
    return { answered: sendFailedUpdatePage({ method: 'GET', url: '/', headers: { accept: HTML }, ...options }, res, read), ...sent };
}

test('the page names the version, the state of the data and what to do, in Arabic and English', () => {
    const { answered, status, headers, body } = request({ url: '/project/1?tab=chat' });
    assert.deepEqual([answered, status, headers['cache-control']], [true, 503, 'no-store']);
    assert.match(headers['content-type'], /^text\/html/);
    assert.equal(body.split('2.5.0.1').length - 1, 2, 'the version is named once per language');
    for (const text of ['لم يستبدل نسّاج بياناتك', 'ماذا تفعل؟', 'did not replace your data', 'already begun changing the database', 'What to do']) {
        assert.ok(body.includes(text), text);
    }
    assert.match(body, /<html lang="ar" dir="rtl">[\s\S]*<section lang="en" dir="ltr">/);
});

test('each state says only what is known', () => {
    const page = (facts) => renderFailedUpdatePage({ ...FACTS, ...facts });
    assert.match(page({ database: 'unknown' }), /could not tell whether it had begun changing/);
    const untouched = page({ database: 'untouched', restartReturns: true });
    assert.match(untouched, /changed nothing in the database/);
    assert.match(untouched, /Restart the Nassaj service/);
    assert.doesNotMatch(untouched, /saved before the update/, 'an untouched database promises no saved copy');
    assert.doesNotMatch(page({}), /Restart the Nassaj service/, 'a restart does not help once the migrations began');
    assert.match(page({ version: null }), /The new version could not/);
});

test('no script, no external resource, no server path, and an untrusted version is dropped', () => {
    const { body, headers } = request({}, () => ({ ...FACTS, version: '<img src=x>', database: '__proto__' }));
    assert.doesNotMatch(body, /<img|<script|<link|https?:|src=|url\(|\/home\/|\.git/);
    assert.match(headers['content-security-policy'], /default-src 'none'/);
});

test('API clients, probes, writes and an unreadable or healthy gate keep the JSON answer', () => {
    for (const options of [
        { headers: { accept: 'application/json' } }, { headers: { accept: '*/*' } }, { headers: {} }, { url: '/health' },
        { url: '/api/projects' }, { url: '/api' }, { url: '/x', originalUrl: '/api/x' }, { method: 'POST' },
    ]) assert.equal(request(options).answered, false, JSON.stringify(options));
    assert.equal(request({}, () => null).answered, false);
    assert.equal(request({}, () => { throw new Error('update_journal_invalid'); }).answered, false);
    assert.equal(request({}, null).answered, false);
});
