// WCAG 2.1 AA contrast check for the app's color tokens.
// Usage: node app/scripts/check_contrast.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.resolve(__dirname, '..', 'css', 'tokens.css');
const css = fs.readFileSync(cssPath, 'utf8');
const tokens = {};
for (const m of css.matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
  tokens[m[1].replace(/^color-/, '')] = m[2];
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function channel(v) {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}
function luminance(hex) {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
function ratio(a, b) {
  const la = luminance(a), lb = luminance(b);
  const hi = Math.max(la, lb), lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

// [foreground, background, minimum ratio, purpose]
const pairs = [
  ['ink', 'bg', 4.5, 'body text on page'],
  ['ink', 'surface', 4.5, 'body text on card'],
  ['ink', 'surface-alt', 4.5, 'body text on alt surface'],
  ['ink-soft', 'bg', 4.5, 'secondary text on page'],
  ['ink-soft', 'surface', 4.5, 'secondary text on card'],
  ['ink-muted', 'surface', 4.5, 'muted text on card'],
  ['ink-muted', 'bg', 4.5, 'muted text on page'],
  ['primary', 'bg', 4.5, 'primary text/link on page'],
  ['primary', 'surface', 4.5, 'primary text on card'],
  ['primary-strong', 'bg', 4.5, 'strong primary text'],
  ['on-primary', 'primary', 4.5, 'button text on primary'],
  ['on-primary', 'primary-strong', 4.5, 'button text on strong primary'],
  ['accent', 'surface', 4.5, 'accent text on card'],
  ['accent', 'bg', 4.5, 'accent text on page'],
  ['on-accent', 'accent', 4.5, 'button text on accent'],
  ['on-accent', 'accent-strong', 4.5, 'button text on strong accent'],
  ['ok', 'surface', 4.5, 'success text'],
  ['ok', 'ok-bg', 4.5, 'success badge text'],
  ['warn', 'surface', 4.5, 'warning text'],
  ['warn', 'warn-bg', 4.5, 'warning badge text'],
  ['danger', 'surface', 4.5, 'danger text'],
  ['danger', 'danger-bg', 4.5, 'danger badge text'],
  ['on-chip', 'chip-bg', 4.5, 'neutral chip text'],
  ['ink', 'ok-bg', 4.5, 'body text on success tint'],
  ['ink', 'warn-bg', 4.5, 'body text on warning tint'],
  ['ink', 'danger-bg', 4.5, 'body text on danger tint'],
  ['ink', 'info-bg', 4.5, 'body text on info tint'],
  // UI components / boundaries need 3:1
  ['line', 'surface', 3.0, 'input border on card'],
  ['line', 'bg', 3.0, 'input border on page'],
  ['focus', 'bg', 3.0, 'focus ring on page'],
  ['focus', 'surface', 3.0, 'focus ring on card'],
  ['primary', 'bg', 3.0, 'primary UI boundary'],
  ['accent', 'bg', 3.0, 'accent UI boundary'],
  ['ok', 'bg', 3.0, 'ok status icon'],
  ['warn', 'bg', 3.0, 'warn status icon'],
  ['danger', 'bg', 3.0, 'danger status icon'],
];

let failed = 0;
for (const [fg, bg, min, purpose] of pairs) {
  if (!tokens[fg] || !tokens[bg]) {
    console.error(`MISSING TOKEN: ${fg} or ${bg}`);
    failed++;
    continue;
  }
  const r = ratio(tokens[fg], tokens[bg]);
  const pass = r >= min;
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${r.toFixed(2)}:1  ${fg} on ${bg}  (min ${min}:1) — ${purpose}`);
}

// Focus visibility + status never color-only are encoded in styles + markup.
const styles = fs.readFileSync(path.resolve(__dirname, '..', 'css', 'styles.css'), 'utf8');
const focusOk = /:focus-visible\s*\{[^}]*outline\s*:\s*3px solid var\(--color-focus\)/s.test(styles);
const statusOk = /data-verdict="ALLOW"[^}]*\.status-icon/s.test(styles) || /\.status-badge\s+\.status-icon/.test(styles);
if (!focusOk) { console.error('FAIL  :focus-visible outline with --color-focus not found'); failed++; }
else console.log('PASS  keyboard :focus-visible outline present');
if (!statusOk) { console.error('FAIL  status icon + text pattern not found'); failed++; }
else console.log('PASS  status badges pair icon + text (not color-only)');

if (failed) {
  console.error(`\nCONTRAST/A11Y CHECK FAILED: ${failed} failure(s)`);
  process.exit(1);
}
console.log(`\nCONTRAST/A11Y CHECK OK: ${pairs.length} color pairs pass WCAG AA`);
