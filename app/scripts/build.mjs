// Minimal static build (Node stdlib only): copy app/ + runtime artifacts to dist/,
// generate local PNG cover/icons, service worker precache manifest and size report.
// Usage: node app/scripts/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, 'app');
const DIST = path.join(ROOT, 'dist');

const log = msg => process.stdout.write(msg + '\n');
const fail = msg => { process.stderr.write('BUILD FAILED: ' + msg + '\n'); process.exit(1); };

if (fs.existsSync(DIST)) fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

// 1) Static app files (no scripts/, tests/, README.md in the public build)
const COPY_FILES = ['index.html', 'embed.html', 'embed-demo.html', 'manifest.webmanifest', '_headers', 'robots.txt'];
const COPY_DIRS = ['css', 'js', 'core'];
for (const f of COPY_FILES) {
  const src = path.join(APP, f);
  if (!fs.existsSync(src)) fail('missing app file: ' + f);
  fs.copyFileSync(src, path.join(DIST, f));
}
for (const d of COPY_DIRS) {
  const src = path.join(APP, d);
  if (!fs.existsSync(src)) continue;
  fs.cpSync(src, path.join(DIST, d), { recursive: true });
}

function canonicalOrigin() {
  if (process.env.PUBLIC_ORIGIN) {
    const u = new URL(process.env.PUBLIC_ORIGIN);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) {
      fail('PUBLIC_ORIGIN must be https (or http on localhost)');
    }
    return u.origin;
  }
  const toml = fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');
  const m = toml.match(/^name\s*=\s*"([^"]+)"/m);
  if (!m) fail('cannot read project name from wrangler.toml');
  return `https://${m[1]}.pages.dev`;
}
const origin = canonicalOrigin();

// 1b) Bundle CSS tokens into each entry stylesheet and emit one <link> per page.
const tokensCss = fs.readFileSync(path.join(APP, 'css', 'tokens.css'), 'utf8');
for (const name of ['styles.css', 'embed.css']) {
  const body = fs.readFileSync(path.join(APP, 'css', name), 'utf8');
  fs.writeFileSync(path.join(DIST, 'css', name), tokensCss + '\n' + body, 'utf8');
}
for (const f of ['index.html', 'embed.html', 'embed-demo.html']) {
  const p = path.join(DIST, f);
  let html = fs.readFileSync(p, 'utf8');
  html = html.replace('  <link rel="stylesheet" href="./css/tokens.css">\n', '');
  if ((html.match(/<link rel="stylesheet"/g) || []).length !== 1) fail('expected exactly one stylesheet link in ' + f);
  html = html.split('__SITE_ORIGIN__').join(origin);
  if (html.includes('__SITE_ORIGIN__')) fail('unreplaced __SITE_ORIGIN__ in ' + f);
  fs.writeFileSync(p, html, 'utf8');
}

// 1c) Crawl directives and sitemap for the single canonical (hash-routed) document.
fs.writeFileSync(path.join(DIST, 'robots.txt'), fs.readFileSync(path.join(APP, 'robots.txt'), 'utf8').trimEnd() + '\nSitemap: ' + origin + '/sitemap.xml\n', 'utf8');
fs.writeFileSync(path.join(DIST, 'sitemap.xml'),
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  '  <url><loc>' + origin + '/</loc></url>\n' +
  '</urlset>\n', 'utf8');

// 2) Runtime artifacts (same JSON the app and tests use; URLs redacted in the public copy)
const DATA_MAP = [
  ['schemas/examples/feature_contract.valid.json', 'feature_contract.json'],
  ['schemas/parity_vector.json', 'parity_vector.json'],
  ['artifacts/models/pawpilot-care-cost-m1.json', 'model_m1.json'],
  ['artifacts/models/pawpilot-same-pet-verifier.json', 'model_m3.json'],
  ['artifacts/model_metadata.json', 'model_metadata.json'],
  ['artifacts/metrics.json', 'metrics.json'],
  ['artifacts/unit_economics.json', 'unit_economics.json'],
];
fs.mkdirSync(path.join(DIST, 'data'), { recursive: true });
function sanitize(value) {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return '[external provenance URL omitted from offline build]';
    return value.replace(/https?:\/\/[^\s"'<>]+/gi, '[external provenance URL omitted from offline build]');
  }
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitize(v);
    return out;
  }
  return value;
}
for (const [rel, name] of DATA_MAP) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) fail('missing runtime artifact: ' + rel);
  const obj = JSON.parse(fs.readFileSync(src, 'utf8'));
  fs.writeFileSync(path.join(DIST, 'data', name), JSON.stringify(sanitize(obj)), 'utf8');
}

// 3) Local PNG assets (no remote images, no new committed files)
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function encodePng(width, height, rgba) {
  const channels = rgba.length / (width * height);
  const colorType = channels === 4 ? 6 : 2;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function makeCanvas(w, h, channels = 3) {
  return { w, h, ch: channels, data: new Uint8Array(w * h * channels) };
}
function setPx(c, x, y, r, g, b) {
  if (x < 0 || y < 0 || x >= c.w || y >= c.h) return;
  const i = (y * c.w + x) * c.ch;
  c.data[i] = r; c.data[i + 1] = g; c.data[i + 2] = b;
  if (c.ch === 4) c.data[i + 3] = 255;
}
function fillRect(c, x0, y0, w, h, r, g, b, radius = 0) {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    if (radius > 0) {
      const cx = x < x0 + radius ? x0 + radius : (x >= x0 + w - radius ? x0 + w - radius - 1 : x);
      const cy = y < y0 + radius ? y0 + radius : (y >= y0 + h - radius ? y0 + h - radius - 1 : y);
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy > radius * radius) continue;
    }
    setPx(c, x, y, r, g, b);
  }
}
function fillCircle(c, cx, cy, rad, r, g, b) {
  for (let y = Math.floor(cy - rad); y <= cy + rad; y++) for (let x = Math.floor(cx - rad); x <= cx + rad; x++) {
    if ((x - cx) ** 2 + (y - cy) ** 2 <= rad * rad) setPx(c, x, y, r, g, b);
  }
}
function drawPaw(c, cx, cy, scale, r, g, b) {
  fillCircle(c, cx - 0.9 * scale, cy - 0.55 * scale, 0.42 * scale, r, g, b);
  fillCircle(c, cx - 0.32 * scale, cy - 0.95 * scale, 0.42 * scale, r, g, b);
  fillCircle(c, cx + 0.34 * scale, cy - 0.95 * scale, 0.42 * scale, r, g, b);
  fillCircle(c, cx + 0.92 * scale, cy - 0.55 * scale, 0.42 * scale, r, g, b);
  for (let y = -0.7; y <= 0.8; y += 0.02) for (let x = -1.2; x <= 1.2; x += 0.02) {
    const ex = x / 1.05, ey = (y - 0.1) / 0.78;
    if (ex * ex + ey * ey <= 1) setPx(c, Math.round(cx + x * scale), Math.round(cy + y * scale), r, g, b);
  }
}

const assetsDir = path.join(DIST, 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

// cover.png 1200x630 (warm paper, forest card, paw motif)
{
  const c = makeCanvas(1200, 630, 3);
  for (let y = 0; y < 630; y++) for (let x = 0; x < 1200; x++) {
    const t = y / 629;
    const r = Math.round(250 - 16 * t), g = Math.round(246 - 18 * t), b = Math.round(237 - 22 * t);
    setPx(c, x, y, r, g, b);
  }
  fillCircle(c, 1040, 120, 140, 246, 201, 139);
  fillRect(c, 80, 90, 660, 450, 255, 255, 255, 36);
  fillRect(c, 120, 140, 220, 16, 29, 91, 58, 8);
  fillRect(c, 120, 180, 430, 26, 27, 42, 32, 12);
  fillRect(c, 120, 226, 350, 18, 87, 103, 93, 9);
  fillRect(c, 120, 286, 540, 28, 241, 233, 218, 14);
  fillRect(c, 120, 286, 370, 28, 29, 91, 58, 14);
  fillRect(c, 120, 350, 180, 54, 29, 91, 58, 27);
  fillRect(c, 120, 440, 350, 18, 138, 133, 120, 9);
  fillCircle(c, 820, 350, 150, 29, 91, 58);
  drawPaw(c, 820, 350, 76, 247, 239, 224);
  fillRect(c, 690, 520, 430, 24, 180, 68, 12, 12);
  fillRect(c, 690, 520, 290, 24, 29, 91, 58, 12);
  fs.writeFileSync(path.join(assetsDir, 'cover.png'), encodePng(1200, 630, c.data));
}
for (const size of [192, 512]) {
  const c = makeCanvas(size, size, 4);
  const r = Math.round(size * 0.22);
  // transparent corners + green rounded square
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const cx = x < r ? r : (x >= size - r ? size - r - 1 : x);
    const cy = y < r ? r : (y >= size - r ? size - r - 1 : y);
    if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) { c.data[(y * size + x) * 4 + 3] = 0; continue; }
    setPx(c, x, y, 29, 91, 58);
  }
  drawPaw(c, size / 2, size * 0.52, size * 0.16, 247, 239, 224);
  fs.writeFileSync(path.join(assetsDir, `icon-${size}.png`), encodePng(size, size, c.data));
}

// 4) Service worker precache manifest
function walk(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}
const distFiles = walk(DIST).sort();
const hash = crypto.createHash('sha256');
for (const rel of distFiles) {
  hash.update(rel);
  hash.update(fs.readFileSync(path.join(DIST, rel)));
}
const buildHash = hash.digest('hex').slice(0, 12);
const precache = distFiles.filter(rel => !['_headers', 'sw.js', 'assets/cover.png', 'robots.txt', 'sitemap.xml', 'css/tokens.css'].includes(rel)).map(rel => './' + rel);
const swTemplate = fs.readFileSync(path.join(APP, 'sw.js'), 'utf8');
const sw = swTemplate
  .replace('__BUILD_HASH__', buildHash)
  .replace('__PRECACHE_MANIFEST__', JSON.stringify(precache));
fs.writeFileSync(path.join(DIST, 'sw.js'), sw, 'utf8');

// 5) Public-build guardrails
const finalFiles = walk(DIST).sort();
for (const rel of finalFiles) {
  if (/\.(jpg|jpeg|csv|zip)$/i.test(rel)) fail('forbidden public-build file type: ' + rel);
  const full = path.join(DIST, rel);
  const buf = fs.readFileSync(full);
  const isText = /\.(html|css|js|mjs|json|webmanifest|svg|txt|xml)$/i.test(rel) || rel === '_headers' || rel === 'sw.js';
  if (isText) {
    const text = buf.toString('utf8');
    if (/PetID-Image/.test(text)) fail('starter id token found in ' + rel);
    const allowed = new Set([
      'https://schema.org',
      'http://www.sitemaps.org/schemas/sitemap/0.9',
      origin,
      origin + '/',
      origin + '/assets/cover.png',
      origin + '/sitemap.xml',
    ]);
    for (const u of (text.match(/https?:\/\/[^\s"'<>)[\]]+/gi) || [])) {
      if (!allowed.has(u)) fail('external URL found in dist/' + rel + ': ' + u);
    }
    if (/(src|href)\s*=\s*["']\/\//i.test(text)) fail('protocol-relative external resource in ' + rel);
  }
  if (/data\/unit_economics\.json|data\/metrics\.json/.test(rel) && !isText) fail('unexpected binary artifact');
}
if (finalFiles.some(f => f === 'dist')) fail('unexpected dist path');

// 6) Size report (gzip-9 per file)
let rawTotal = 0, gzTotal = 0;
const rows = [];
for (const rel of finalFiles) {
  const buf = fs.readFileSync(path.join(DIST, rel));
  const gz = zlib.gzipSync(buf, { level: 9 }).length;
  rawTotal += buf.length; gzTotal += gz;
  rows.push({ rel, raw: buf.length, gz });
}
const modelGz = rel => rows.find(r => r.rel === rel)?.gz ?? 0;
const fmt = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
log(`build OK · ${finalFiles.length} files · ${fmt(rawTotal)} B raw · ${fmt(gzTotal)} B gzip-9 (sum of gzip -9 per file)`);
log(`model gzip-9: M1 ${fmt(modelGz('data/model_m1.json'))} B · M3 ${fmt(modelGz('data/model_m3.json'))} B · core model total ${fmt(modelGz('data/model_m1.json') + modelGz('data/model_m3.json'))} B (budget 256,000 B)`);
log(`build hash ${buildHash} · sw precache ${precache.length} entries`);
log('top files by gzip-9: ' + rows.slice().sort((a, b) => b.gz - a.gz).slice(0, 6).map(r => `${r.rel} ${fmt(r.gz)}B`).join(' · '));
