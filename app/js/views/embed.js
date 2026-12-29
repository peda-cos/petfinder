import { h, badge, fmtRM, table, detailsSummary, icon } from '../dom.js';
import { parseEmbedMessage, embedSnippet, bindCopyButton } from '../embed-messaging.js';

export function renderEmbed(ctx) {
  const { data } = ctx;
  const el = h('div', { class: 'view view-embed' });
  const embedSrc = new URL('./embed', document.baseURI).href;
  const heightOut = h('span', { class: 'small muted', id: 'embed-height' }, 'Waiting for pawpilot:resize…');
  const receiptOut = h('div', { class: 'receipt-out', 'aria-live': 'polite' },
    h('div', { class: 'empty-state' },
      h('strong', {}, 'No receipt yet'),
      h('p', { class: 'small muted' }, 'Complete the simulated checkout in the embed to receive pawpilot:receipt.')));

  const iframe = h('iframe', {
    src: './embed', title: 'PawPilot Care Passport (sandboxed embed)',
    sandbox: 'allow-scripts allow-forms', referrerpolicy: 'no-referrer',
    class: 'embed-frame', style: { height: '460px' },
  });

  const onMessage = event => {
    const parsed = parseEmbedMessage(event, iframe.contentWindow);
    if (!parsed) return;
    if (parsed.type === 'pawpilot:resize') {
      iframe.style.height = parsed.height + 'px';
      heightOut.textContent = `pawpilot:resize → ${parsed.height}px`;
    } else if (parsed.type === 'pawpilot:receipt') {
      receiptOut.replaceChildren(
        h('div', { class: 'callout callout-ok', role: 'status' },
          icon('check', 'status-icon'),
          h('div', {},
            h('strong', {}, `pawpilot:receipt · ${parsed.receipt_id}`),
            h('p', { class: 'small' }, `${fmtRM(parsed.amount_rm)} · ${parsed.currency} · simulation=${String(parsed.simulation)} — SIMULATED / SANDBOX — No real charges.`))),
        detailsSummary('Show last message payload', h('pre', { class: 'json-block' }, JSON.stringify(parsed, null, 2)), false));
    }
  };
  window.addEventListener('message', onMessage);

  const snippet = embedSnippet(embedSrc);
  const snippetEl = h('pre', { class: 'json-block snippet', tabindex: '0', 'aria-label': 'Copyable embed snippet' }, snippet);
  const copyBtn = h('button', { type: 'button', class: 'btn btn-secondary btn-sm' }, 'Copy snippet');
  bindCopyButton(copyBtn, () => snippet, snippetEl);

  el.appendChild(h('header', { class: 'page-head wrap' },
    h('h1', {}, 'One iframe. No script injection.'),
    h('p', { class: 'lede' }, 'The PetFinder.my add-on is a sandboxed iframe that loads the same static bundle. The host page only receives resize and receipt messages.'),
    h('div', { class: 'chip-row' },
      badge('sandbox="allow-scripts allow-forms"', 'neutral', 'info'),
      badge('No allow-same-origin · no allow-top-navigation', 'ok', 'check'),
      badge('postMessage only', 'neutral', 'info'),
      badge('No request to PetFinder.my', 'ok', 'check'))));

  const main = h('div', { class: 'wrap stack' });
  el.appendChild(main);

  main.appendChild(h('section', { class: 'section-tight' },
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad' },
        h('div', { class: 'spread' }, h('h2', {}, 'Live sandboxed embed'), heightOut),
        h('p', { class: 'small muted' }, 'This iframe has an opaque origin: no cookies, no localStorage, no parent DOM access. It fetches the same artifacts and runs the same JSON-GBDT core.'),
        iframe,
        receiptOut),
      h('div', { class: 'card card-pad' },
        h('h2', {}, 'Copyable snippet (≤ 5 lines)'),
        h('p', { class: 'small muted' }, 'Paste on your own page. The /embed response sets frame-ancestors to self; no cookies are shared.'),
        snippetEl,
        h('div', { class: 'cta-row top-gap' }, copyBtn),
        h('p', { class: 'small muted' }, 'Message contract: ', h('code', {}, 'pawpilot:resize'), ' ', h('code', {}, '{ type, height }'), ' and ', h('code', {}, 'pawpilot:receipt'), ' ', h('code', {}, '{ type, receipt_id, amount_rm, currency, simulation }'), '. Unknown messages are ignored.'),
        h('p', { class: 'small muted' }, 'Standalone host page: ', h('a', { class: 'text-link', href: './embed-demo' }, 'Open the embed demo'), '.'))))); 

  main.appendChild(h('section', { class: 'section-tight' },
    h('div', { class: 'card card-pad' },
      h('h2', {}, 'Why an iframe instead of a web component'),
      h('p', { class: 'muted' }, 'A <script src> widget would share the host origin and cookies, could read the host DOM, and would enlarge the trust radius on PetFinder.my. The sandboxed iframe keeps styles, JS and storage isolated and needs one tag plus one postMessage listener.'),
      table(['Control', 'Setting'], [
        ['Sandbox', 'allow-scripts allow-forms (no allow-same-origin, no allow-top-navigation)'],
        ['Messages', 'postMessage only: pawpilot:resize, pawpilot:receipt'],
        ['Frame policy', "'self' (demo origin only)"],
        ['Storage', 'no cookies; localStorage guarded and blocked by opaque origin'],
        ['Network', 'same static bundle only; zero requests to PetFinder.my'],
      ], { numeric: false }))));

  el._cleanup = () => window.removeEventListener('message', onMessage);
  return el;
}
