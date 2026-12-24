// Shared browser/CDP helpers for the Chrome tests (Node stdlib only).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..', '..');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export const collectedMetrics = [];

export function recordMetric(entry) {
  collectedMetrics.push(entry);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export async function startStaticServer() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'app/scripts/serve.mjs'), String(port)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(baseUrl + '/index.html');
      if (res.ok) {
        return {
          baseUrl,
          label: 'local serve.mjs (dist/)',
          stop: () => new Promise(resolve => {
            child.once('exit', resolve);
            child.kill('SIGTERM');
            setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } resolve(); }, 1500);
          }),
        };
      }
    } catch { /* retry */ }
    await sleep(50);
  }
  child.kill('SIGKILL');
  throw new Error('serve.mjs did not start: ' + stderr);
}

export async function getBaseUrl() {
  if (process.env.BASE_URL) {
    return { baseUrl: process.env.BASE_URL.replace(/\/+$/, ''), label: 'BASE_URL', stop: async () => {} };
  }
  return startStaticServer();
}

function findChrome() {
  const candidates = [process.env.CHROME_BIN, 'google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']
    .filter(Boolean);
  for (const c of candidates) {
    if (path.isAbsolute(c) && fs.existsSync(c)) return c;
    const r = spawnSync('which', [c], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  throw new Error('Chrome/Chromium not found; set CHROME_BIN');
}

function frameChildren(node, out = []) {
  if (!node) return out;
  if (node.frame) out.push(node.frame);
  for (const c of node.childFrames || []) frameChildren(c, out);
  return out;
}

export class CdpPage {
  constructor(browser, targetId, sessionId, viewport) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.viewport = viewport;
    this.consoleErrors = [];
    this.pageErrors = [];
    this.requests = [];
    this.failedResponses = [];
    this.loadingFailures = [];
    this.contexts = new Map();
  }

  async init() {
    this.browser.sessionHandlers.set(this.sessionId, (method, params) => this.onEvent(method, params));
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
    await this.send('Log.enable');
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: this.viewport.width, height: this.viewport.height,
      deviceScaleFactor: 1, mobile: this.viewport.width < 500,
    });
    // Measure cold loads consistently across routes (no SW / HTTP cache skew).
    try { await this.send('Network.setCacheDisabled', { cacheDisabled: true }); } catch { /* optional */ }
    try { await this.send('Network.setBypassServiceWorker', { bypass: true }); } catch { /* optional */ }
    return this;
  }

  onEvent(method, params) {
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      this.consoleErrors.push((params.args || []).map(a => a.value ?? a.description ?? '').join(' '));
    } else if (method === 'Runtime.exceptionThrown') {
      const d = params.exceptionDetails || {};
      this.pageErrors.push((d.exception && d.exception.description) || d.text || 'exception');
    } else if (method === 'Log.entryAdded') {
      const e = params.entry || {};
      if (e.level === 'error') this.consoleErrors.push(e.text || 'log error');
    } else if (method === 'Network.requestWillBeSent') {
      this.requests.push({ url: params.request?.url || '', type: params.type || '' });
    } else if (method === 'Network.responseReceived') {
      const res = params.response || {};
      if (Number(res.status) >= 400) this.failedResponses.push({ url: res.url, status: res.status });
    } else if (method === 'Network.loadingFailed') {
      if (params.errorText !== 'net::ERR_ABORTED') {
        this.loadingFailures.push({ errorText: params.errorText, type: params.type });
      }
    } else if (method === 'Runtime.executionContextCreated') {
      const ctx = params.context || {};
      if (ctx.id !== undefined) this.contexts.set(ctx.id, ctx);
    } else if (method === 'Runtime.executionContextDestroyed') {
      this.contexts.delete(params.executionContextId);
    } else if (method === 'Runtime.executionContextsCleared') {
      this.contexts.clear();
    }
  }

  send(method, params = {}) {
    return this.browser.send(method, params, this.sessionId);
  }

  resetEvents() {
    this.consoleErrors = [];
    this.pageErrors = [];
    this.requests = [];
    this.failedResponses = [];
    this.loadingFailures = [];
  }

  async evaluate(expression, { contextId, awaitPromise = true } = {}) {
    const params = { expression, returnByValue: true, awaitPromise };
    if (contextId !== undefined) params.contextId = contextId;
    const r = await this.send('Runtime.evaluate', params);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text || 'evaluate exception');
    }
    return r.result?.value;
  }

  async setViewport(width, height) {
    this.viewport = { width, height };
    await this.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width < 500,
    });
  }

  async setEmulatedMedia({ colorScheme = 'light', reducedMotion = 'no-preference', contrast = 'no-preference', forcedColors = 'none' } = {}) {
    await this.send('Emulation.setEmulatedMedia', {
      media: '',
      features: [
        { name: 'prefers-color-scheme', value: colorScheme },
        { name: 'prefers-reduced-motion', value: reducedMotion },
        { name: 'prefers-contrast', value: contrast },
        { name: 'forced-colors', value: forcedColors },
      ],
    });
  }

  async setPageScale(factor = 1) {
    try {
      await this.send('Emulation.setPageScaleFactor', { pageScaleFactor: factor });
    } catch { /* older Chrome: zoom check skipped explicitly */ }
    return factor;
  }

  async pressKey(key) {
    const map = {
      Tab: { code: 'Tab', vk: 9 },
      Enter: { code: 'Enter', vk: 13, text: '\r' },
      ' ': { code: 'Space', vk: 32, text: ' ' },
      Escape: { code: 'Escape', vk: 27 },
      ArrowRight: { code: 'ArrowRight', vk: 39 },
      ArrowLeft: { code: 'ArrowLeft', vk: 37 },
    };
    const k = map[key] || { code: key, vk: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0, text: key };
    const base = { key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(k.text ? { text: k.text } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async getAXTree() {
    await this.send('Accessibility.enable');
    const { nodes } = await this.send('Accessibility.getFullAXTree');
    return nodes;
  }

  async screenshot(filePath, { fullPage = true } = {}) {
    let params = { format: 'png', captureBeyondViewport: fullPage };
    if (fullPage) {
      const { cssContentSize } = await this.send('Page.getLayoutMetrics');
      params.clip = {
        x: 0, y: 0,
        width: Math.max(1, Math.ceil(cssContentSize.width)),
        height: Math.max(1, Math.min(16000, Math.ceil(cssContentSize.height))),
        scale: 1,
      };
    }
    const { data } = await this.send('Page.captureScreenshot', params);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    return filePath;
  }

  async navigate(url, waitSelector, { timeout = 20000 } = {}) {
    this.resetEvents();
    const t0 = Date.now();
    await this.send('Page.navigate', { url });
    let seen = false;
    let lastErr = '';
    while (Date.now() - t0 < timeout) {
      try {
        const ok = await this.evaluate(`(() => document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(waitSelector)}))()`);
        if (ok) { seen = true; break; }
      } catch (e) { lastErr = e.message; }
      await sleep(40);
    }
    const wallMs = Date.now() - t0;
    if (!seen) throw new Error(`timeout waiting for ${waitSelector} at ${url}: ${lastErr}`);
    const timing = await this.evaluate(`(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const res = performance.getEntriesByType('resource');
      const transfer = res.reduce((s, r) => s + (r.transferSize || 0), 0);
      const encoded = res.reduce((s, r) => s + (r.encodedBodySize || 0), 0);
      return {
        domContentLoadedMs: nav ? Number(nav.domContentLoadedEventEnd.toFixed(2)) : null,
        loadEventMs: nav ? Number(nav.loadEventEnd.toFixed(2)) : null,
        durationMs: nav ? Number(nav.duration.toFixed(2)) : null,
        resources: res.length,
        resourceEncodedBytes: encoded,
        resourceTransferBytes: transfer,
        documentScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()`);
    return { wallMs, ...timing };
  }

  async waitFor(expression, { timeout = 12000, interval = 50, message = '', contextId } = {}) {
    const t0 = Date.now();
    let lastErr = '';
    while (Date.now() - t0 < timeout) {
      try {
        const v = await this.evaluate(expression, { contextId });
        if (v) return v;
      } catch (e) { lastErr = e.message; }
      await sleep(interval);
    }
    throw new Error(`waitFor timeout ${message || expression}: ${lastErr}`);
  }

  async clickByText(text, selector = 'button') {
    const r = await this.evaluate(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = els.find(e => (e.textContent || '').replace(/\\s+/g, ' ').includes(${JSON.stringify(text)}));
      if (!el) return { ok: false, texts: els.map(e => (e.textContent || '').trim().slice(0, 60)) };
      el.click();
      return { ok: true, text: (el.textContent || '').replace(/\\s+/g, ' ').trim() };
    })()`);
    if (!r?.ok) throw new Error(`button not found: ${text}; available=${JSON.stringify(r?.texts || [])}`);
    return r.text;
  }

  async clickSelector(selector) {
    const r = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);
    if (!r) throw new Error('selector not found: ' + selector);
  }

  async setFileInput(selector, files) {
    await this.send('DOM.enable');
    const doc = await this.send('DOM.getDocument', { depth: 1 });
    const { nodeId } = await this.send('DOM.querySelector', {
      nodeId: doc.root.nodeId, selector,
    });
    if (!nodeId) throw new Error('file input not found: ' + selector);
    await this.send('DOM.setFileInputFiles', { nodeId, files });
  }

  async attachIframe(urlPart) {
    const t0 = Date.now();
    let target = null;
    while (Date.now() - t0 < 8000) {
      const { targetInfos } = await this.browser.send('Target.getTargets');
      target = targetInfos.find(t => t.type === 'iframe' && (t.url || '').includes(urlPart));
      if (target) break;
      await sleep(50);
    }
    if (!target) throw new Error('iframe target not found: ' + urlPart);
    const { sessionId } = await this.browser.send('Target.attachToTarget', {
      targetId: target.targetId, flatten: true,
    });
    const handler = (method, params) => {
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        this.consoleErrors.push('[iframe] ' + (params.args || []).map(a => a.value ?? a.description ?? '').join(' '));
      } else if (method === 'Runtime.exceptionThrown') {
        const d = params.exceptionDetails || {};
        this.pageErrors.push('[iframe] ' + ((d.exception && d.exception.description) || d.text || 'exception'));
      } else if (method === 'Log.entryAdded' && params.entry?.level === 'error') {
        this.consoleErrors.push('[iframe] ' + (params.entry.text || ''));
      } else if (method === 'Network.requestWillBeSent') {
        this.requests.push({ url: params.request?.url || '', type: params.type || '' });
      } else if (method === 'Network.responseReceived' && Number(params.response?.status) >= 400) {
        this.failedResponses.push({ url: params.response.url, status: params.response.status });
      }
    };
    this.browser.sessionHandlers.set(sessionId, handler);
    const send = (method, params = {}) => this.browser.send(method, params, sessionId);
    await send('Runtime.enable');
    await send('Log.enable');
    try { await send('Network.enable'); } catch { /* optional */ }
    try { await send('Network.setCacheDisabled', { cacheDisabled: true }); } catch { /* optional */ }
    const evaluate = async expression => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error((d.exception && d.exception.description) || d.text || 'iframe evaluate exception');
      }
      return r.result?.value;
    };
    return {
      sessionId, targetId: target.targetId, url: target.url,
      evaluate,
      async waitFor(expression, { timeout = 8000, interval = 50, message = '' } = {}) {
        const start = Date.now();
        let lastErr = '';
        while (Date.now() - start < timeout) {
          try {
            const v = await evaluate(expression);
            if (v) return v;
          } catch (e) { lastErr = e.message; }
          await sleep(interval);
        }
        throw new Error(`iframe waitFor timeout ${message || expression}: ${lastErr}`);
      },
      async clickByText(text, selector = 'button') {
        const r = await evaluate(`(() => {
          const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
          const el = els.find(e => (e.textContent || '').replace(/\\s+/g, ' ').includes(${JSON.stringify(text)}));
          if (!el) return { ok: false, texts: els.map(e => (e.textContent || '').trim().slice(0, 60)) };
          el.click(); return { ok: true };
        })()`);
        if (!r?.ok) throw new Error('iframe button not found: ' + text + ' ' + JSON.stringify(r?.texts || []));
      },
    };
  }

  async frameContext(urlPart) {
    const t0 = Date.now();
    let frame = null;
    while (Date.now() - t0 < 8000) {
      const { frameTree } = await this.send('Page.getFrameTree');
      const frames = frameChildren(frameTree);
      frame = frames.find(f => (f.url || '').includes(urlPart));
      if (frame) break;
      await sleep(50);
    }
    if (!frame) throw new Error('frame not found: ' + urlPart);
    while (Date.now() - t0 < 8000) {
      for (const ctx of this.contexts.values()) {
        if (ctx.auxData?.frameId === frame.id && ctx.auxData?.isDefault !== false) return ctx.id;
      }
      await sleep(50);
    }
    throw new Error('execution context not found for frame ' + frame.id);
  }

  petfinderRequests() {
    return this.requests.filter(r => /petfinder\.my/i.test(r.url));
  }

  externalHosts() {
    const hosts = new Set();
    for (const r of this.requests) {
      try {
        const u = new URL(r.url);
        if (u.protocol === 'http:' || u.protocol === 'https:') hosts.add(u.host);
      } catch { /* data:, blob:, about: */ }
    }
    return [...hosts].sort();
  }

  async dispose() {
    this.browser.sessionHandlers.delete(this.sessionId);
    try { await this.browser.send('Target.closeTarget', { targetId: this.targetId }); } catch { /* ignore */ }
  }
}

export class CdpBrowser {
  constructor(chrome, ws, wsUrl, tmpDir) {
    this.chrome = chrome;
    this.ws = ws;
    this.wsUrl = wsUrl;
    this.tmpDir = tmpDir;
    this.nextId = 0;
    this.pending = new Map();
    this.sessionHandlers = new Map();
  }

  static async launch() {
    const bin = findChrome();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pawpilot-chrome-'));
    const chrome = spawn(bin, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--remote-debugging-port=0', `--user-data-dir=${tmpDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--window-size=390,844', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let buf = '';
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools timeout: ' + buf)), 20000);
      chrome.stderr.on('data', d => {
        buf += d.toString();
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      chrome.once('exit', code => { clearTimeout(timer); reject(new Error('Chrome exited ' + code + ': ' + buf)); });
    });
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed')), { once: true });
    });
    const browser = new CdpBrowser(chrome, ws, wsUrl, tmpDir);
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && browser.pending.has(msg.id)) {
        const { resolve, reject } = browser.pending.get(msg.id);
        browser.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method && msg.sessionId && browser.sessionHandlers.has(msg.sessionId)) {
        browser.sessionHandlers.get(msg.sessionId)(msg.method, msg.params || {});
      }
    });
    return browser;
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      this.ws.send(JSON.stringify(msg));
    });
  }

  async version() {
    return this.send('Browser.getVersion');
  }

  async newPage(viewport = { width: 390, height: 844 }) {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new CdpPage(this, targetId, sessionId, viewport);
    return page.init();
  }

  async close() {
    try { this.ws.close(); } catch { /* ignore */ }
    try { this.chrome.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(200);
    try { this.chrome.kill('SIGKILL'); } catch { /* ignore */ }
    try { fs.rmSync(this.tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function writeBrowserMetrics(extra = {}) {
  const out = process.env.BROWSER_METRICS_OUT || path.join(ROOT, 'artifacts', 'browser_metrics.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const doc = {
    generated_at: new Date().toISOString(),
    environment: {
      platform: process.platform,
      node: process.version,
      chrome: extra.chromeVersion || null,
      server: extra.server || null,
      note: 'cached-disabled, service-worker-bypassed local browser measurements; FIXTURE_SYNTHETIC build',
    },
    measurements: collectedMetrics,
  };
  fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  return out;
}
