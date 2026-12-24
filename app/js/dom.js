// Tiny DOM helpers (no framework, no dependencies).

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v; // trusted static strings only
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'required' || k === 'open') {
      if (v) el.setAttribute(k, '');
      el[k] = !!v;
    } else el.setAttribute(k, String(v));
  }
  appendChildren(el, children);
  return el;
}

function appendChildren(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) appendChildren(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

// Keeps rendered UI copy free of private internal-document jargon while
// preserving the honesty labels (FIXTURE_SYNTHETIC, PENDING_DATASET, etc.).
export function publicCopy(value) {
  return String(value ?? '')
    .replace(/fallback_honest_PRD_section13:\s*/g, 'Fallback: ')
    .replace(/\bPRD\s*§\s*13\b/g, 'product fallback')
    .replace(/\bPRD\s+M2\b/g, 'photo ranker')
    .replace(/\bPRD\s+target\b/gi, 'planning target')
    .replace(/\bPRD\b/g, 'planning')
    .replace(/\bTask\s+2\b/g, 'starter-dataset')
    .replace(/\bMotor\s+C\b/g, 'deterministic rules')
    .replace(/\bADR-\d+\b/g, 'architecture note')
    .replace(/\bkills PawPilot\b/g, 'stops PawPilot')
    .replace(/\bkill threshold\b/g, 'stop threshold')
    .replace(/\bpre-registered falsification\b/g, 'product stop rule')
    .replace(/\bpending until starter-dataset download\b/g, 'pending a starter-dataset download');
}

export function fmtRM(x, digits = 2) {
  if (!Number.isFinite(Number(x))) return 'RM —';
  return 'RM' + Number(x).toLocaleString('en-MY', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtNum(x, digits = 1) {
  if (!Number.isFinite(Number(x))) return '—';
  return Number(x).toLocaleString('en-MY', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtPct(x, digits = 1) {
  if (!Number.isFinite(Number(x))) return '—';
  return (Number(x) * 100).toFixed(digits) + '%';
}

export function fmtUsdFromRm(rm, fx) {
  if (!Number.isFinite(Number(rm)) || !Number.isFinite(Number(fx)) || Number(fx) <= 0) return '—';
  return 'US$' + (Number(rm) / Number(fx)).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function shortHash(hash, head = 10, tail = 6) {
  if (!hash) return '—';
  const s = String(hash).replace(/^sha256:/, '');
  if (s.length <= head + tail + 1) return s;
  return s.slice(0, head) + '…' + s.slice(-tail);
}

export function humanFeature(name) {
  return String(name).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

const SYMBOL_ICONS = {
  check: 'check', '✓': 'check', alert: 'alert', '!': 'alert', x: 'x', '×': 'x',
  info: 'info', i: 'info', paw: 'paw', plus: 'plus', '＋': 'plus',
  up: 'arrow-up', arrowUp: 'arrow-up', '↑': 'arrow-up',
  down: 'arrow-down', arrowDown: 'arrow-down', '↓': 'arrow-down',
};

export function icon(name, extraClass = '') {
  // Static inline SVG icons (trusted, no external URLs), one 2px stroke weight.
  const paths = {
    paw: '<circle cx="7" cy="9" r="2.2"/><circle cx="12" cy="6.8" r="2.2"/><circle cx="17" cy="9" r="2.2"/><path d="M12 11.5c-3.2 0-5.6 2.3-5.9 4.6 0 1.7 1.4 2.9 3.2 2.9 1 0 1.7-.4 2.4-.4s1.4.4 2.4.4c1.8 0 3.2-1.2 3.2-2.9 0-2.3-2.4-4.6-5.6-4.6z"/>',
    arrow: '<path d="M5 12h13M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    shield: '<path d="M12 3l7 3v5c0 4.4-2.9 8.2-7 9.5-4.1-1.3-7-5.1-7-9.5V6l7-3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M9 12l2 2 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    check: '<path d="M5 12.5l4.2 4.2L19 6.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    alert: '<path d="M12 4l9 16H3L12 4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 10v4M12 17v.1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    x: '<path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    info: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 11v5M12 8v.1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    plus: '<path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    'arrow-up': '<path d="M12 19V5M6 11l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    'arrow-down': '<path d="M12 5v14M6 13l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    lock: '<rect x="5" y="10" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 10V7a4 4 0 018 0v3" fill="none" stroke="currentColor" stroke-width="2"/>',
    chart: '<path d="M4 19V5M4 19h16M8 16v-5M12 16V8M16 16v-8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  };
  const key = SYMBOL_ICONS[name] || name;
  const span = h('span', { class: `icon${extraClass ? ' ' + extraClass : ''}`, 'aria-hidden': 'true' });
  span.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">${paths[key] || paths.paw}</svg>`;
  return span;
}

export function badge(text, kind = 'neutral', symbol = '') {
  return h('span', { class: `badge badge-${kind}` },
    symbol ? icon(symbol, 'badge-icon') : null,
    h('span', { text }));
}

export function statusBadge(verdict) {
  const map = {
    ALLOW: { kind: 'ok', icon: 'check', label: 'ALLOW' },
    REVIEW: { kind: 'warn', icon: 'alert', label: 'REVIEW' },
    BLOCK: { kind: 'danger', icon: 'x', label: 'BLOCK' },
  };
  const v = map[verdict] || map.REVIEW;
  return h('span', { class: `status-badge status-${verdict} badge-${v.kind}`, dataset: { verdict } },
    icon(v.icon, 'status-icon'),
    h('span', { text: v.label }));
}

export function detailsSummary(summaryText, content, open = false) {
  return h('details', { class: 'details', open },
    h('summary', {}, summaryText),
    h('div', { class: 'details-body' }, content));
}

export function jsonBlock(obj) {
  return h('pre', { class: 'json-block', tabindex: '0', 'aria-label': 'JSON output' }, JSON.stringify(obj, null, 2));
}

function isNumericCell(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s) return false;
  if (s === '—' || s === '-') return true;
  if (s.length > 32) return false;
  return /^(?:[−+\-]?)(?:RM|US\$)?\s?\d[\d,.]*(?:\s?(?:%|×|x|ms|s))?(?:\s*\/\s*\d[\d,.]*)?(?:\s*\([^)]*\))?$/.test(s);
}

export function table(headers, rows, opts = {}) {
  const numericCols = new Set();
  if (opts.numeric !== false) {
    for (let i = 1; i < headers.length; i++) {
      if (rows.length && rows.every(r => isNumericCell(r[i]))) numericCols.add(i);
    }
  }
  return h('div', { class: 'table-wrap', tabindex: '0' },
    h('table', { class: opts.class || '' },
      h('thead', {}, h('tr', {}, headers.map((x, i) =>
        h('th', { scope: 'col', class: numericCols.has(i) ? 'num' : '' }, x)))),
      h('tbody', {}, rows.map(r => h('tr', {}, r.map((c, i) => {
        const classes = [];
        if (numericCols.has(i)) classes.push('num');
        if (typeof c === 'string' && /\S{20,}/.test(c)) classes.push('breakable');
        return h('td', { class: classes.join(' ') }, c);
      }))))));
}
