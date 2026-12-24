// Host-page demo logic for embed-demo.html (external file, CSP-friendly).
import { fmtRM } from './dom.js';

const frame = document.getElementById('pawpilot-frame');
const heightOut = document.getElementById('embed-height');
const receiptOut = document.getElementById('embed-receipt');
const snippetEl = document.getElementById('embed-snippet');
const copyBtn = document.getElementById('copy-snippet');

const embedSrc = new URL('./embed.html', document.baseURI).href;
const snippet = [
  `<iframe src="${embedSrc}" title="PawPilot Care Passport" sandbox="allow-scripts allow-forms" style="width:100%;border:0;height:460px"></iframe>`,
  `<script>`,
  `  addEventListener('message', e => { if (e.source !== document.querySelector('iframe').contentWindow) return; if (e.data?.type === 'pawpilot:resize') e.source.frameElement.style.height = e.data.height + 'px'; if (e.data?.type === 'pawpilot:receipt') console.log(e.data); });`,
  `</script>`,
].join('\n');
snippetEl.textContent = snippet;

copyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(snippet);
    copyBtn.textContent = 'Copied ✓';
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

window.addEventListener('message', event => {
  if (!frame || event.source !== frame.contentWindow) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'pawpilot:resize' && Number.isFinite(msg.height)) {
    const height = Math.max(240, Math.min(900, Math.round(msg.height)));
    frame.style.height = height + 'px';
    heightOut.textContent = `pawpilot:resize → ${height}px`;
  } else if (msg.type === 'pawpilot:receipt') {
    const p = document.createElement('div');
    p.className = 'callout callout-ok';
    p.setAttribute('role', 'status');
    const icon = document.createElement('span');
    icon.className = 'status-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '✓';
    const body = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = `pawpilot:receipt · ${msg.receipt_id || 'receipt'}`;
    const small = document.createElement('p');
    small.className = 'small';
    small.textContent = `${fmtRM(msg.amount_rm || 0)} · ${msg.currency || 'MYR'} · simulation=${String(msg.simulation)} — SIMULATED / SANDBOX, no real charges.`;
    body.appendChild(strong); body.appendChild(small);
    p.appendChild(icon); p.appendChild(body);
    receiptOut.replaceChildren(p);
  }
  // Unknown message types are ignored by design.
});
