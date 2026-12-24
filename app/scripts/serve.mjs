// Local static server for dist/ with demo CSP + CORS for the sandboxed iframe.
// Usage: node app/scripts/serve.mjs [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist');
const port = Number(process.argv[2] || process.env.PORT || 8080);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

if (!fs.existsSync(DIST)) {
  process.stderr.write('dist/ not found — run: node app/scripts/build.mjs\n');
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  // Mirror Cloudflare Pages clean URLs so local links match the deployed host.
  if (rel === '/embed') rel = '/embed.html';
  if (rel === '/embed-demo') rel = '/embed-demo.html';
  const full = path.resolve(DIST, '.' + rel);
  if (!full.startsWith(DIST + path.sep) && full !== DIST) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('forbidden'); return;
  }
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return;
  }
  const ext = path.extname(full).toLowerCase();
  const mainCsp = `default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`;
  const embedCsp = `${mainCsp}; frame-ancestors 'self'`;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': rel === '/embed.html' ? embedCsp : mainCsp,
    // The sandboxed iframe has an opaque origin; allow its CORS fetches/scripts.
    'Access-Control-Allow-Origin': '*',
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, headers); res.end(); return;
  }
  if (req.method !== 'GET') {
    res.writeHead(405, headers); res.end('method not allowed'); return;
  }
  const body = fs.readFileSync(full);
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(body);
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`Serving dist/ at http://127.0.0.1:${port}/ (embed demo: /embed-demo.html)\n`);
});
