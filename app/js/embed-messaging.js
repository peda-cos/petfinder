// Shared host-side helpers for the sandboxed /embed widget (validation, snippet, clipboard).
const RECEIPT_ID_RE = /^RCPT-[0-9A-F]{8}$/;

/**
 * Validate a window message from our opaque-origin sandboxed iframe.
 * Returns a normalized payload or null when source/origin/type/fields fail checks.
 */
export function parseEmbedMessage(event, frameWindow) {
  if (!frameWindow || event.source !== frameWindow || event.origin !== 'null') return null;
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (msg.type === 'pawpilot:resize' && Number.isFinite(msg.height)) {
    const height = Math.max(240, Math.min(900, Math.round(msg.height)));
    return { type: 'pawpilot:resize', height };
  }
  if (msg.type === 'pawpilot:receipt'
      && typeof msg.receipt_id === 'string' && RECEIPT_ID_RE.test(msg.receipt_id)
      && typeof msg.amount_rm === 'number' && Number.isFinite(msg.amount_rm) && msg.amount_rm >= 0
      && msg.currency === 'MYR' && msg.simulation === true
      && typeof msg.event_id === 'string' && msg.event_id.length > 0) {
    return {
      type: 'pawpilot:receipt',
      receipt_id: msg.receipt_id,
      amount_rm: msg.amount_rm,
      currency: 'MYR',
      simulation: true,
      event_id: msg.event_id,
    };
  }
  return null;
}

export function embedSnippet(embedSrc) {
  return [
    `<iframe src="${embedSrc}" title="PawPilot Care Passport" sandbox="allow-scripts allow-forms" width="100%" height="460"></iframe>`,
    '<script>',
    `  addEventListener('message', e => { const f = document.querySelector('iframe'); if (e.source !== f.contentWindow || e.origin !== 'null') return; if (e.data && e.data.type === 'pawpilot:resize' && Number.isFinite(e.data.height)) f.style.height = Math.max(240, Math.min(900, Math.round(e.data.height))) + 'px'; if (e.data && e.data.type === 'pawpilot:receipt' && /^RCPT-[0-9A-F]{8}$/.test(e.data.receipt_id)) console.log(e.data); });`,
    '</scr' + 'ipt>',
  ].join('\n');
}

export function bindCopyButton(button, getText, sourceEl) {
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(getText());
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = 'Copy snippet'; }, 1800);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(sourceEl);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      button.textContent = 'Selected — press Ctrl/Cmd+C';
    }
  });
}
