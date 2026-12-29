// Header/CSP/CORS gate for serve.mjs and the Cloudflare Pages _headers file.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startStaticServer, ROOT,
} from './_helpers.mjs';

let server;
let base;

before(async () => {
  server = await startStaticServer();
  base = server.baseUrl;
});

after(async () => {
  if (server) await server.stop();
});

function parseHeadersFile(text) {
  const rules = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      current = { pattern: line.trim(), headers: [] };
      rules.push(current);
    } else if (current) {
      current.headers.push(line.trim());
    }
  }
  return rules;
}

async function get(pathname) {
  const res = await fetch(base + pathname);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test('_headers (Cloudflare Pages) covers CSP, frame-ancestors and restricted CORS', () => {
  const file = path.join(ROOT, 'dist/_headers');
  assert.ok(fs.existsSync(file), 'dist/_headers missing');
  const rules = parseHeadersFile(fs.readFileSync(file, 'utf8'));
  const byPattern = {};
  for (const rule of rules) {
    const hdr = {};
    for (const h of rule.headers) {
      const d = h.match(/^!\s*([^:]+)$/);
      if (d) {
        const key = d[1].trim().toLowerCase();
        hdr[key] = { detach: true, value: hdr[key]?.value || '' };
        continue;
      }
      const m = h.match(/^([^:]+):\s*(.*)$/);
      if (!m) { hdr[h] = { detach: false, value: '' }; continue; }
      const key = m[1].trim().toLowerCase();
      hdr[key] = { detach: Boolean(hdr[key]?.detach), value: m[2] };
    }
    byPattern[rule.pattern] = hdr;
  }
  for (const p of ['/embed.html', '/embed']) {
    assert.ok(byPattern[p], `missing _headers rule ${p}`);
    const h = byPattern[p];
    assert.equal(h['content-security-policy'].detach, true,
      `${p} should detach inherited CSP before setting embed CSP`);
    assert.match(h['content-security-policy'].value, /frame-ancestors 'self'/);
    assert.match(h['content-security-policy'].value, /style-src 'self'/);
    assert.doesNotMatch(h['content-security-policy'].value, /'unsafe-inline'/);
    assert.equal('access-control-allow-origin' in h, false, `${p} HTML must not set ACAO`);
  }
  for (const p of ['/data/*', '/js/*', '/core/*']) {
    assert.ok(byPattern[p], `missing _headers rule ${p}`);
    assert.equal(byPattern[p]['access-control-allow-origin'].value, 'null');
  }
  assert.equal(byPattern['/*']['access-control-allow-origin'].detach, true);
  assert.equal(byPattern['/*']['access-control-allow-origin'].value, '');
  for (const p of ['/css/*', '/assets/*']) {
    if (byPattern[p]) assert.equal('access-control-allow-origin' in byPattern[p], false);
  }
  assert.equal(byPattern['/*']['x-content-type-options'].value, 'nosniff');
  assert.equal(byPattern['/*']['referrer-policy'].value, 'no-referrer');
  assert.match(byPattern['/*']['strict-transport-security'].value, /max-age=31536000/);
  assert.match(byPattern['/*']['cache-control'].value, /max-age=0/);
  assert.doesNotMatch(byPattern['/*']['cache-control'].value, /immutable/);
  assert.match(byPattern['/*']['content-security-policy'].value, /default-src 'self'/);
  assert.match(byPattern['/*']['content-security-policy'].value, /object-src 'none'/);
  assert.match(byPattern['/*']['content-security-policy'].value, /frame-ancestors 'self'/);
  assert.doesNotMatch(byPattern['/*']['content-security-policy'].value, /'unsafe-inline'/);
});

test('serve.mjs returns real CSP, nosniff, referrer-policy and frame-ancestors rules', async () => {
  for (const pathname of ['/', '/index.html', '/embed-demo.html', '/embed.html', '/embed']) {
    const r = await get(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', pathname);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer', pathname);
    const csp = r.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/, pathname);
    assert.match(csp, /script-src 'self'/, pathname);
    assert.match(csp, /object-src 'none'/, pathname);
    assert.match(csp, /base-uri 'none'/, pathname);
    assert.match(csp, /form-action 'none'/, pathname);
    assert.match(csp, /frame-ancestors 'self'/, pathname);
    assert.match(csp, /style-src 'self'/, pathname);
    assert.doesNotMatch(csp, /'unsafe-inline'/, pathname);
    assert.match(r.headers.get('strict-transport-security') || '', /max-age=31536000/);
  }
  const robots = await get('/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type') || '', /text\/plain/);
  assert.match(robots.text, /User-agent:/);
  assert.match(robots.text, /Sitemap: https:\/\//);
  const sitemap = await get('/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.headers.get('content-type') || '', /application\/xml/);
  assert.match(sitemap.text, /<loc>[^<#]+<\/loc>/);
  for (const f of ['index.html', 'embed.html', 'embed-demo.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'dist', f), 'utf8');
    assert.equal((html.match(/<link rel="stylesheet"/g) || []).length, 1, f);
  }
  const indexHtml = fs.readFileSync(path.join(ROOT, 'dist/index.html'), 'utf8');
  const canonical = indexHtml.match(/<link rel="canonical" href="([^"]+)">/)?.[1] || '';
  assert.match(canonical, /^https:\/\//);
  assert.match(indexHtml, /<meta property="og:image" content="https:\/\//);
  assert.match(indexHtml, /<meta name="twitter:image" content="https:\/\//);
  const ldRaw = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] || '';
  const ld = JSON.parse(ldRaw);
  assert.equal(ld['@context'], 'https://schema.org');
  assert.equal(typeof ld['@type'], 'string');
  assert.ok(ld.name && ld.url === canonical, 'JSON-LD url matches canonical');
});

test('CORS ACAO null is served only for /data/*, /js/* and /core/* (opaque-origin widget)', async () => {
  for (const pathname of [
    '/data/metrics.json', '/data/model_m1.json', '/data/unit_economics.json',
    '/core/gbdt.js', '/js/app.js',
  ]) {
    const r = await get(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers.get('access-control-allow-origin'), 'null', pathname);
  }
  for (const pathname of ['/', '/embed', '/css/styles.css', '/assets/cover.png']) {
    const r = await get(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers.get('access-control-allow-origin'), null, pathname);
  }
});

test('serve.mjs rejects missing files, malformed URIs and path traversal without crashing or leaking files', async () => {
  const missing = await get('/does-not-exist.js');
  assert.equal(missing.status, 404);
  const traversal = await fetch(base + '/%2e%2e/README.md');
  assert.ok([403, 404].includes(traversal.status), String(traversal.status));
  const text = await traversal.text();
  assert.equal(text.includes('MIT License'), false);
  const badEnc = await get('/%E0%A4%A');
  assert.equal(badEnc.status, 400);
  const nullByte = await get('/data/model_m1.json%00.json');
  assert.equal(nullByte.status, 400);
  const alive = await get('/index.html');
  assert.equal(alive.status, 200, 'server survives malformed URI requests');
});

test('dist/ public asset inventory is only procedural PNGs (no starter JPG/CSV/ZIP)', () => {
  const files = [];
  const walk = (dir, prefix = '') => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else files.push(rel);
    }
  };
  walk(path.join(ROOT, 'dist'));
  const pngs = files.filter(f => /\.png$/i.test(f)).sort();
  assert.deepEqual(pngs, ['assets/cover.png', 'assets/icon-192.png', 'assets/icon-512.png']);
  assert.deepEqual(files.filter(f => /\.(jpe?g|csv|zip)$/i.test(f)), []);
  assert.equal(files.includes('_headers'), true);
  assert.equal(files.includes('data/model_m1.json'), true);
  assert.equal(files.includes('data/model_metadata_m3.json'), false);
  assert.equal(files.includes('robots.txt'), true);
  assert.equal(files.includes('sitemap.xml'), true);
});
