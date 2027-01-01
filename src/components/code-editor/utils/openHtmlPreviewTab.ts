import type { HtmlPreviewPage } from './htmlPreviewAssets';
import { HTML_PREVIEW_SANDBOX, watchFrameLinks, type FrameLinkRequest, type FrameLinks } from './htmlPreviewFrame';
import { PreviewTooLargeError } from './office/readBounded';
import type { PreparedPage } from './prepareHtmlPreview';

type TabMessages = {
  title: string; loading: string; tooLarge: string; failed: string;
  incomplete: string; linkPrompt: string; unsupportedLink: string; openLink: string; dismiss: string;
};

// The tab has none of Nassaj's stylesheets.
const TAB_CSS = `body{margin:0;height:100vh;display:flex;flex-direction:column;background:#fff;color:#1f2328;font:14px/1.5 sans-serif}
iframe{flex:1;min-height:0;width:100%;border:0;background:#fff}
.note{padding:8px 12px;border-top:1px solid #d0d7de}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.bar>div{flex:1 1 12rem;min-width:0}
.address{max-height:5rem;overflow-y:auto;word-break:break-all;font-family:monospace}
.bar>a,.bar>button{box-sizing:border-box;min-height:44px;padding:10px 16px;border:1px solid #8c959f;border-radius:6px;background:#fff;color:inherit;font:inherit;text-decoration:none;cursor:pointer}`;

function element(tab: Window, tag: string, className: string, ...children: (Node | string)[]) {
  const node = tab.document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

/** The address the page asks for, as text, with a real link the person must click to open it. */
function linkBar(tab: Window, { href }: FrameLinkRequest, links: FrameLinks, messages: TabMessages) {
  const dismiss = element(tab, 'button', '', messages.dismiss);
  dismiss.addEventListener('click', links.close);
  if (!href) return element(tab, 'div', 'note bar', element(tab, 'div', '', messages.unsupportedLink), dismiss);
  const address = element(tab, 'div', 'address', element(tab, 'bdi', '', href));
  address.dir = 'ltr';
  const open = element(tab, 'a', '', messages.openLink);
  open.setAttribute('href', href);
  open.setAttribute('target', '_blank');
  open.setAttribute('rel', 'noopener noreferrer');
  open.addEventListener('click', links.confirm);
  return element(tab, 'div', 'note bar', element(tab, 'div', '', messages.linkPrompt, address), open, dismiss);
}

function showPage(tab: Window, page: PreparedPage, messages: TabMessages) {
  const frame = tab.document.createElement('iframe');
  frame.title = messages.title;
  // The tab belongs to this page alone, so its dialogs cannot block Nassaj.
  frame.setAttribute('sandbox', `${HTML_PREVIEW_SANDBOX} allow-modals`);
  frame.referrerPolicy = 'no-referrer';
  frame.setAttribute('srcdoc', page.srcDoc);
  const notice = element(tab, 'div', '');
  notice.setAttribute('aria-live', 'polite');
  const links = watchFrameLinks(tab, frame, (request) => {
    notice.replaceChildren(...(request ? [linkBar(tab, request, links, messages)] : []));
  });
  tab.document.head.append(element(tab, 'style', '', TAB_CSS));
  tab.document.body.replaceChildren(
    frame, ...(page.incomplete ? [element(tab, 'div', 'note', messages.incomplete)] : []), notice,
  );
}

/** Shows the rendered page in its own tab, opened at once so popup blockers allow it. */
export async function openHtmlPreviewTab(content: string, page: HtmlPreviewPage, messages: TabMessages) {
  const tab = window.open('', '_blank');
  if (!tab) return;
  tab.opener = null;
  tab.document.title = messages.title;
  tab.document.documentElement.dir = document.documentElement.dir;
  tab.document.documentElement.lang = document.documentElement.lang;
  tab.document.body.textContent = messages.loading;
  try {
    const { prepareHtmlPreview } = await import('./prepareHtmlPreview');
    showPage(tab, await prepareHtmlPreview(content, page, new AbortController().signal), messages);
  } catch (error) {
    tab.document.body.textContent = error instanceof PreviewTooLargeError ? messages.tooLarge : messages.failed;
  }
}
