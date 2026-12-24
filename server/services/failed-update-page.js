/**
 * ADR-283 §3.6: the page a browser gets while the update gate is MANUAL after a
 * failed update, instead of raw JSON. The site is down at that moment, so the page
 * is self-contained: no script, no external resource, no server path. Everything
 * but a page navigation keeps the JSON answer it always had.
 *
 * No imports: bootstrap serves it when a release may be unable to load anything.
 */

const DOCTOR_COMMAND = 'npm run doctor -- --reopen-gate';

const HEADERS = Object.freeze({
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '30',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
});

const COPY = Object.freeze({
    ar: {
        title: 'توقّف نسّاج بعد تحديث لم يكتمل',
        release: (version) => (version ? `الإصدار <bdi>${version}</bdi>` : 'الإصدار الجديد'),
        happened: {
            started: (release) => `لم يستطع ${release} إكمال التشغيل على هذا الجهاز. وكان قد بدأ يغيّر قاعدة البيانات، فلم يرجع نسّاج إلى الإصدار السابق وحده.`,
            unknown: (release) => `لم يستطع ${release} إكمال التشغيل على هذا الجهاز. ولم يتأكد نسّاج هل بدأ يغيّر قاعدة البيانات، فلم يرجع إلى الإصدار السابق وحده.`,
            untouched: (release) => `توقّف التحديث إلى ${release} قبل أن يكتمل، ولم يغيّر شيئًا في قاعدة البيانات.`,
        },
        data: 'لم يستبدل نسّاج بياناتك بنسخة أقدم.',
        copyKept: 'والنسخة التي حفظها قبل التحديث ما زالت موجودة.',
        next: 'ماذا تفعل؟',
        restart: 'أعد تشغيل خدمة نسّاج على الجهاز، وسيحاول الرجوع إلى الإصدار السابق وحده.',
        ifStill: 'إن بقيت هذه الصفحة، فافتح طرفية في مجلد نسّاج وشغّل الأمر الآتي. هو يعرض الحال ولا يغيّر شيئًا.',
        keep: 'لا تحذف ملفات نسّاج، ولا تثبّته من جديد.',
        doctor: 'افتح طرفية في مجلد نسّاج وشغّل الأمر الآتي. هو يعرض الحال ولا يغيّر شيئًا.',
        send: 'أرسل ما يظهر إلى من يتولّى صيانة نسّاج، ومعه رقم الإصدار أعلاه.',
        reload: 'تُحدَّث هذه الصفحة وحدها كل نصف دقيقة.',
    },
    en: {
        title: 'Nassaj stopped after an update that did not finish',
        release: (version) => (version ? `Version <bdi>${version}</bdi>` : 'The new version'),
        happened: {
            started: (release) => `${release} could not finish starting on this device. It had already begun changing the database, so Nassaj did not go back to the previous version by itself.`,
            unknown: (release) => `${release} could not finish starting on this device. Nassaj could not tell whether it had begun changing the database, so it did not go back to the previous version by itself.`,
            untouched: (release) => `${release} was not fully installed, and it changed nothing in the database.`,
        },
        data: 'Nassaj did not replace your data with an older copy.',
        copyKept: 'The copy it saved before the update is still there.',
        next: 'What to do',
        restart: 'Restart the Nassaj service on the device. It will try to go back to the previous version by itself.',
        ifStill: 'If this page stays, open a terminal in the Nassaj folder and run this command. It shows the state and changes nothing.',
        keep: 'Do not delete Nassaj files, and do not install it again.',
        doctor: 'Open a terminal in the Nassaj folder and run this command. It shows the state and changes nothing.',
        send: 'Send what it prints to whoever maintains Nassaj, with the version number above.',
        reload: 'This page reloads by itself every half minute.',
    },
});

// Colours follow the app's own light and dark tokens (src/index.css).
const STYLE = `
:root{color-scheme:light dark;--bg:hsl(0 0% 100%);--fg:hsl(222.2 84% 4.9%);--muted:hsl(215.4 16.3% 42%);--line:hsl(214.3 31.8% 91.4%);--code:hsl(210 40% 96.1%)}
@media (prefers-color-scheme:dark){:root{--bg:hsl(222.2 84% 4.9%);--fg:hsl(210 40% 98%);--muted:hsl(215 20.2% 65.1%);--line:hsl(217.2 32.6% 17.5%);--code:hsl(217.2 32.6% 17.5%)}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:1rem/1.75 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans Arabic","Helvetica Neue",Arial,sans-serif}
main{max-inline-size:40rem;margin-inline:auto;padding:3rem 1.25rem}
section+section{margin-block-start:2.5rem;padding-block-start:2.5rem;border-block-start:1px solid var(--line)}
h1,h2{line-height:1.4;margin:0 0 .75rem;font-size:1.375rem;font-weight:600}
h3{margin:1.5rem 0 .5rem;font-size:1rem;font-weight:600}
p{margin:0 0 .75rem}
ol{margin:0;padding-inline-start:1.5rem}
li{margin-block-end:.75rem}
code{display:block;direction:ltr;text-align:left;margin-block-start:.5rem;padding:.625rem .75rem;border-radius:.375rem;background:var(--code);font:.875rem/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-x:auto;white-space:nowrap}
.note{color:var(--muted);font-size:.875rem;margin-block-start:1.25rem}`;

function section(language, direction, heading, facts) {
    const copy = COPY[language];
    const command = `<code>${DOCTOR_COMMAND}</code>`;
    const steps = facts.restartReturns
        ? [copy.restart, `${copy.ifStill}${command}`, copy.send]
        : [copy.keep, `${copy.doctor}${command}`, copy.send];
    const kept = facts.database === 'untouched' ? '' : ` ${copy.copyKept}`;
    return `<section lang="${language}" dir="${direction}">
<${heading}>${copy.title}</${heading}>
<p>${copy.happened[facts.database](copy.release(facts.version))}</p>
<p>${copy.data}${kept}</p>
<h3>${copy.next}</h3>
<ol>${steps.map((step) => `<li>${step}</li>`).join('')}</ol>
<p class="note">${copy.reload}</p>
</section>`;
}

/**
 * Render the page, Arabic then English.
 * @param {{version: string|null, database: 'started'|'untouched'|'unknown', restartReturns: boolean}} facts
 *   From the gate's `readFailedUpdate()`; `version` is checked again here because it lands in HTML.
 * @returns {string}
 */
export function renderFailedUpdatePage(facts) {
    const safe = { restartReturns: facts.restartReturns === true,
        database: Object.hasOwn(COPY.ar.happened, facts.database) ? facts.database : 'unknown',
        version: /^\d{1,6}(?:\.\d{1,6}){3}$/.test(facts.version || '') ? facts.version : null };
    return `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<meta http-equiv="refresh" content="30"><title>${COPY.ar.title}</title><style>${STYLE}</style></head>
<body><main>${section('ar', 'rtl', 'h1', safe)}
${section('en', 'ltr', 'h2', safe)}</main></body></html>`;
}

/** A person opening a page: a GET that asks for HTML, outside the API and the health probe. */
function isPageNavigation(req) {
    const pathname = (req.originalUrl || req.url || '').split('?')[0];
    return req.method === 'GET' && String(req.headers?.accept || '').includes('text/html')
        && pathname !== '/health' && !/^\/api(?:\/|$)/.test(pathname);
}

/**
 * Answer a page navigation with the page when a failed update left the gate MANUAL.
 * @param {() => object|null} readFailedUpdate The gate's `readFailedUpdate`; a throw means no page.
 * @returns {boolean} false when nothing was sent and the caller must send its JSON
 */
export function sendFailedUpdatePage(req, res, readFailedUpdate) {
    if (!isPageNavigation(req)) return false;
    let facts = null;
    try { facts = readFailedUpdate?.() ?? null; } catch { return false; }
    if (!facts) return false;
    res.writeHead(503, HEADERS);
    res.end(renderFailedUpdatePage(facts));
    return true;
}
