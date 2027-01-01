// The rendered page runs its own scripts, so its frame is an opaque origin: it
// cannot reach Nassaj's DOM, storage or cookies. Never add allow-same-origin or
// allow-top-navigation*. Popups are withheld too: in Firefox a popup that leaves
// the sandbox can navigate the Nassaj tab through `opener.top`.
export const HTML_PREVIEW_SANDBOX = 'allow-scripts allow-forms';

const LINK_MESSAGE = 'nassaj-html-preview-link';
// Long enough that the second click of a double click never lands on a new address.
const CLICK_GUARD_MS = 500;

/**
 * Runs first inside the page. A link or form that would navigate the frame away
 * is stopped, and the link is reported to the window that owns the frame.
 * In-page anchors, script links, dialogs and events the page handled are left alone.
 * Without a website base, a relative link is reported as written, because some
 * browsers would resolve it against Nassaj's own address.
 */
export const FRAME_NAVIGATION_SCRIPT = `
addEventListener('click', function (event) {
  var link = event.target.closest && event.target.closest('a[href], area[href]');
  if (!link || event.defaultPrevented) return;
  var written = link.getAttribute('href');
  if (/^\\s*(#|javascript:)/i.test(written)) return;
  event.preventDefault();
  var base = document.querySelector('base');
  var resolves = (base && base.getAttribute('href') !== 'about:srcdoc') || /^\\s*[a-z][a-z0-9+.-]*:/i.test(written);
  parent.postMessage({ type: '${LINK_MESSAGE}', url: resolves ? link.href : written }, '*');
});
addEventListener('submit', function (event) {
  var method = (event.submitter && event.submitter.getAttribute('formmethod')) || event.target.getAttribute('method') || '';
  if (method.toLowerCase() !== 'dialog') event.preventDefault();
});`;

/** A link the page asks for; `href` is null when the preview cannot offer it. */
export type FrameLinkRequest = { href: string | null };

export type FrameLinks = {
  /** Handles a click on the offered link: refused while the address is too new to have been read. */
  confirm: (event: { preventDefault: () => void }) => void;
  close: () => void;
  stop: () => void;
};

function offeredHref(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const { protocol, href } = new URL(url);
    return ['http:', 'https:', 'mailto:'].includes(protocol) ? href : null;
  } catch {
    return null; // A relative link: another file of the project.
  }
}

/**
 * Reports links requested by `frame` through `show`, null once closed. The page
 * can send a request without any click, so a request must never open anything:
 * the owner shows the address and the person follows a real link. One request
 * is shown at a time, so the address under the pointer never changes.
 */
export function watchFrameLinks(
  owner: Window,
  frame: HTMLIFrameElement,
  show: (request: FrameLinkRequest | null) => void,
): FrameLinks {
  let isShowing = false;
  let changedAt = -Infinity;
  const isTooSoon = () => Date.now() - changedAt < CLICK_GUARD_MS;
  const change = (request: FrameLinkRequest | null) => {
    isShowing = request !== null;
    changedAt = Date.now();
    show(request);
  };
  const close = () => change(null);

  const onMessage = (event: MessageEvent) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow) return;
    const { type, url } = (event.data ?? {}) as { type?: unknown; url?: unknown };
    if (type !== LINK_MESSAGE || isShowing || isTooSoon()) return;
    change({ href: offeredHref(url) });
  };
  owner.addEventListener('message', onMessage);

  return {
    confirm: (event) => {
      if (isTooSoon()) event.preventDefault();
      else close();
    },
    close,
    stop: () => owner.removeEventListener('message', onMessage),
  };
}
