import { h, badge, fmtRM, table, detailsSummary, icon } from '../dom.js';

export function renderEmbed(ctx) {
  const { data } = ctx;
  const el = h('div', { class: 'view view-embed' });
  const origin = window.location.origin;
  const embedSrc = new URL('./embed.html', document.baseURI).href;
  const heightOut = h('span', { class: 'small muted' }, 'Waiting for pawpilot:resize…');
  const receiptOut = h('div', { class: 'receipt-out', 'aria-live': 'polite' },
    h('div', { class: 'empty-state' },
      h('strong', {}, 'No receipt yet'),
      h('p', { class: 'small muted' }, 'Complete the simulated checkout in the embed to receive pawpilot:receipt.')));

  const iframe = h('iframe', {
    src: './embed.html', title: 'PawPilot Care Passport (sandboxed embed)',
    sandbox: 'allow-scripts allow-forms', referrerpolicy: 'no-referrer',
    loading: 'lazy', class: 'embed-frame', style: 'height: 460px',
  });

  const onMessage = event => {
    if (event.source !== iframe.contentWindow) return; // only our sandboxed frame
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'pawpilot:resize' && Number.isFinite(msg.height)) {
      const height = Math.max(240, Math.min(900, Math.round(msg.height)));
      iframe.style.height = height + 'px';
      heightOut.textContent = `pawpilot:resize → ${height}px (${new Date().toLocaleTimeString()})`;
    } else if (msg.type === 'pawpilot:receipt') {
      receiptOut.replaceChildren(
        h('div', { class: 'callout callout-ok', role: 'status' },
          icon('check', 'status-icon'),
          h('div', {},
            h('strong', {}, `pawpilot:receipt · ${msg.receipt_id || 'receipt'}`),
            h('p', { class: 'small' }, `${fmtRM(msg.amount_rm || 0)} · ${msg.currency || 'MYR'} · simulation=${String(msg.simulation)} — SIMULATED / SANDBOX, no real charges.`))),
        detailsSummary('Show last message payload', h('pre', { class: 'json-block' }, JSON.stringify(msg, null, 2)), false));
    }
    // Unknown message types are ignored by design.
  };
  window.addEventListener('message', onMessage);

  const snippet = [
    `<iframe src="${embedSrc}" title="PawPilot Care Passport" sandbox="allow-scripts allow-forms" style="width:100%;border:0;height:460px"></iframe>`,
    `<script>`,
    `  addEventListener('message', e => { if (e.source !== document.querySelector('iframe').contentWindow) return; if (e.data?.type === 'pawpilot:resize') e.source.frameElement.style.height = e.data.height + 'px'; if (e.data?.type === 'pawpilot:receipt') console.log(e.data); });`,
    `</script>`,
  ].join('\n');
  const snippetEl = h('pre', { class: 'json-block snippet', tabindex: '0', 'aria-label': 'Copyable embed snippet' }, snippet);
  const copyBtn = h('button', { type: 'button', class: 'btn btn-secondary btn-sm' }, 'Copy snippet');
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy snippet'; }, 1800);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(snippetEl);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      copyBtn.textContent = 'Selected — press Ctrl/Cmd+C';
    }
  });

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
        h('p', { class: 'small muted' }, 'Paste on your own page. The CSP response for embed.html restricts frame-ancestors to the demo origin; no cookies are shared.'),
        snippetEl,
        h('div', { class: 'cta-row top-gap' }, copyBtn),
        h('p', { class: 'small muted' }, 'Message contract: ', h('code', {}, 'pawpilot:resize'), ' ', h('code', {}, '{ type, height }'), ' and ', h('code', {}, 'pawpilot:receipt'), ' ', h('code', {}, '{ type, receipt_id, amount_rm, currency, simulation }'), '. Unknown messages are ignored.'),
        h('p', { class: 'small muted' }, 'Standalone host page: ', h('a', { class: 'text-link', href: './embed-demo.html' }, 'Open embed-demo.html'), '.'))))); 

  main.appendChild(h('section', { class: 'section-tight' },
    h('div', { class: 'card card-pad' },
      h('h2', {}, 'Why an iframe instead of a web component'),
      h('p', { class: 'muted' }, 'A <script src> widget would share the host origin and cookies, could read the host DOM, and would enlarge the trust radius on PetFinder.my. The sandboxed iframe keeps styles, JS and storage isolated and needs one tag plus one postMessage listener.'),
      table(['Control', 'Setting'], [
        ['sandbox', 'allow-scripts allow-forms (no allow-same-origin, no allow-top-navigation)'],
        ['communication', 'postMessage only: pawpilot:resize, pawpilot:receipt'],
        ['CSP frame-ancestors', "'self' (demo origin only)"],
        ['storage', 'no cookies; localStorage guarded and blocked by opaque origin'],
        ['network', 'same static bundle only; zero requests to PetFinder.my'],
      ]))));

  el._cleanup = () => window.removeEventListener('message', onMessage);
  return el;
}
