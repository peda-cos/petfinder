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

test('_headers (Cloudflare Pages) covers CSP, frame-ancestors on /embed and /embed.html, and CORS', () => {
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
    assert.equal(h['access-control-allow-origin'].value, '*');
  }
  for (const p of ['/data/*', '/js/*', '/core/*', '/css/*', '/assets/*']) {
    assert.ok(byPattern[p], `missing _headers rule ${p}`);
    assert.equal(byPattern[p]['access-control-allow-origin'].value, '*');
  }
  assert.equal(byPattern['/*']['x-content-type-options'].value, 'nosniff');
  assert.equal(byPattern['/*']['referrer-policy'].value, 'no-referrer');
  assert.match(byPattern['/*']['content-security-policy'].value, /default-src 'self'/);
  assert.match(byPattern['/*']['content-security-policy'].value, /object-src 'none'/);
});

test('serve.mjs returns real CSP, nosniff, referrer-policy and frame-ancestors rules', async () => {
  for (const [pathname, expectEmbed] of [
    ['/', false], ['/index.html', false], ['/embed-demo.html', false],
    ['/embed.html', true], ['/embed', true],
  ]) {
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
    if (expectEmbed) {
      assert.match(csp, /frame-ancestors 'self'/, pathname);
    } else {
      assert.doesNotMatch(csp, /frame-ancestors/, pathname);
    }
    // Known limit called out in the QA report: inline style attributes remain.
    assert.match(csp, /style-src 'self' 'unsafe-inline'/, pathname);
  }
});

test('CORS ACAO * is served for /data/*, /core/*, /js/*, /css/*, /assets/*', async () => {
  for (const pathname of [
    '/data/metrics.json', '/data/model_m1.json', '/data/unit_economics.json',
    '/core/gbdt.js', '/js/app.js', '/css/styles.css', '/assets/cover.png',
  ]) {
    const r = await get(pathname);
    assert.equal(r.status, 200, pathname);
    assert.equal(r.headers.get('access-control-allow-origin'), '*', pathname);
  }
});

test('serve.mjs rejects missing files and path traversal without leaking files', async () => {
  const missing = await get('/does-not-exist.js');
  assert.equal(missing.status, 404);
  const traversal = await fetch(base + '/%2e%2e/README.md');
  assert.ok([403, 404].includes(traversal.status), String(traversal.status));
  const text = await traversal.text();
  assert.equal(text.includes('MIT License'), false);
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
});
