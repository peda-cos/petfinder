// Local static server for dist/ with CSP, frame policy and widget-scoped CORS.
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
  '.xml': 'application/xml; charset=utf-8',
};

const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

if (!fs.existsSync(DIST)) {
  process.stderr.write('dist/ not found — run: node app/scripts/build.mjs\n');
  process.exit(1);
}
if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
  process.stderr.write('invalid port\n');
  process.exit(1);
}

function makeHeaders(rel, ext) {
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': CSP,
  };
  if (rel.startsWith('/data/') || rel.startsWith('/js/') || rel.startsWith('/core/')) {
    headers['Access-Control-Allow-Origin'] = 'null';
  }
  return headers;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    const h = makeHeaders('/bad', '.txt');
    res.writeHead(400, h); res.end('bad request'); return;
  }
  if (rel.includes('\0')) {
    const h = makeHeaders('/bad', '.txt');
    res.writeHead(400, h); res.end('bad request'); return;
  }
  if (rel === '/') rel = '/index.html';
  if (rel === '/embed') rel = '/embed.html';
  if (rel === '/embed-demo') rel = '/embed-demo.html';
  const full = path.resolve(DIST, '.' + rel);
  if (!full.startsWith(DIST + path.sep) && full !== DIST) {
    const h = makeHeaders(rel, '.txt');
    res.writeHead(403, h); res.end('forbidden'); return;
  }
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    const h = makeHeaders(rel, '.txt');
    res.writeHead(404, h); res.end('not found'); return;
  }
  const ext = path.extname(full).toLowerCase();
  const headers = makeHeaders(rel, ext);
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
