// WCAG 2.1 AA contrast check for the app's light and dark color tokens.
// Usage: node app/scripts/check_contrast.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.resolve(__dirname, '..', 'css', 'tokens.css');
const css = fs.readFileSync(cssPath, 'utf8');
const lightMatch = css.match(/:root\s*\{([\s\S]*?)\}/);
const darkMatch = css.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/);

function parseTokens(block) {
  const tokens = {};
  for (const m of (block || '').matchAll(/--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    tokens[m[1].replace(/^color-/, '')] = m[2];
  }
  return tokens;
}
const themes = [
  ['light', parseTokens(lightMatch?.[1])],
  ['dark', parseTokens(darkMatch?.[1])],
];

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
  // New semantic surfaces and tokens
  ['code-fg', 'code-bg', 4.5, 'code block text'],
  ['on-seg', 'seg-shelter', 4.5, 'split label on shelter'],
  ['on-seg', 'seg-rescuer', 4.5, 'split label on rescuer'],
  ['on-seg', 'seg-platform', 4.5, 'split label on platform'],
  ['on-seg', 'seg-reserve', 4.5, 'split label on reserve'],
  ['on-seg', 'seg-review', 4.5, 'split label on review'],
  ['on-seg', 'seg-psp', 4.5, 'split label on PSP fee'],
  ['selection-fg', 'selection-bg', 4.5, 'selected text'],
  ['caret', 'bg', 3.0, 'text caret on page'],
  ['caret', 'surface', 3.0, 'text caret on card'],
  ['scrollbar-thumb', 'scrollbar-track', 3.0, 'scrollbar thumb separation'],
  ['link-underline', 'surface', 3.0, 'link underline on card'],
  ['link-underline', 'bg', 3.0, 'link underline on page'],
  // Decorative tint borders: need visible separation from card/surface
  ['border-ok', 'surface', 1.5, 'success tint border on card'],
  ['border-warn', 'surface', 1.5, 'warning tint border on card'],
  ['border-danger', 'surface', 1.5, 'danger tint border on card'],
  ['border-accent', 'surface', 1.5, 'accent tint border on card'],
  ['border-danger-strong', 'surface', 1.5, 'strong danger tint border on card'],
  ['border-info', 'surface', 1.5, 'info tint border on card'],
];

let failed = 0;
let checked = 0;
for (const [theme, tokens] of themes) {
  if (!Object.keys(tokens).length) {
    console.error(`MISSING TOKEN BLOCK: ${theme}`);
    failed++;
    continue;
  }
  for (const [fg, bg, min, purpose] of pairs) {
    if (!tokens[fg] || !tokens[bg]) {
      console.error(`MISSING TOKEN (${theme}): ${fg} or ${bg}`);
      failed++;
      continue;
    }
    const r = ratio(tokens[fg], tokens[bg]);
    const pass = r >= min;
    checked++;
    if (!pass) failed++;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${theme} ${r.toFixed(2)}:1  ${fg} on ${bg}  (min ${min}:1) — ${purpose}`);
  }
}

// Focus visibility + status never color-only are encoded in styles + markup.
const styles = fs.readFileSync(path.resolve(__dirname, '..', 'css', 'styles.css'), 'utf8');
const dom = fs.readFileSync(path.resolve(__dirname, '..', 'js', 'dom.js'), 'utf8');
const focusOk = /:focus-visible\s*\{[^}]*outline\s*:\s*3px solid var\(--color-focus\)/s.test(styles);
const statusOk = /\.status-badge\s*\{/.test(styles) && /\.status-icon\s+svg/.test(styles)
  && /statusBadge[\s\S]*icon\(v\.icon, 'status-icon'\)[\s\S]*h\('span', \{ text: v\.label \}\)/.test(dom);
if (!focusOk) { console.error('FAIL  :focus-visible outline with --color-focus not found'); failed++; }
else console.log('PASS  keyboard :focus-visible outline present');
if (!statusOk) { console.error('FAIL  status icon + text pattern not found'); failed++; }
else console.log('PASS  status badges pair icon + text (not color-only)');

if (failed) {
  console.error(`\nCONTRAST/A11Y CHECK FAILED: ${failed} failure(s)`);
  process.exit(1);
}
console.log(`\nCONTRAST/A11Y CHECK OK: ${checked} color pairs pass WCAG AA (light + dark + new tokens)`);
