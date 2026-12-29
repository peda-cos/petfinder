// Host-page demo logic for embed-demo.html (external file, CSP-friendly).
import { fmtRM, icon } from './dom.js';
import { parseEmbedMessage, embedSnippet, bindCopyButton } from './embed-messaging.js';

const frame = document.getElementById('pawpilot-frame');
const heightOut = document.getElementById('embed-height');
const receiptOut = document.getElementById('embed-receipt');
const snippetEl = document.getElementById('embed-snippet');
const copyBtn = document.getElementById('copy-snippet');

const embedSrc = new URL('./embed', document.baseURI).href;
const snippet = embedSnippet(embedSrc);
snippetEl.textContent = snippet;
bindCopyButton(copyBtn, () => snippet, snippetEl);

window.addEventListener('message', event => {
  const parsed = parseEmbedMessage(event, frame ? frame.contentWindow : null);
  if (!parsed) return;
  if (parsed.type === 'pawpilot:resize') {
    frame.style.height = parsed.height + 'px';
    heightOut.textContent = `pawpilot:resize → ${parsed.height}px`;
  } else if (parsed.type === 'pawpilot:receipt') {
    const p = document.createElement('div');
    p.className = 'callout callout-ok';
    p.setAttribute('role', 'status');
    const iconEl = icon('check', 'status-icon');
    const body = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = `pawpilot:receipt · ${parsed.receipt_id}`;
    const small = document.createElement('p');
    small.className = 'small';
    small.textContent = `${fmtRM(parsed.amount_rm)} · ${parsed.currency} · simulation=${String(parsed.simulation)} — SIMULATED / SANDBOX, no real charges.`;
    body.appendChild(strong); body.appendChild(small);
    p.appendChild(iconEl); p.appendChild(body);
    receiptOut.replaceChildren(p);
  }
});
