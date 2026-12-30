// Real headless Chrome (DevTools Protocol, no npm deps) browser gate against dist/.
// Covers routes at 390x844 and 1440x900, fresh/malformed inputs, dHash/anti-abuse
// release-once behavior, XSS escaping, sandboxed embed postMessage, and measured
// load + inference latency.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CdpBrowser, getBaseUrl, sleep, recordMetric, writeBrowserMetrics, ROOT,
} from './_helpers.mjs';

let server;
let browser;
let chromeVersion = null;

const ROUTES = [
  { name: 'home', url: base => `${base}/index.html#/`, sel: '.view-home' },
  { name: 'passport', url: base => `${base}/index.html#/passport`, sel: '.view-passport' },
  { name: 'transparency', url: base => `${base}/index.html#/transparency`, sel: '.view-transparency' },
  { name: 'anti-abuse', url: base => `${base}/index.html#/anti-abuse`, sel: '.view-antibot' },
  { name: 'embed-route', url: base => `${base}/index.html#/embed`, sel: '.view-embed' },
  { name: 'model', url: base => `${base}/index.html#/model`, sel: '.view-model' },
  { name: 'embed.html', url: base => `${base}/embed.html`, sel: '.embed-card' },
  { name: 'embed-demo.html', url: base => `${base}/embed-demo.html`, sel: '#pawpilot-frame' },
];

const VIEWPORTS = [
  { name: 'mobile', width: 390, height: 844 },
  { name: 'desktop', width: 1440, height: 900 },
];

before(async () => {
  server = await getBaseUrl();
  browser = await CdpBrowser.launch();
  chromeVersion = (await browser.version()).product;
});

after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
  const out = writeBrowserMetrics({ chromeVersion, server: server?.label || 'unknown' });
  process.stdout.write(`browser metrics written: ${path.relative(ROOT, out)}\n`);
});

async function waitForEmbedFrame(page, timeout = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const { targetInfos } = await page.browser.send('Target.getTargets');
    const target = targetInfos.find(t => t.type === 'iframe' && /\/embed(?:\?|$)/.test(t.url || ''));
    if (target) {
      let sessionId = null;
      try {
        ({ sessionId } = await page.browser.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
        const r = await page.browser.send('Runtime.evaluate', {
          expression: `document.readyState === 'complete' && !!document.querySelector('.embed-card') && document.body.innerText.includes('FIXTURE_SYNTHETIC')`,
          returnByValue: true,
        }, sessionId);
        if (r.result?.value) return target.targetId;
      } catch { /* target may still be navigating */ }
      finally {
        if (sessionId) { try { await page.browser.send('Target.detachFromTarget', { sessionId }); } catch { /* ignore */ } }
      }
    }
    await sleep(80);
  }
  throw new Error('embed iframe did not finish loading');
}

async function sweepRoutes(viewport) {
  const page = await browser.newPage(viewport);
  const results = [];
  try {
    for (const r of ROUTES) {
      const target = r.url(server.baseUrl);
      const [pathPart, hashPart] = target.split('#');
      const freshUrl = `${pathPart}?qa=${encodeURIComponent(r.name)}${hashPart !== undefined ? '#' + hashPart : ''}`;
      const nav = await page.navigate(freshUrl, r.sel);
      if (r.name === 'embed-route' || r.name === 'embed-demo.html') { await waitForEmbedFrame(page); await sleep(120); }
      else await sleep(80);
      const info = await page.evaluate(`(() => ({
        textLength: document.body.innerText.length,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        title: document.title,
        iframeSandbox: document.querySelector('iframe')?.getAttribute('sandbox') || null,
        hasFixtureLabel: document.body.innerText.includes('FIXTURE_SYNTHETIC'),
        titleLen: document.title.length,
        descLen: (document.querySelector('meta[name="description"]')?.getAttribute('content') || '').length,
        crossOriginIsolated: window.crossOriginIsolated,
        hasSharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
      }))()`);
      assert.ok(info.textLength > 120, `${r.name} rendered too little text`);
      assert.equal(info.crossOriginIsolated, false, 'browser gate runs without COOP/COEP');
      assert.equal(info.hasSharedArrayBuffer, false, 'single-thread fallback: no SharedArrayBuffer exposed');
      assert.equal(info.overflow, false, `${r.name} horizontal overflow at ${viewport.name}`);
      assert.ok(info.titleLen >= 50 && info.titleLen <= 60, `${r.name} title length ${info.titleLen}`);
      assert.ok(info.descLen >= 150 && info.descLen <= 160, `${r.name} description length ${info.descLen}`);
      assert.equal(page.consoleErrors.length, 0,
        `${r.name} console errors: ${JSON.stringify(page.consoleErrors)}`);
      assert.equal(page.pageErrors.length, 0,
        `${r.name} page errors: ${JSON.stringify(page.pageErrors)}`);
      assert.equal(page.failedResponses.length, 0,
        `${r.name} failed responses: ${JSON.stringify(page.failedResponses)}`);
      assert.equal(page.loadingFailures.length, 0,
        `${r.name} loading failures: ${JSON.stringify(page.loadingFailures)}`);
      assert.equal(page.petfinderRequests().length, 0,
        `${r.name} requested petfinder.my: ${JSON.stringify(page.petfinderRequests())}`);
      results.push({
        route: r.name,
        wallMs: nav.wallMs,
        domContentLoadedMs: nav.domContentLoadedMs,
        loadEventMs: nav.loadEventMs,
        resources: nav.resources,
        resourceEncodedBytes: nav.resourceEncodedBytes,
        horizontalOverflow: info.overflow,
        consoleErrors: page.consoleErrors.length,
        pageErrors: page.pageErrors.length,
        petfinderRequests: page.petfinderRequests().length,
        externalHosts: page.externalHosts(),
        crossOriginIsolated: info.crossOriginIsolated,
        hasSharedArrayBuffer: info.hasSharedArrayBuffer,
      });
    }
    recordMetric({
      scenario: 'route_sweep',
      viewport,
      chrome: chromeVersion,
      server: server.label,
      baseUrl: server.baseUrl,
      routes: results,
    });
    return results;
  } finally {
    await page.dispose();
  }
}

for (const vp of VIEWPORTS) {
  test(`all routes load in Chrome at ${vp.width}x${vp.height} with 0 errors / 0 petfinder.my requests / no overflow`, async () => {
    const results = await sweepRoutes(vp);
    assert.equal(results.length, ROUTES.length);
    assert.ok(results.every(r => r.wallMs > 0));
  });
}

function setFormValues(values) {
  return `(() => {
    const form = document.getElementById('profile-form');
    const out = {};
    for (const [name, val] of Object.entries(${JSON.stringify(values)})) {
      const el = form.elements[name];
      if (!el) throw new Error('missing form field ' + name);
      el.value = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      out[name] = el.value;
    }
    return { values: out, descCounter: document.getElementById('desc-count')?.textContent || '' };
  })()`;
}

async function runPassportFlow(viewport) {
  const page = await browser.newPage(viewport);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pawpilot-input-'));
  const result = { viewport, checks: [] };
  try {
    const validPath = path.join(tmp, 'synthetic-pet<img src=x onerror=window.__xss=1>.png');
    fs.copyFileSync(path.join(ROOT, 'dist/assets/cover.png'), validPath);
    const txtPath = path.join(tmp, 'not-an-image.txt');
    fs.writeFileSync(txtPath, 'this is plain text, not a JPEG or PNG image\n', 'utf8');
    const corruptPath = path.join(tmp, 'broken-text-renamed.jpg');
    fs.renameSync(txtPath, corruptPath); // literal .txt renamed .jpg

    await page.send('Storage.clearDataForOrigin', {
      origin: new URL(server.baseUrl).origin, storageTypes: 'all',
    });
    const nav = await page.navigate(`${server.baseUrl}/index.html#/passport`, '.view-passport');

    // 1) Corrupted .txt renamed .jpg must be rejected at the magic-byte boundary.
    await page.setFileInput('#photo-input', [corruptPath]);
    await page.waitFor(
      `document.querySelector('.alerts')?.textContent.includes('not a readable image')`,
      { message: 'corrupt upload alert' },
    );
    const corruptAlert = await page.evaluate(`document.querySelector('.alerts').textContent`);
    assert.ok(corruptAlert.includes('not a readable image'));
    assert.equal(await page.evaluate(`!!document.querySelector('.photo-preview')`), false);
    result.checks.push({ check: 'corrupt_txt_as_jpg', ok: true, alert: corruptAlert.slice(0, 120) });

    // 2) Valid synthetic image + fresh profile + XSS payloads in filename/description.
    await page.setFileInput('#photo-input', [validPath]);
    await page.waitFor(`!!document.querySelector('.photo-preview')`, { message: 'valid upload preview' });
    const previewInfo = await page.evaluate(`(() => ({
      alt: document.querySelector('.photo-preview').getAttribute('alt'),
      diag: document.querySelector('.diag-out')?.innerText || '',
      xss: window.__xss,
      injectedImgs: document.querySelectorAll('img[src="x"]').length,
    }))()`);
    assert.equal(previewInfo.xss, undefined);
    assert.equal(previewInfo.injectedImgs, 0);
    assert.ok(previewInfo.diag.includes('Canvas diagnostics'));
    await page.evaluate(`(() => {
      const t = document.querySelector('#profile-form textarea');
      t.value = 'Draft kept across routes';
      t.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await page.evaluate(`window.location.hash = '#/transparency'`);
    await page.waitFor(`!!document.querySelector('.view-transparency')`, { message: 'navigate away' });
    await page.evaluate(`window.location.hash = '#/passport'`);
    await page.waitFor(`!!document.querySelector('.view-passport .photo-preview')`, { message: 'return to passport' });
    await page.waitFor(`document.querySelector('.photo-preview')?.complete && document.querySelector('.photo-preview').naturalWidth > 0`,
      { message: 'restored blob preview decodes' });
    const restoredForm = await page.evaluate(`document.querySelector('#profile-form textarea').value`);
    assert.equal(restoredForm, 'Draft kept across routes');

    // Use the deterministic synthetic pet as M3 reference so the same-pet
    // second-angle check-in is a genuine ALLOW (cover.png is a different pet).
    await page.clickByText('Use synthetic sample');
    await page.waitFor(`document.querySelector('.photo-meta')?.textContent.includes('synthetic-catA')`,
      { message: 'synthetic sample loaded' });

    const xssDesc = '<img src=x onerror="window.__xss=2"><script>window.__xss=3</script> Fresh profile 37 months';
    // Make description clearly over 2000 chars in the malformed pass only.
    const freshValues = {
      species: 'cat', age_months: 37, gender: 'female', maturity_size: 'medium',
      fur_length: 'long', quantity: 3, breed_1_id: 12, breed_2_id: 4,
      color_1_id: 3, color_2_id: 5, color_3_id: 0, health: 'healthy',
      vaccinated: 'yes', dewormed: 'yes', sterilised: 'no', fee_rm: 123,
      state_id: 7, photo_amt: 1, video_amt: 2, description_text: xssDesc,
    };
    const fill = await page.evaluate(setFormValues(freshValues));
    assert.ok(fill.descCounter.includes('Unicode code points'));

    await sleep(1200); // dwell > 1s so the legit profile is ALLOW, not dwell REVIEW
    const clickAt = Date.now();
    await page.clickByText('Run live check', '#profile-form button[type="submit"]');
    await page.waitFor(`!!document.querySelector('.estimate-number')`, { message: 'inference result' });
    const clickToResultMs = Date.now() - clickAt;

    const runInfo = await page.evaluate(`(() => {
      const section = document.querySelector('#result-section');
      const cards = [...document.querySelectorAll('#result-section .stat-card')];
      const inf = cards.find(c => c.textContent.includes('Inference'));
      const m = (inf?.textContent || '').match(/([0-9.]+)\\s*ms/);
      const preText = [...document.querySelectorAll('#result-section pre')].map(p => p.textContent).join('\\n');
      const statusText = [...document.querySelectorAll('[role="status"]')].map(e => e.textContent).join(' | ');
      return {
        estimate: document.querySelector('.estimate-number')?.textContent || '',
        inferenceShownMs: m ? Number(m[1]) : null,
        statusText,
        verdict: document.querySelector('#result-section .status-badge')?.getAttribute('data-verdict') || null,
        simulationFalse: /"simulation":\\s*false/.test(preText),
        networkZero: /"network_requests":\\s*0/.test(preText),
        hasModelHash: preText.includes('569e77ed'),
        xss: window.__xss,
        injectedImgs: document.querySelectorAll('img[src="x"]').length,
        injectedScripts: [...document.querySelectorAll('script')].filter(s => (s.textContent || '').length > 0).length,
        text: section?.innerText || '',
      };
    })()`);
    assert.match(runInfo.estimate, /^RM[\d,.]+$/);
    assert.equal(runInfo.simulationFalse, true);
    assert.equal(runInfo.networkZero, true);
    assert.equal(runInfo.hasModelHash, true);
    assert.equal(runInfo.verdict, 'ALLOW', JSON.stringify(runInfo));
    assert.ok(runInfo.inferenceShownMs > 0 && runInfo.inferenceShownMs < 100);
    assert.equal(runInfo.xss, undefined, 'XSS payload executed in description/filename');
    assert.equal(runInfo.injectedImgs, 0);
    result.checks.push({
      check: 'fresh_profile_inference', ok: true,
      estimate: runInfo.estimate,
      verdict: runInfo.verdict,
      inferenceUiMs: runInfo.inferenceShownMs,
      clickToResultMs,
      xssSafe: true,
    });
    recordMetric({
      scenario: 'passport_inference',
      viewport,
      chrome: chromeVersion,
      server: server.label,
      route_load: { wallMs: nav.wallMs, domContentLoadedMs: nav.domContentLoadedMs, loadEventMs: nav.loadEventMs },
      inference_ui_ms: runInfo.inferenceShownMs,
      click_to_result_ms: clickToResultMs,
      verdict: runInfo.verdict,
      estimate: runInfo.estimate,
      network_requests: 0,
      xss_payloads_escaped: true,
    });

    // 3) Simulated checkout label + ledger.
    await page.clickByText('Pay RM9.00 — simulated');
    await page.waitFor(`document.querySelector('.checkout-status')?.textContent.includes('Simulated receipt')`,
      { message: 'simulated receipt' });
    const checkoutText = await page.evaluate(`document.querySelector('#result-section').innerText`);
    assert.ok(checkoutText.includes('SIMULATED / SANDBOX — No real charges'));
    assert.match(checkoutText, /simulated checkout/i);
    const afterPay = await page.evaluate(`JSON.parse(localStorage.getItem('pawpilot.demo.v1'))`);
    const ev = afterPay.ledger;
    assert.equal(ev.filter(e => e.event_type === 'PASSPORT_PAID').length, 1);
    assert.equal(ev.filter(e => e.event_type === 'CARE_DAY_FUNDED').length, 1);
    const paid = ev.find(e => e.event_type === 'PASSPORT_PAID');
    assert.equal(paid.simulation, true);
    assert.equal(paid.payment.live, false);
    assert.equal(paid.payment.provider, 'mock-simulated');
    assert.equal(paid.payment.fee_rm, 0);
    result.checks.push({ check: 'simulated_checkout_label', ok: true });
    result.checks.push({ check: 'ledger_events_after_pay', ok: true, types: ev.map(e => e.event_type) });

    // 4) Anti-abuse: same-pet second angle releases once, reusing nonce is BLOCKed.
    await sleep(1300);
    await page.clickByText('Second angle (same pet)');
    await page.waitFor(`!!document.querySelector('.photo-preview-small')`, { message: 'check-in preview' });
    const previewText = await page.evaluate(`document.querySelector('.photo-state .photo-meta').innerText`);
    assert.ok(!previewText.includes('[object HTMLElement]'), previewText);
    assert.match(previewText, /dHash [0-9a-f]{16}/i);
    await page.clickByText('Verify & release care day (simulated)');
    await page.waitFor(`document.querySelector('.verdict-out .status-badge')?.getAttribute('data-verdict') === 'ALLOW'`,
      { message: 'ALLOW release' });
    await page.waitFor(`document.querySelector('.verdict-out')?.textContent.includes('Release receipt')`,
      { message: 'release receipt' });
    let ledger = await page.evaluate(`JSON.parse(localStorage.getItem('pawpilot.demo.v1')).ledger`);
    assert.equal(ledger.filter(e => e.event_type === 'CARE_DAY_RELEASED').length, 1);
    assert.equal(ledger.filter(e => e.event_type === 'SPONSOR_MATCH').length, 1);
    const release = ledger.find(e => e.event_type === 'CARE_DAY_RELEASED');
    assert.equal(release.simulation, true);
    assert.equal(release.release_verification.method, 'photo_checkin');
    assert.equal(release.release_verification.verdict, 'ALLOW');

    await page.clickByText('Verify & release care day (simulated)');
    await page.waitFor(`document.querySelector('.verdict-out .status-badge')?.getAttribute('data-verdict') === 'BLOCK'`,
      { message: 'BLOCK on reused nonce' });
    const blockText = await page.evaluate(`document.querySelector('.verdict-out').innerText`);
    assert.ok(blockText.includes('nonce_reused'), blockText);
    ledger = await page.evaluate(`JSON.parse(localStorage.getItem('pawpilot.demo.v1')).ledger`);
    const releaseCount = ledger.filter(e => e.event_type === 'CARE_DAY_RELEASED').length;
    assert.equal(releaseCount, 1, 'exactly one CARE_DAY_RELEASED after nonce reuse');
    assert.equal(ledger.filter(e => e.event_type === 'SPONSOR_MATCH').length, 1);
    result.checks.push({ check: 'antibot_release_once_then_block', ok: true, releaseCount });
    recordMetric({
      scenario: 'antibot_nonce_reuse',
      viewport,
      verdict_on_reuse: 'BLOCK',
      rule_hits: ['nonce_reused'],
      care_day_released_events: releaseCount,
    });

    // 5) Malformed fresh inputs: 5000-char description, age 999, quantity 0, fee -50.
    await page.clickByText('Use synthetic sample');
    await page.waitFor(`!document.querySelector('.estimate-number')`, { message: 'sample reset' });
    await sleep(120);
    await page.evaluate(setFormValues({
      species: 'dog', age_months: 999, quantity: 0, fee_rm: -50,
      photo_amt: 99, description_text: 'z'.repeat(5000),
    }));
    await page.clickByText('Run live check', '#profile-form button[type="submit"]');
    await page.waitFor(`document.querySelector('#result-section')?.innerText.includes('Inputs outside the contract')`,
      { message: 'malformed inference result' });
    const malformed = await page.evaluate(`(() => {
      const section = document.querySelector('#result-section');
      const est = document.querySelector('.estimate-number')?.textContent || '';
      return {
        estimate: est,
        finite: /^RM[\\d,.]+$/.test(est) && !/NaN|undefined|Infinity/.test(section.innerText),
        hasInvalidFields: /Inputs outside the contract/.test(section.innerText),
        hasAgeNote: /age_months/.test(section.innerText),
        hasXss: window.__xss,
      };
    })()`);
    assert.equal(malformed.finite, true, JSON.stringify(malformed));
    assert.equal(malformed.hasInvalidFields, true);
    assert.equal(malformed.hasAgeNote, true);
    assert.equal(malformed.hasXss, undefined);
    result.checks.push({ check: 'malformed_inputs_no_nan', ok: true, estimate: malformed.estimate });

    assert.equal(page.consoleErrors.length, 0, JSON.stringify(page.consoleErrors));
    assert.equal(page.pageErrors.length, 0, JSON.stringify(page.pageErrors));
    assert.equal(page.petfinderRequests().length, 0);
    result.route_load = {
      wallMs: nav.wallMs, domContentLoadedMs: nav.domContentLoadedMs, loadEventMs: nav.loadEventMs,
    };
    recordMetric({
      scenario: 'passport_full_flow',
      viewport,
      chrome: chromeVersion,
      server: server.label,
      checks: result.checks,
      page_errors: 0,
      console_errors: 0,
      petfinder_requests: 0,
    });
    return result;
  } finally {
    await page.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

for (const vp of VIEWPORTS) {
  test(`passport flow at ${vp.width}x${vp.height}: uploads, fresh/malformed inference, XSS, simulated checkout, release-once antibot`, async () => {
    const r = await runPassportFlow(vp);
    assert.ok(r.checks.every(c => c.ok));
  });
}

test('anti-abuse route replay-nonce profile renders BLOCK with nonce_reused and zero errors', async () => {
  const page = await browser.newPage({ width: 390, height: 844 });
  try {
    await page.navigate(`${server.baseUrl}/index.html#/anti-abuse`, '.view-antibot');
    await page.clickByText('Replay nonce');
    await page.waitFor(`document.querySelector('.verdict-out')?.textContent.includes('Verdict: BLOCK')`,
      { message: 'replay_nonce BLOCK' });
    const text = await page.evaluate(`document.querySelector('.verdict-out').innerText`);
    assert.ok(text.includes('nonce_reused'));
    assert.equal(page.consoleErrors.length, 0, JSON.stringify(page.consoleErrors));
    assert.equal(page.pageErrors.length, 0, JSON.stringify(page.pageErrors));
    assert.equal(page.petfinderRequests().length, 0);
    recordMetric({
      scenario: 'antibot_route_profile',
      profile: 'replay_nonce', verdict: 'BLOCK', rule_hits: ['nonce_reused'],
      console_errors: 0, page_errors: 0,
    });
  } finally {
    await page.dispose();
  }
});

test('sandboxed embed widget: resize + receipt postMessage, opaque-origin isolation, 0 errors', async () => {
  const page = await browser.newPage({ width: 390, height: 844 });
  try {
    const nav = await page.navigate(`${server.baseUrl}/embed-demo.html`, '#pawpilot-frame');
    await page.evaluate(`document.getElementById('pawpilot-frame').scrollIntoView()`);
    await page.waitFor(`document.getElementById('embed-height')?.textContent.includes('→')`,
      { message: 'resize message' });
    const host = await page.evaluate(`(() => {
      const f = document.getElementById('pawpilot-frame');
      return {
        sandbox: f.getAttribute('sandbox'),
        hasAllowSameOrigin: /allow-same-origin/.test(f.getAttribute('sandbox') || ''),
        heightText: document.getElementById('embed-height').textContent,
        styleHeight: f.style.height,
      };
    })()`);
    assert.equal(host.sandbox, 'allow-scripts allow-forms');
    assert.equal(host.hasAllowSameOrigin, false);
    assert.ok(host.heightText.includes('pawpilot:resize'));

    const frame = await page.attachIframe('/embed');
    await frame.waitFor(`!!document.querySelector('.embed-card')`, { message: 'embed card' });
    const isolation = await frame.evaluate(`(() => {
      let ls = 'none', cookie = 'none', parentDoc = 'none';
      try { localStorage.setItem('probe', '1'); ls = 'accessible'; } catch (e) { ls = e.name; }
      try { cookie = document.cookie; } catch (e) { cookie = e.name; }
      try { parentDoc = typeof parent.document; } catch (e) { parentDoc = e.name; }
      return { ls, cookie, parentDoc, href: location.href };
    })()`);
    assert.equal(isolation.ls, 'SecurityError', JSON.stringify(isolation));
    assert.equal(isolation.parentDoc, 'SecurityError', JSON.stringify(isolation));
    assert.ok(isolation.cookie === 'SecurityError' || isolation.cookie === '', JSON.stringify(isolation));

    await frame.clickByText('Pay RM9 simulated');
    await page.waitFor(`document.getElementById('embed-receipt')?.textContent.includes('pawpilot:receipt')`,
      { message: 'receipt message' });
    const receiptText = await page.evaluate(`document.getElementById('embed-receipt').innerText`);
    assert.ok(receiptText.includes('SIMULATED / SANDBOX'));
    assert.ok(receiptText.includes('simulation=true'));
    assert.match(receiptText, /RCPT-[0-9A-F]{8}/);
    const beforeSpoof = await page.evaluate(`(() => ({
      receipt: document.getElementById('embed-receipt').innerText,
      height: document.getElementById('embed-height').textContent,
    }))()`);
    await page.evaluate(`(() => {
      const f = document.getElementById('pawpilot-frame');
      window.dispatchEvent(new MessageEvent('message', {
        source: f.contentWindow, origin: 'https://evil.example',
        data: { type: 'pawpilot:receipt', receipt_id: 'RCPT-DEADBEEF', amount_rm: 999, currency: 'USD', simulation: false, event_id: 'forged' },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        source: f.contentWindow, origin: 'null',
        data: { type: 'pawpilot:resize', height: 'not-a-number' },
      }));
    })()`);
    await sleep(50);
    const afterSpoof = await page.evaluate(`(() => ({
      receipt: document.getElementById('embed-receipt').innerText,
      height: document.getElementById('embed-height').textContent,
    }))()`);
    assert.equal(afterSpoof.receipt, beforeSpoof.receipt);
    assert.equal(afterSpoof.height, beforeSpoof.height);

    assert.equal(page.consoleErrors.length, 0, JSON.stringify(page.consoleErrors));
    assert.equal(page.pageErrors.length, 0, JSON.stringify(page.pageErrors));
    assert.equal(page.petfinderRequests().length, 0);
    recordMetric({
      scenario: 'embed_postmessage',
      viewport: { name: 'mobile', width: 390, height: 844 },
      chrome: chromeVersion,
      server: server.label,
      route_load: { wallMs: nav.wallMs, domContentLoadedMs: nav.domContentLoadedMs, loadEventMs: nav.loadEventMs },
      sandbox: host.sandbox,
      resize_received: true,
      receipt_received: true,
      opaque_origin_isolation: isolation,
      console_errors: 0,
      page_errors: 0,
    });
  } finally {
    await page.dispose();
  }
});

test('standalone /embed.html loads cleanly without a host page', async () => {
  const page = await browser.newPage({ width: 390, height: 844 });
  try {
    const nav = await page.navigate(`${server.baseUrl}/embed.html`, '.embed-card');
    const text = await page.evaluate(`document.body.innerText`);
    assert.ok(text.includes('FIXTURE_SYNTHETIC'));
    assert.ok(text.includes('SIMULATED / SANDBOX'));
    assert.equal(page.consoleErrors.length, 0, JSON.stringify(page.consoleErrors));
    assert.equal(page.pageErrors.length, 0, JSON.stringify(page.pageErrors));
    assert.equal(page.petfinderRequests().length, 0);
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth > window.innerWidth + 1`), false);
    recordMetric({
      scenario: 'embed_standalone', viewport: { name: 'mobile', width: 390, height: 844 },
      chrome: chromeVersion, server: server.label,
      wallMs: nav.wallMs, console_errors: 0, page_errors: 0, petfinder_requests: 0,
    });
  } finally {
    await page.dispose();
  }
});

// ---------------------------------------------------------------------------
// Phase 5 full visual/responsive/a11y matrix: 8 surfaces × 8 widths, light theme only.
// ---------------------------------------------------------------------------
const MATRIX_WIDTHS = [
  { width: 320, height: 720 }, { width: 375, height: 812 }, { width: 414, height: 896 },
  { width: 768, height: 1024 }, { width: 1024, height: 768 }, { width: 1280, height: 800 },
  { width: 1440, height: 900 }, { width: 1920, height: 1080 },
];
const MATRIX_THEMES = ['light'];

function matrixAuditScript(width) {
  return `(() => {
    const expectedWidth = ${JSON.stringify(width)};
    const visible = el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      if (el.closest('details:not([open])') && !el.matches('summary')) return false;
      return r.width > 0 && r.height > 0;
    };
    const doc = document.documentElement;
    const body = document.body;
    const scrollWidth = Math.max(doc.scrollWidth, body ? body.scrollWidth : 0);
    const horizontalOverflow = scrollWidth > expectedWidth + 1;

    const clipped = [];
    for (const el of document.querySelectorAll('body *')) {
      if (el.closest('.sr-only') || !visible(el)) continue;
      const hasText = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
      if (!hasText) continue;
      const cs = getComputedStyle(el);
      const ow = el.scrollWidth > el.clientWidth + 2 && (cs.overflowX === 'hidden' || cs.overflowX === 'clip');
      const oh = el.scrollHeight > el.clientHeight + 2 && (cs.overflowY === 'hidden' || cs.overflowY === 'clip');
      if (ow || oh) clipped.push({ tag: el.tagName, cls: el.className, text: (el.textContent || '').trim().slice(0, 40), ow, oh });
      if (clipped.length >= 8) break;
    }

    const rects = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.textContent.trim()) continue;
      const parent = node.parentElement;
      if (!parent || parent.closest('.sr-only') || !visible(parent)) continue;
      const cs = getComputedStyle(parent);
      if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const clipRect = r => {
        let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
        let p = parent;
        while (p && p !== document.documentElement) {
          const pcs = getComputedStyle(p);
          if (pcs.overflowX !== 'visible' || pcs.overflowY !== 'visible') {
            const pr = p.getBoundingClientRect();
            left = Math.max(left, pr.left); top = Math.max(top, pr.top);
            right = Math.min(right, pr.right); bottom = Math.min(bottom, pr.bottom);
          }
          p = p.parentElement;
        }
        return { left, top, right, bottom };
      };
      for (const r of range.getClientRects()) {
        const v = clipRect(r);
        if (v.right - v.left > 2 && v.bottom - v.top > 2) {
          rects.push({ left: v.left, top: v.top, right: v.right, bottom: v.bottom, text: node.textContent.trim().slice(0, 30) });
        }
      }
    }
    rects.sort((a, b) => a.top - b.top || a.left - b.left);
    const overlaps = [];
    for (let i = 0; i < rects.length && overlaps.length < 8; i++) {
      const a = rects[i];
      for (let j = i + 1; j < rects.length && rects[j].top < a.bottom - 1; j++) {
        const b = rects[j];
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) {
          const inter = ox * oy;
          const minArea = Math.min((a.right - a.left) * (a.bottom - a.top), (b.right - b.left) * (b.bottom - b.top));
          if (minArea > 0 && inter / minArea > 0.2) {
            overlaps.push({ a: a.text, b: b.text });
            break;
          }
        }
      }
    }

    const targetSel = 'a[href],button,input:not([type="hidden"]),select,textarea,summary,iframe,[tabindex]';
    const interactive = [...document.querySelectorAll(targetSel)].filter(el => {
      if (el.getAttribute('tabindex') === '-1' || el.classList.contains('sr-only')) return false;
      if (!visible(el)) return false;
      return true;
    });
    const smallTargets = [];
    if (expectedWidth <= 768) {
      for (const el of interactive) {
        const r = el.getBoundingClientRect();
        if (r.width < 43.5 || r.height < 43.5) {
          smallTargets.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), w: Number(r.width.toFixed(1)), h: Number(r.height.toFixed(1)), text: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 35) });
        }
      }
    }

    const smallInputs = [];
    for (const el of document.querySelectorAll('input:not([type="hidden"]),select,textarea')) {
      if (el.closest('.sr-only') || el.classList.contains('sr-only') || !visible(el)) continue;
      const fs = parseFloat(getComputedStyle(el).fontSize || '0');
      if (fs < 16) smallInputs.push({ tag: el.tagName, id: el.id, fs });
    }

    const mediaBad = [];
    for (const el of document.querySelectorAll('img,video,svg,canvas,iframe,.spinner')) {
      if (!visible(el)) continue;
      const cs = getComputedStyle(el);
      const wAttr = el.getAttribute('width');
      const hAttr = el.getAttribute('height');
      const hasAttrs = wAttr !== null && hAttr !== null && parseFloat(wAttr) > 0 && parseFloat(hAttr) > 0;
      const hasAspect = cs.aspectRatio && cs.aspectRatio !== 'auto';
      const explicitCss = cs.width !== 'auto' && cs.height !== 'auto' && parseFloat(cs.width) > 0 && parseFloat(cs.height) > 0;
      if (!hasAttrs && !hasAspect && !explicitCss) {
        mediaBad.push({ tag: el.tagName, cls: String(el.className).slice(0, 40), wAttr, hAttr, aspect: cs.aspectRatio });
      }
    }

    const overlays = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[popover]')].filter(el => {
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden';
    });

    const unnamedFields = [];
    for (const el of document.querySelectorAll('input:not([type="hidden"]),select,textarea')) {
      if (!visible(el)) continue;
      const aria = (el.getAttribute('aria-label') || '').trim();
      const forLabel = el.id ? document.querySelector('label[for="' + el.id + '"]') : null;
      const wrapLabel = el.closest('label');
      const name = aria || (forLabel && forLabel.textContent.trim()) || (wrapLabel && wrapLabel.textContent.trim());
      if (!name) unnamedFields.push({ tag: el.tagName.toLowerCase(), id: el.id || null, cls: String(el.className).slice(0, 40) });
    }

    return {
      scrollWidth, innerWidth: window.innerWidth, expectedWidth,
      horizontalOverflow, clipped, overlaps, smallTargets, smallInputs, mediaBad, unnamedFields,
      interactiveCount: interactive.length,
      overlayCount: overlays.length,
      title: document.title,
      textLength: (document.body.innerText || '').length,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      hasFixtureLabel: (document.body.innerText || '').includes('FIXTURE_SYNTHETIC'),
    };
  })()`;
}

async function runTabAudit(page) {
  const tabbables = await page.evaluate(`(() => {
    const visible = el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      if (el.closest('details:not([open])') && !el.matches('summary')) return false;
      return r.width > 0 && r.height > 0;
    };
    const sel = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),summary,iframe,[tabindex]';
    const list = [...new Set([...document.querySelectorAll(sel)])].filter(el => {
      if (el.getAttribute('tabindex') === '-1' || el.classList.contains('sr-only')) return false;
      if (!visible(el)) return false;
      return true;
    });
    list.forEach((el, i) => el.setAttribute('data-qa-tab', String(i)));
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    window.scrollTo(0, 0);
    return list.map((el, i) => ({ i, tag: el.tagName.toLowerCase(), label: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 50) }));
  })()`);
  const seen = new Map();
  const ringFailures = [];
  let presses = 0;
  let iframeTrap = false;
  const maxPresses = tabbables.length * 2 + 60;
  const activeInfo = () => page.evaluate(`(() => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return null;
    const cs = getComputedStyle(el);
    const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth || '0') >= 2;
    const shadow = cs.boxShadow && cs.boxShadow !== 'none';
    return {
      idx: el.getAttribute('data-qa-tab'), tag: el.tagName,
      label: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 50),
      outline, shadow, isIframe: el.tagName === 'IFRAME',
    };
  })()`);
  const record = info => {
    if (!info) return;
    if (info.idx !== null && info.idx !== undefined) {
      const key = Number(info.idx);
      if (!seen.has(key)) {
        seen.set(key, info);
        // Sandboxed iframe focus is delegated to its own document (embed.html is
        // checked separately); parent host indicator cannot paint inside it.
        if (!info.isIframe && !info.outline && !info.shadow) ringFailures.push(info);
      }
    }
  };
  while (presses < maxPresses && seen.size < tabbables.length) {
    await page.pressKey('Tab');
    presses++;
    const info = await activeInfo();
    if (!info) continue;
    record(info);
    if (info.isIframe) {
      // Traverse the sandboxed iframe's own tab order until focus returns to the host page.
      let exited = false;
      for (let k = 0; k < 30 && presses < maxPresses; k++) {
        await page.pressKey('Tab');
        presses++;
        const cur = await activeInfo();
        if (!cur || !cur.isIframe) {
          if (cur) record(cur);
          exited = true;
          break;
        }
      }
      if (!exited) iframeTrap = true;
    }
  }
  const missing = tabbables.filter(t => !seen.has(t.i));
  return {
    expected: tabbables.length, visited: seen.size, presses,
    missing: missing.slice(0, 8), ringFailures: ringFailures.slice(0, 8),
    iframeTrap,
  };
}

function analyzeAxTree(nodes, route) {
  const active = nodes.filter(n => !n.ignored);
  const roleOf = n => n.role?.value || '';
  const landmarks = active.filter(n => ['main', 'banner', 'contentinfo', 'navigation'].includes(roleOf(n)));
  const headings = active.filter(n => roleOf(n) === 'heading').map(n => ({
    level: n.properties?.find(p => p.name === 'level')?.value?.value ?? null,
    name: (n.name?.value || '').trim(),
  }));
  const errors = [];
  const mains = landmarks.filter(n => roleOf(n) === 'main');
  if (mains.length !== 1) errors.push(`main landmarks=${mains.length}`);
  const navs = landmarks.filter(n => roleOf(n) === 'navigation');
  if (route !== 'embed.html') {
    if (navs.length !== 1) errors.push(`navigation landmarks=${navs.length}`);
    if (!landmarks.some(n => roleOf(n) === 'banner')) errors.push('missing banner landmark');
    if (!landmarks.some(n => roleOf(n) === 'contentinfo')) errors.push('missing contentinfo landmark');
  }
  for (const n of navs) {
    if (!(n.name?.value || '').trim()) errors.push('navigation landmark lacks accessible name');
  }
  if (!headings.length) errors.push('no headings in AX tree');
  if (headings.length && headings[0].level !== 1) errors.push(`first heading level=${headings[0].level}`);
  if (headings.filter(h => h.level === 1).length !== 1) errors.push(`h1 count=${headings.filter(h => h.level === 1).length}`);
  for (let i = 0; i < headings.length; i++) {
    if (!headings[i].name) errors.push(`heading ${i} has empty name`);
    if (i > 0 && headings[i].level > headings[i - 1].level + 1) {
      errors.push(`heading jump h${headings[i - 1].level}->h${headings[i].level}`);
    }
  }
  return { landmarks: landmarks.map(n => ({ role: roleOf(n), name: n.name?.value || '' })), headings, errors };
}

async function runMatrixCell(page, routeDef, vp, theme) {
  const cell = { route: routeDef.name, width: vp.width, height: vp.height, theme };
  await page.setViewport(vp.width, vp.height);
  await page.setEmulatedMedia({ colorScheme: theme });
  const target = routeDef.url(server.baseUrl);
  const [pathPart, hashPart] = target.split('#');
  const url = `${pathPart}?matrix=${encodeURIComponent(routeDef.name)}-${vp.width}-${theme}${hashPart !== undefined ? '#' + hashPart : ''}`;
  const errors = [];
  try {
    const nav = await page.navigate(url, routeDef.sel);
    if (routeDef.name === 'embed-route' || routeDef.name === 'embed-demo.html') { await waitForEmbedFrame(page); await sleep(120); }
    else await sleep(80);
    cell.wallMs = nav.wallMs;
    cell.domContentLoadedMs = nav.domContentLoadedMs;
    cell.resourceEncodedBytes = nav.resourceEncodedBytes;
    const audit = await page.evaluate(matrixAuditScript(vp.width));
    cell.audit = {
      scrollWidth: audit.scrollWidth, horizontalOverflow: audit.horizontalOverflow,
      clipped: audit.clipped.length, overlaps: audit.overlaps.length,
      smallTargets: audit.smallTargets.length, smallInputs: audit.smallInputs.length,
      mediaBad: audit.mediaBad.length, unnamedFields: audit.unnamedFields.length,
      interactiveCount: audit.interactiveCount,
      overlayCount: audit.overlayCount, bodyBg: audit.bodyBg,
      hasFixtureLabel: audit.hasFixtureLabel, textLength: audit.textLength,
    };
    if (audit.textLength < 120) errors.push(`textLength=${audit.textLength}`);
    if (!audit.hasFixtureLabel) errors.push('missing FIXTURE_SYNTHETIC label');
    if (audit.horizontalOverflow) errors.push(`horizontal overflow scrollWidth=${audit.scrollWidth} width=${vp.width}`);
    if (audit.clipped.length) errors.push(`clipped text=${JSON.stringify(audit.clipped.slice(0, 3))}`);
    if (audit.overlaps.length) errors.push(`overlapping text=${JSON.stringify(audit.overlaps.slice(0, 3))}`);
    if (audit.smallTargets.length) errors.push(`small tap targets=${JSON.stringify(audit.smallTargets.slice(0, 5))}`);
    if (audit.smallInputs.length) errors.push(`inputs <16px=${JSON.stringify(audit.smallInputs.slice(0, 5))}`);
    if (audit.mediaBad.length) errors.push(`media without dimensions=${JSON.stringify(audit.mediaBad.slice(0, 5))}`);
    if (audit.unnamedFields.length) errors.push(`unnamed form fields=${JSON.stringify(audit.unnamedFields.slice(0, 5))}`);

    if (audit.bodyBg !== 'rgb(250, 246, 237)') errors.push(`bodyBg=${audit.bodyBg}`);

    // 200% zoom via Emulation.setPageScaleFactor.
    await page.setPageScale(2);
    await sleep(40);
    const zoomAudit = await page.evaluate(matrixAuditScript(vp.width));
    const zoomScale = await page.evaluate('visualViewport ? visualViewport.scale : 1');
    cell.zoom = {
      scale: zoomScale, horizontalOverflow: zoomAudit.horizontalOverflow,
      clipped: zoomAudit.clipped.length, overlaps: zoomAudit.overlaps.length,
    };
    if (zoomScale < 1.9) errors.push(`page scale=${zoomScale}`);
    if (zoomAudit.horizontalOverflow) errors.push(`zoom overflow scrollWidth=${zoomAudit.scrollWidth}`);
    if (zoomAudit.clipped.length) errors.push(`zoom clipped=${JSON.stringify(zoomAudit.clipped.slice(0, 2))}`);
    if (zoomAudit.overlaps.length) errors.push(`zoom overlap=${JSON.stringify(zoomAudit.overlaps.slice(0, 2))}`);
    await page.setPageScale(1);
    await sleep(20);

    // Real keyboard tab order + visible focus ring + no trap.
    const tabs = await runTabAudit(page);
    cell.tabs = { expected: tabs.expected, visited: tabs.visited, presses: tabs.presses };
    if (tabs.missing.length) errors.push(`tab order missing=${JSON.stringify(tabs.missing)}`);
    if (tabs.ringFailures.length) errors.push(`focus ring missing=${JSON.stringify(tabs.ringFailures)}`);
    if (tabs.iframeTrap) errors.push('focus trapped inside iframe');

    // Skip link must move focus to #main without changing SPA route or replacing the view.
    if (routeDef.name !== 'embed.html') {
      const expectedHash = hashPart !== undefined ? '#' + hashPart : '';
      await page.evaluate(`document.querySelector('.skip-link')?.focus()`);
      await page.pressKey('Enter');
      await sleep(40);
      const skip = await page.evaluate(`(() => ({
        hash: location.hash,
        activeId: document.activeElement?.id || '',
        viewPresent: !!document.querySelector(${JSON.stringify(routeDef.sel)}),
      }))()`);
      if (skip.activeId !== 'main') errors.push(`skip link focus target=${skip.activeId}`);
      if (!skip.viewPresent) errors.push('skip link replaced route view');
      if (routeDef.name !== 'embed-demo.html' && skip.hash !== expectedHash) errors.push(`skip link changed hash to ${skip.hash}`);
    }

    // Escape dismisses any overlay (none are persistently open in this static app).
    await page.pressKey('Escape');
    const esc = await page.evaluate(`(() => {
      const overlays = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[popover]')].filter(el => {
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && (el.matches(':popover-open') || el.hasAttribute('open') || el.getAttribute('aria-modal') === 'true');
      });
      return { overlays: overlays.length, focusInDocument: !!document.activeElement && document.contains(document.activeElement) };
    })()`);
    cell.esc = esc;
    if (esc.overlays > 0) errors.push(`Esc did not dismiss overlay (${esc.overlays})`);
    if (!esc.focusInDocument) errors.push('focus left document after Escape');

    // Accessibility tree: landmarks, heading order, names.
    const ax = await page.getAXTree();
    const axInfo = analyzeAxTree(ax, routeDef.name);
    cell.ax = { landmarks: axInfo.landmarks.length, headings: axInfo.headings.length, errors: axInfo.errors };
    if (axInfo.errors.length) errors.push(`AX: ${axInfo.errors.join('; ')}`);

    // Network/console hygiene.
    const expectedHost = new URL(server.baseUrl).host;
    const foreignHosts = page.externalHosts().filter(h => h !== expectedHost);
    if (foreignHosts.length) errors.push(`external hosts=${JSON.stringify(foreignHosts)}`);
    if (page.consoleErrors.length) errors.push(`console errors=${JSON.stringify(page.consoleErrors.slice(0, 3))}`);
    if (page.pageErrors.length) errors.push(`page errors=${JSON.stringify(page.pageErrors.slice(0, 3))}`);
    if (page.failedResponses.length) errors.push(`failed responses=${JSON.stringify(page.failedResponses.slice(0, 3))}`);
    if (page.loadingFailures.length) errors.push(`loading failures=${JSON.stringify(page.loadingFailures.slice(0, 3))}`);
    cell.consoleErrors = page.consoleErrors.length;
    cell.pageErrors = page.pageErrors.length;
    cell.failedResponses = page.failedResponses.length;
    cell.loadingFailures = page.loadingFailures.length;
    cell.externalHosts = foreignHosts;
  } catch (err) {
    errors.push(`exception: ${err.message}`);
  }
  cell.errors = errors;
  cell.ok = errors.length === 0;
  recordMetric({
    scenario: 'matrix_cell',
    route: cell.route, viewport: { width: vp.width, height: vp.height }, theme,
    ok: cell.ok, errors: cell.errors,
    audit: cell.audit || null, zoom: cell.zoom || null,
    tabs: cell.tabs || null, esc: cell.esc || null, ax: cell.ax || null,
    wallMs: cell.wallMs ?? null, resourceEncodedBytes: cell.resourceEncodedBytes ?? null,
    consoleErrors: cell.consoleErrors ?? null, pageErrors: cell.pageErrors ?? null,
    failedResponses: cell.failedResponses ?? null, loadingFailures: cell.loadingFailures ?? null,
    externalHosts: cell.externalHosts ?? [],
  });
  return cell;
}

for (const routeDef of ROUTES) {
  test(`matrix ${routeDef.name}: all 8 widths in light theme pass layout, zoom, tab, AX and network checks`, { timeout: 300000 }, async () => {
    const page = await browser.newPage(MATRIX_WIDTHS[0]);
    const failures = [];
    try {
      for (const theme of MATRIX_THEMES) {
        for (const vp of MATRIX_WIDTHS) {
          const cell = await runMatrixCell(page, routeDef, vp, theme);
          if (!cell.ok) failures.push(`${theme} ${vp.width}x${vp.height}: ${cell.errors.join(' | ')}`);
        }
      }
    } finally {
      await page.dispose();
    }
    assert.equal(failures.length, 0, failures.slice(0, 12).join('\n'));
  });
}

test('design contract: tokens own raw hexes, control state matrix and empty states are present', () => {
  const tokens = fs.readFileSync(path.join(ROOT, 'app/css/tokens.css'), 'utf8');
  const styles = fs.readFileSync(path.join(ROOT, 'app/css/styles.css'), 'utf8');
  const embedCss = fs.readFileSync(path.join(ROOT, 'app/css/embed.css'), 'utf8');
  const passport = fs.readFileSync(path.join(ROOT, 'app/js/views/passport.js'), 'utf8');
  const embedView = fs.readFileSync(path.join(ROOT, 'app/js/views/embed.js'), 'utf8');
  // styles.css/embed.css must not contain literals outside tokens.
  assert.equal(/#[0-9a-fA-F]{6}\b/.test(styles.replace(/\/\*[\s\S]*?\*\//g, '')), false, 'raw hex in styles.css');
  assert.equal(/#[0-9a-fA-F]{6}\b/.test(embedCss), false, 'raw hex in embed.css');
  // Removed anti-patterns.
  for (const [name, text] of [['styles', styles], ['embed', embedCss]]) {
    assert.equal(/clamp\(/.test(text), false, `${name}: clamp() remains`);
    assert.equal(/backdrop-filter/.test(text), false, `${name}: backdrop-filter remains`);
    assert.equal(/eyebrow|card-kicker/.test(text), false, `${name}: kicker remains`);
  }
  assert.equal(/prefers-reduced-motion[\s\S]{0,200}animation-duration:\s*0\.01ms/.test(styles), false, 'wildcard reduced-motion remains');
  // Required browser surfaces from tokens.
  assert.match(styles, /::selection\s*\{[^}]*var\(--color-selection-bg\)/s);
  assert.match(styles, /caret-color\s*:\s*var\(--color-caret\)/);
  assert.match(styles, /scrollbar-color\s*:\s*var\(--color-scrollbar-thumb\)/);
  assert.match(styles, /::-webkit-scrollbar/);
  assert.match(styles, /text-underline-offset/);
  // Control state matrix.
  for (const rule of ['.btn:hover', '.btn:active', '.btn:disabled', '.btn.is-loading', '.btn-error', '.input:hover', '.input:disabled', '[aria-invalid="true"]', '.field-error']) {
    assert.ok(styles.includes(rule), `missing control state rule ${rule}`);
  }
  // Five explicit empty states.
  const emptyStates = (passport.match(/class: 'empty-state'/g) || []).length
    + (embedView.match(/class: 'empty-state'/g) || []).length
    + (fs.readFileSync(path.join(ROOT, 'app/embed-demo.html'), 'utf8').match(/class="empty-state"/g) || []).length;
  assert.ok(emptyStates >= 5, `expected ≥5 empty states, found ${emptyStates}`);
  // Single light theme only: color-scheme light and no dark override block.
  assert.match(tokens, /color-scheme:\s*light/);
  assert.doesNotMatch(tokens, /prefers-color-scheme:\s*dark/);
  assert.match(tokens, /--color-selection-bg:/);
  // Motion rule must preserve state feedback (no global duration wildcard).
  assert.match(styles, /\.spinner[^{]*\{[^}]*animation:\s*none/s);
});

test('emulated media modes: reduced motion, prefers-contrast and forced-colors render cleanly', { timeout: 180000 }, async () => {
  const modes = [
    { name: 'reduced-motion', media: { reducedMotion: 'reduce' }, query: '(prefers-reduced-motion: reduce)' },
    { name: 'prefers-contrast', media: { contrast: 'more' }, query: '(prefers-contrast: more)' },
    { name: 'forced-colors', media: { forcedColors: 'active' }, query: '(forced-colors: active)' },
  ];
  const failures = [];
  for (const mode of modes) {
    const page = await browser.newPage({ width: 390, height: 844 });
    try {
      await page.setEmulatedMedia({ colorScheme: 'light', ...mode.media });
      for (const routeDef of ROUTES) {
        for (const vp of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
          await page.setViewport(vp.width, vp.height);
          await page.setEmulatedMedia({ colorScheme: 'light', ...mode.media });
          const target = routeDef.url(server.baseUrl);
          const [pathPart, hashPart] = target.split('#');
          const url = `${pathPart}?media=${mode.name}-${routeDef.name}-${vp.width}${hashPart !== undefined ? '#' + hashPart : ''}`;
          const nav = await page.navigate(url, routeDef.sel);
          if (routeDef.name === 'embed-route' || routeDef.name === 'embed-demo.html') await sleep(400);
          else await sleep(60);
          const audit = await page.evaluate(matrixAuditScript(vp.width));
          const matches = await page.evaluate(`matchMedia(${JSON.stringify(mode.query)}).matches`);
          const motion = mode.name === 'reduced-motion'
            ? await page.evaluate(`(() => {
                const b = document.querySelector('.btn');
                const cs = b ? getComputedStyle(b) : null;
                return {
                  scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior,
                  transitionDuration: cs ? cs.transitionDuration : null,
                  cursor: cs ? cs.cursor : null,
                  opacity: cs ? cs.opacity : null,
                };
              })()`)
            : null;
          const errs = [];
          if (!matches) errs.push('media query not active');
          if (audit.horizontalOverflow) errs.push(`overflow=${audit.scrollWidth}`);
          if (audit.clipped.length) errs.push(`clipped=${audit.clipped.length}`);
          if (audit.overlaps.length) errs.push(`overlaps=${audit.overlaps.length}`);
          if (mode.name === 'reduced-motion' && motion) {
            if (motion.scrollBehavior !== 'auto') errs.push(`reduced motion scroll=${motion.scrollBehavior}`);
            if (motion.transitionDuration && motion.transitionDuration !== '0s') errs.push(`reduced motion transition=${motion.transitionDuration}`);
          }
          const expectedHost = new URL(server.baseUrl).host;
          const foreign = page.externalHosts().filter(h => h !== expectedHost);
          if (foreign.length) errs.push(`external=${foreign.join(',')}`);
          if (page.consoleErrors.length) errs.push(`console=${page.consoleErrors.length}`);
          if (page.pageErrors.length) errs.push(`page=${page.pageErrors.length}`);
          if (page.failedResponses.length) errs.push(`failed=${page.failedResponses.length}`);
          recordMetric({
            scenario: 'media_mode_cell', mode: mode.name, route: routeDef.name,
            viewport: vp, ok: errs.length === 0, errors: errs,
            wallMs: nav.wallMs, horizontalOverflow: audit.horizontalOverflow,
            clipped: audit.clipped.length, overlaps: audit.overlaps.length,
            mediaMatches: matches, motion,
          });
          if (errs.length) failures.push(`${mode.name} ${routeDef.name} ${vp.width}: ${errs.join(' | ')}`);
        }
      }
    } finally {
      await page.dispose();
    }
  }
  assert.equal(failures.length, 0, failures.slice(0, 12).join('\n'));
});

test('inline validation and the 5 empty states are blame-free, linked and announced', { timeout: 60000 }, async () => {
  const page = await browser.newPage({ width: 390, height: 844 });
  try {
    await page.send('Storage.clearDataForOrigin', {
      origin: new URL(server.baseUrl).origin, storageTypes: 'all',
    });
    await page.navigate(`${server.baseUrl}/index.html?qa=validation#/passport`, '.view-passport');
    await sleep(100);
    const initial = await page.evaluate(`(() => {
      const empties = [...document.querySelectorAll('.empty-state')].map(e => e.textContent.replace(/\\s+/g, ' ').trim());
      return { empties };
    })()`);
    assert.ok(initial.empties.some(t => t.includes('No photo selected yet')), JSON.stringify(initial.empties));
    assert.ok(initial.empties.some(t => t.includes('Your Care Passport will appear here')), JSON.stringify(initial.empties));
    assert.ok(initial.empties.some(t => t.includes('No ledger events yet')), JSON.stringify(initial.empties));

    const validation = await page.evaluate(`(() => {
      const el = document.getElementById('f-age_months');
      const err = document.getElementById('e-age_months');
      el.value = '999';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        text: err.textContent,
        invalid: el.getAttribute('aria-invalid'),
        describedby: el.getAttribute('aria-describedby'),
        live: err.getAttribute('aria-live'),
      };
    })()`);
    assert.match(validation.text, /Use a value from 0 to 255\./);
    assert.equal(validation.invalid, 'true');
    assert.ok(validation.describedby.includes('e-age_months'));
    assert.equal(validation.live, 'polite');

    await page.clickByText('Use synthetic sample');
    await page.waitFor(`!!document.querySelector('.photo-preview')`, { message: 'sample preview' });
    await page.clickByText('Run live check', '#profile-form button[type="submit"]');
    await page.waitFor(`!!document.querySelector('.estimate-number')`, { message: 'estimate rendered' });
    await page.clickByText('Pay RM9.00 — simulated');
    await page.waitFor(`document.querySelector('#result-section')?.textContent.includes('No check-in photo selected')`,
      { message: 'check-in empty state' });

    // Iframe validation.
    await page.navigate(`${server.baseUrl}/embed.html?qa=embed-validation`, '.embed-card');
    const embedValidation = await page.evaluate(`(() => {
      const el = document.getElementById('embed-age');
      const err = document.getElementById('embed-age-error');
      el.value = '999';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        text: err.textContent,
        invalid: el.getAttribute('aria-invalid'),
        describedby: el.getAttribute('aria-describedby'),
        live: err.getAttribute('aria-live'),
        inputFont: parseFloat(getComputedStyle(el).fontSize),
        bodyFont: parseFloat(getComputedStyle(document.body).fontSize),
      };
    })()`);
    assert.match(embedValidation.text, /Use an age from 0 to 255 months\./);
    assert.equal(embedValidation.invalid, 'true');
    assert.ok(embedValidation.describedby.includes('embed-age-error'));
    assert.equal(embedValidation.live, 'polite');
    assert.ok(embedValidation.inputFont >= 16);
    assert.ok(embedValidation.bodyFont >= 16);

    // Embed route + host demo initial receipt empty states.
    await page.navigate(`${server.baseUrl}/index.html?qa=embed-empty#/embed`, '.view-embed');
    await sleep(450);
    const embedEmpty = await page.evaluate(`document.body.innerText`);
    assert.ok(embedEmpty.includes('No receipt yet'), 'embed route receipt empty state');
    await page.navigate(`${server.baseUrl}/embed-demo.html?qa=demo-empty`, '#pawpilot-frame');
    await sleep(450);
    const demoEmpty = await page.evaluate(`document.body.innerText`);
    assert.ok(demoEmpty.includes('No receipt yet'), 'embed-demo receipt empty state');
    assert.equal(page.consoleErrors.length, 0, JSON.stringify(page.consoleErrors));
    assert.equal(page.pageErrors.length, 0, JSON.stringify(page.pageErrors));
    recordMetric({
      scenario: 'validation_empty_states', ok: true,
      passport_validation: validation, embed_validation: embedValidation,
      empty_states: ['passport photo', 'passport result', 'passport ledger', 'passport check-in', 'embed receipt'],
    });
  } finally {
    await page.dispose();
  }
});

// ---------------------------------------------------------------------------
// Rendered copy / layout / state gate (fails before the home, embed, copy and
// single-light-theme fixes; passes after).
// ---------------------------------------------------------------------------
function parseRgba(str) {
  const m = String(str).match(/rgba?\(([^)]+)\)/);
  if (!m) throw new Error('unparseable color: ' + str);
  const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}
function blendRgb(fg, bg, a = 1) {
  const alpha = Math.max(0, Math.min(1, a));
  return [fg[0] * alpha + bg[0] * (1 - alpha), fg[1] * alpha + bg[1] * (1 - alpha), fg[2] * alpha + bg[2] * (1 - alpha)];
}
function luminanceRgb([r, g, b]) {
  const ch = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}
function contrastRgb(a, b) {
  const la = luminanceRgb(a), lb = luminanceRgb(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

async function readButtonStyle(page, selector) {
  return page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const cs = getComputedStyle(el);
    function parse(c) {
      const m = c.match(/rgba?\\(([^)]+)\\)/);
      if (!m) return null;
      const p = m[1].split(/[,\\s/]+/).filter(Boolean).map(Number);
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    }
    function over(top, bottom) {
      const a = top.a + bottom.a * (1 - top.a);
      if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
      return {
        r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
        g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
        b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
        a,
      };
    }
    const ancestors = [];
    for (let n = el.parentElement; n; n = n.parentElement) ancestors.unshift(n);
    let parentBg = { r: 255, g: 255, b: 255, a: 1 };
    for (const n of ancestors) {
      const bg = parse(getComputedStyle(n).backgroundColor);
      if (bg && bg.a > 0) parentBg = over(bg, parentBg);
    }
    return {
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || '').trim().slice(0, 40),
      color: cs.color, backgroundColor: cs.backgroundColor,
      opacity: Number(cs.opacity), parentBg,
      outlineStyle: cs.outlineStyle, outlineWidth: parseFloat(cs.outlineWidth || '0'),
      focusVisible: el.matches(':focus-visible'),
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
    };
  })()`);
}

function effectiveButtonColors(snap) {
  const fg = parseRgba(snap.color);
  const bg = parseRgba(snap.backgroundColor);
  const parent = [snap.parentBg.r, snap.parentBg.g, snap.parentBg.b];
  const opaque = Math.max(0, Math.min(1, snap.opacity));
  const localBg = blendRgb([bg.r, bg.g, bg.b], parent, bg.a);
  const bgFinal = blendRgb(localBg, parent, opaque);
  const localFg = blendRgb([fg.r, fg.g, fg.b], localBg, fg.a);
  const fgFinal = blendRgb(localFg, parent, opaque);
  return { fg: fgFinal, bg: bgFinal, ratio: contrastRgb(fgFinal, bgFinal) };
}

async function centerOf(page, selector) {
  return page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.max(1, r.left + r.width / 2), y: Math.max(1, r.top + r.height / 2) };
  })()`);
}

async function waitSettled(page, ms = 80) { await sleep(ms); }

async function auditButtonStates(page, selector, label, errors, requireEnabled = true) {
  const snapBase = await readButtonStyle(page, selector);
  if (!snapBase) { if (requireEnabled) errors.push(`${label}: missing ${selector}`); return; }
  const checkRatio = (snap, state, min = 4.5) => {
    const eff = effectiveButtonColors(snap);
    if (eff.ratio + 1e-6 < min) errors.push(`${label} ${state}: contrast ${eff.ratio.toFixed(2)} < ${min}`);
    return eff;
  };
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await waitSettled(page, 30);
  checkRatio(await readButtonStyle(page, selector), 'normal');

  const c = await centerOf(page, selector);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y });
  await waitSettled(page, 50);
  checkRatio(await readButtonStyle(page, selector), 'hover');

  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: 1 });
  await waitSettled(page, 40);
  checkRatio(await readButtonStyle(page, selector), 'active');
  // Release away from the control so no click/navigation fires.
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1, y: 1, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await waitSettled(page, 30);

  await page.send('DOM.enable');
  await page.send('CSS.enable');
  const { root } = await page.send('DOM.getDocument');
  const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
  if (!nodeIds.length) { errors.push(`${label}: focus target missing ${selector}`); return; }
  await page.send('CSS.forcePseudoState', { nodeId: nodeIds[0], forcedPseudoClasses: ['focus-visible'] });
  await waitSettled(page, 30);
  const focusSnap = await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const cs = getComputedStyle(el);
    return { focusVisible: el.matches(':focus-visible'), outlineStyle: cs.outlineStyle, outlineWidth: parseFloat(cs.outlineWidth || '0') };
  })()`);
  await page.send('CSS.forcePseudoState', { nodeId: nodeIds[0], forcedPseudoClasses: [] });
  if (!focusSnap.focusVisible) errors.push(`${label} focus-visible: did not match`);
  if (focusSnap.outlineStyle !== 'solid' || focusSnap.outlineWidth < 2) errors.push(`${label} focus-visible: outline missing (${focusSnap.outlineStyle} ${focusSnap.outlineWidth}px)`);
  checkRatio(await readButtonStyle(page, selector), 'focus-visible');

  // Disabled state on the real element.
  const tag = snapBase.tag;
  await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (${JSON.stringify(tag)} === 'button') el.disabled = true;
    else el.setAttribute('aria-disabled', 'true');
  })()`);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await waitSettled(page, 30);
  checkRatio(await readButtonStyle(page, selector), 'disabled');
  const c2 = await centerOf(page, selector);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c2.x, y: c2.y });
  await waitSettled(page, 40);
  checkRatio(await readButtonStyle(page, selector), 'disabled+hover');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (${JSON.stringify(tag)} === 'button') el.disabled = false;
    else el.removeAttribute('aria-disabled');
    el.blur();
  })()`);
}

test('button computed-style contrast: real anchor/button states pass WCAG AA in light mode', { timeout: 180000 }, async () => {
  const errors = [];
  const page = await browser.newPage({ width: 390, height: 844 });
  try {
    await page.setEmulatedMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      await page.setViewport(vp.width, vp.height);
      await page.setEmulatedMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

      await page.navigate(`${server.baseUrl}/index.html?qa=contrast-home-${vp.width}#/`, '.view-home');
      await auditButtonStates(page, 'a.btn-primary', `home ${vp.width} a.btn-primary`, errors);
      await auditButtonStates(page, 'a.btn-secondary', `home ${vp.width} a.btn-secondary`, errors);

      await page.navigate(`${server.baseUrl}/index.html?qa=contrast-passport-${vp.width}#/passport`, '.view-passport');
      await auditButtonStates(page, 'button.btn-primary', `passport ${vp.width} button.btn-primary`, errors);
      await auditButtonStates(page, 'button.btn-secondary', `passport ${vp.width} button.btn-secondary`, errors);
      await auditButtonStates(page, 'button.btn-ghost', `passport ${vp.width} button.btn-ghost`, errors);

      await page.navigate(`${server.baseUrl}/embed.html?qa=contrast-embed-${vp.width}`, '.embed-card');
      await page.waitFor(`!!document.querySelector('.embed-card .btn-primary')`, { message: 'embed buttons' });
      await auditButtonStates(page, '.embed-card .btn-primary', `embed.html ${vp.width} .btn-primary`, errors);
      await auditButtonStates(page, '.embed-card .btn-secondary', `embed.html ${vp.width} .btn-secondary`, errors);

      await page.navigate(`${server.baseUrl}/embed-demo.html?qa=contrast-demo-${vp.width}`, '#pawpilot-frame');
      await auditButtonStates(page, 'a.btn-ghost', `embed-demo ${vp.width} a.btn-ghost`, errors);
      await auditButtonStates(page, '#copy-snippet', `embed-demo ${vp.width} #copy-snippet`, errors);
    }
  } finally {
    await page.dispose();
  }
  assert.equal(errors.length, 0, errors.slice(0, 20).join('\n'));
});

test('rendered copy & layout: 8 surfaces light-only, complete home, clean embed, no private jargon, no overflow/clipping', { timeout: 240000 }, async () => {
  const forbiddenJargon = /\bPRD\b|Motor\s+C|Motor\s+[A-Z]\b|\bADR-\d+\b|\bTask\s+\d+\b|fallback_honest_|PROJECT_STATE|context\/raw|INSUFFICIENT_POSITIVES_FIXTURE_DESCRIPTIVE_ONLY|SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE/i;
  const surfaces = [
    ['home', '/index.html#/'], ['passport', '/index.html#/passport'], ['transparency', '/index.html#/transparency'],
    ['anti-abuse', '/index.html#/anti-abuse'], ['embed', '/index.html#/embed'], ['model', '/index.html#/model'],
    ['embed.html', '/embed.html'], ['embed-demo.html', '/embed-demo.html'],
  ];
  const selFor = { home: '.view-home', passport: '.view-passport', transparency: '.view-transparency', 'anti-abuse': '.view-antibot', embed: '.view-embed', model: '.view-model', 'embed.html': '.embed-card', 'embed-demo.html': '#pawpilot-frame' };
  const errors = [];
  const page = await browser.newPage({ width: 390, height: 844 });
  try {
    for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      await page.setViewport(vp.width, vp.height);
      // Emulate an OS dark preference: the site must stay light (single light theme).
      await page.setEmulatedMedia({ colorScheme: 'dark' });
      for (const [name, route] of surfaces) {
        const url = `${server.baseUrl}${route}`;
        const hashIdx = url.indexOf('#');
        const q = `qa=copy-${vp.width}-${name}`;
        const full = hashIdx >= 0 ? `${url.slice(0, hashIdx)}?${q}${url.slice(hashIdx)}` : `${url}?${q}`;
        await page.navigate(full, selFor[name], { timeout: 30000 });
        if (name === 'embed' || name === 'embed-demo.html') { await waitForEmbedFrame(page); await sleep(220); }
        else await sleep(120);
        const audit = await page.evaluate(matrixAuditScript(vp.width));
        const info = await page.evaluate(`(() => {
          const q = (s) => [...document.querySelectorAll(s)];
          const text = document.body.innerText;
          const lines = text.split('\\n').map(l => l.trim()).filter(Boolean);
          const desc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
          return {
            title: document.title,
            desc,
            text,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            colorScheme: getComputedStyle(document.documentElement).colorScheme,
            homeSections: document.querySelectorAll('.view-home > section').length,
            howItWorks: !!document.querySelector('section[aria-label="How it works"]'),
            htmlText: document.documentElement.innerText,
            badNullLine: lines.some(l => l === 'null' || l === 'undefined' || l === 'NaN'),
            attrs: [...q('[aria-label]'), ...q('[placeholder]'), ...q('img[alt]'), ...q('[title]')].map(e => ({
              kind: e.hasAttribute('aria-label') ? 'aria-label' : e.hasAttribute('placeholder') ? 'placeholder' : e.hasAttribute('alt') ? 'alt' : 'title',
              value: e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('alt') || e.getAttribute('title') || '',
            })).filter(x => x.value),
            embed: ${JSON.stringify(name)} === 'embed.html' ? {
              text: document.querySelector('.embed-card')?.innerText || '',
              payText: document.querySelector('.embed-card .btn-primary')?.innerText || '',
              height: document.querySelector('.embed-card')?.getBoundingClientRect().height || 0,
            } : null,
            snippetHeight: document.querySelector('.json-block.snippet')?.getBoundingClientRect().height || 0,
            tableOverflow: [...document.querySelectorAll('.table-wrap')].map(t => ({ sw: t.scrollWidth, cw: t.clientWidth })).filter(x => x.sw > x.cw + 2),
            badTableCells: [...document.querySelectorAll('table th, table td')]
              .filter(e => e.getClientRects().length)
              .map(e => ({ text: (e.innerText || '').trim().slice(0, 40), width: Math.round(e.getBoundingClientRect().width) }))
              .filter(x => x.width > 0 && x.text.length > 2 && x.width < 42),
            modelM3: (() => {
              const card = [...document.querySelectorAll('.view-model .grid-2 .card')].find(c => c.innerText.includes('M3 — same-pet verifier'));
              if (!card) return null;
              const wrap = card.querySelector('.table-wrap');
              const head = card.querySelector('thead th');
              const first = card.querySelector('tbody tr td');
              return {
                wrapClient: wrap?.clientWidth || 0, wrapScroll: wrap?.scrollWidth || 0,
                thWidth: head?.getBoundingClientRect().width || 0,
                thText: (head?.innerText || '').trim(),
                rowWidth: first?.getBoundingClientRect().width || 0,
                rowText: (first?.innerText || '').trim(),
                rowClass: first?.className || '',
              };
            })(),
            fixtureCardText: [...document.querySelectorAll('.view-model .grid-3 .card')].map(c => c.innerText).find(x => x.includes('FIXTURE_SYNTHETIC')) || '',
            resizeText: document.querySelector('#embed-height')?.innerText || null,
            canvasFrameHeight: document.querySelector('.embed-frame')?.getBoundingClientRect().height || null,
            totals: { fgTexts: lines.length },
          };
        })()`);
        if (info.bodyBg !== 'rgb(250, 246, 237)') errors.push(`${name} ${vp.width}: bodyBg changed under dark emulation ${info.bodyBg}`);
        if (/\bdark\b/i.test(info.colorScheme)) errors.push(`${name} ${vp.width}: colorScheme=${info.colorScheme}`);
        if (!info.title || !info.desc) errors.push(`${name} ${vp.width}: missing title or meta description`);
        if (!info.text.includes('FIXTURE_SYNTHETIC') || !info.text.includes('SIMULATED / SANDBOX')) errors.push(`${name} ${vp.width}: missing honesty labels`);
        if (info.badNullLine) errors.push(`${name} ${vp.width}: literal null/undefined/NaN line in rendered text`);
        if (forbiddenJargon.test(info.text)) errors.push(`${name} ${vp.width}: forbidden internal copy found`);
        for (const a of info.attrs) {
          if (forbiddenJargon.test(a.value) || /^\s*(null|undefined)\s*$/.test(a.value)) errors.push(`${name} ${vp.width}: bad attribute ${a.kind}=${a.value}`);
        }
        if (audit.horizontalOverflow) errors.push(`${name} ${vp.width}: horizontal overflow ${audit.scrollWidth}`);
        if (audit.clipped.length) errors.push(`${name} ${vp.width}: clipped ${JSON.stringify(audit.clipped.slice(0, 3))}`);
        if (audit.overlaps.length) errors.push(`${name} ${vp.width}: overlap ${JSON.stringify(audit.overlaps.slice(0, 2))}`);
        if ((name === 'embed' || name === 'embed.html') && info.tableOverflow.length) errors.push(`${name} ${vp.width}: table overflows ${JSON.stringify(info.tableOverflow)}`);
        if (info.badTableCells.length) errors.push(`${name} ${vp.width}: collapsed table cells ${JSON.stringify(info.badTableCells.slice(0, 5))}`);
        if (name === 'model') {
          const m3 = info.modelM3;
          if (!m3) errors.push(`model ${vp.width}: M3 card missing`);
          else {
            if (m3.wrapScroll > m3.wrapClient + 1) errors.push(`model ${vp.width}: M3 table overflows ${m3.wrapScroll}>${m3.wrapClient}`);
            if (m3.thWidth < 60 || m3.thText !== 'METRIC') errors.push(`model ${vp.width}: M3 first header collapsed ${m3.thWidth}px "${m3.thText}"`);
            if (m3.rowWidth < 60 || m3.rowWidth < 60 || !m3.rowText.includes('n_pos pairs')) errors.push(`model ${vp.width}: M3 first cell collapsed ${m3.rowWidth}px "${m3.rowText}"`);
            if (m3.rowClass.includes('num')) errors.push(`model ${vp.width}: M3 text cell got numeric class`);
          }
          if (!info.fixtureCardText.includes('Training rows: 400.') || !info.fixtureCardText.includes('PENDING_DATASET') || !info.fixtureCardText.includes('no raw dataset rows')) errors.push(`model ${vp.width}: fixture card copy incomplete`);
        }
        if (info.snippetHeight > 260) errors.push(`${name} ${vp.width}: snippet too tall ${info.snippetHeight}`);
        if (name === 'home') {
          if (info.homeSections < 2) errors.push(`home ${vp.width}: only ${info.homeSections} section(s) rendered`);
          if (!info.howItWorks) errors.push(`home ${vp.width}: missing How it works section`);
          for (const h of ['What is actually running', 'Care-cost model (M1)', 'A useful look at the photo', 'Transparent to the last sen']) {
            if (!info.text.includes(h)) errors.push(`home ${vp.width}: missing "${h}"`);
          }
          if (info.text.length < 1500) errors.push(`home ${vp.width}: text too short (${info.text.length})`);
        }
        if (name === 'embed.html') {
          if (info.embed.text.includes('null') || info.badNullLine) errors.push(`embed.html ${vp.width}: literal null`);
          if (!info.embed.text.includes('Pay RM9 simulated')) errors.push(`embed.html ${vp.width}: missing pay button`);
          if (!info.embed.text.includes('SIMULATED / SANDBOX — No real charges')) errors.push(`embed.html ${vp.width}: missing simulated label`);
        }
        if (name === 'embed') {
          if (!/^pawpilot:resize → \d+px$/.test(info.resizeText || '')) errors.push(`embed ${vp.width}: resize status "${info.resizeText}"`);
          if (!info.canvasFrameHeight || info.canvasFrameHeight < 240) errors.push(`embed ${vp.width}: iframe height ${info.canvasFrameHeight}`);
          const frame = await page.attachIframe('/embed');
          const frameText = await frame.evaluate(`document.body.innerText`);
          if (/^\s*null\s*$/m.test(frameText) || frameText.includes('null')) errors.push(`embed ${vp.width}: iframe inner text contains null`);
          if (!frameText.includes('FIXTURE_SYNTHETIC') || !frameText.includes('SIMULATED / SANDBOX')) errors.push(`embed ${vp.width}: iframe missing honesty labels`);
          const frameAudit = await frame.evaluate(matrixAuditScript(vp.width));
          if (frameAudit.horizontalOverflow) errors.push(`embed ${vp.width}: iframe horizontal overflow ${frameAudit.scrollWidth}`);
          if (frameAudit.clipped.length) errors.push(`embed ${vp.width}: iframe clipped ${JSON.stringify(frameAudit.clipped.slice(0,2))}`);
        }
        if (name === 'embed-demo.html') {
          if (!info.resizeText || !/^pawpilot:resize → \d+px$/.test(info.resizeText)) errors.push(`embed-demo ${vp.width}: resize status "${info.resizeText}"`);
          if (!info.text.includes('No receipt yet')) errors.push(`embed-demo ${vp.width}: receipt empty state missing`);
        }
      }
    }

    // Embed interactive states at 390x844: validation error -> valid -> simulated receipt.
    await page.setViewport(390, 844);
    await page.setEmulatedMedia({ colorScheme: 'dark' });
    await page.navigate(`${server.baseUrl}/embed.html?qa=embed-states`, '.embed-card');
    const badAge = await page.evaluate(`(() => {
      const el = document.getElementById('embed-age');
      el.value = '999'; el.dispatchEvent(new Event('input', { bubbles: true }));
      return { err: document.getElementById('embed-age-error').textContent, invalid: el.getAttribute('aria-invalid') };
    })()`);
    if (badAge.err !== 'Use an age from 0 to 255 months.' || badAge.invalid !== 'true') errors.push(`embed error state: ${JSON.stringify(badAge)}`);
    await page.evaluate(`window.__receiptMsgs = 0; window.addEventListener('message', e => { if (e.data && e.data.type === 'pawpilot:receipt') window.__receiptMsgs++; });`);
    await page.clickByText('Pay RM9 simulated');
    await sleep(100);
    const invalidPayMsgs = await page.evaluate(`window.__receiptMsgs`);
    if (invalidPayMsgs !== 0) errors.push(`invalid age emitted ${invalidPayMsgs} receipt messages`);
    const invalidPayReceiptUi = await page.evaluate(`document.querySelector('.embed-card').innerText`);
    if (invalidPayReceiptUi.includes('Receipt RCPT-')) errors.push('invalid age rendered a receipt box');
    const afterFix = await page.evaluate(`(() => {
      const el = document.getElementById('embed-age');
      el.value = '24'; el.dispatchEvent(new Event('input', { bubbles: true }));
      const err = document.getElementById('embed-age-error');
      return { err: err.textContent, invalid: el.getAttribute('aria-invalid') };
    })()`);
    if (afterFix.err !== '' || afterFix.invalid !== null) errors.push(`embed valid state: ${JSON.stringify(afterFix)}`);
    await page.clickByText('Pay RM9 simulated');
    await page.waitFor(`document.querySelector('.embed-card')?.innerText.includes('Receipt ')`, { message: 'embed receipt' });
    const paid = await page.evaluate(`(() => ({
      text: document.querySelector('.embed-card').innerText,
      disabledStyle: getComputedStyle(document.querySelector('.embed-card .btn-primary')).backgroundColor,
    }))()`);
    if (paid.text.includes('null')) errors.push('embed paid state contains literal null');
    if (!paid.text.includes('SIMULATED / SANDBOX — No real charges')) errors.push('embed paid state missing simulated label');
    if (page.consoleErrors.length || page.pageErrors.length) errors.push(`console/page errors ${JSON.stringify(page.consoleErrors.concat(page.pageErrors))}`);
    await auditDesktopLayout();
  } finally {
    await page.dispose();
  }
  assert.equal(errors.length, 0, errors.slice(0, 30).join('\n'));
});

// ---------------------------------------------------------------------------
// Desktop layout gate: 8 surfaces at 1280×800, 1440×900 and 1920×1080.
// Fails before the desktop layout fixes (clipped tables, stretched cards,
// 3-column Passport form) and passes after.
// ---------------------------------------------------------------------------
async function auditDesktopLayout() {
  const desktop = [
    { width: 1280, height: 800 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
  ];
  const errors = [];
  const page = await browser.newPage({ width: 1280, height: 800 });
  try {
    await page.setEmulatedMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    for (const vp of desktop) {
      await page.setViewport(vp.width, vp.height);
      for (const routeDef of ROUTES) {
        const target = routeDef.url(server.baseUrl);
        const [pathPart, hashPart] = target.split('#');
        const sep = pathPart.includes('?') ? '&' : '?';
        const url = `${pathPart}${sep}desktop=${encodeURIComponent(routeDef.name)}-${vp.width}${hashPart !== undefined ? '#' + hashPart : ''}`;
        await page.navigate(url, routeDef.sel, { timeout: 30000 });
        if (routeDef.name === 'embed-route' || routeDef.name === 'embed-demo.html') { await waitForEmbedFrame(page); await sleep(180); }
        else await sleep(80);
        const audit = await page.evaluate(matrixAuditScript(vp.width));
        const info = await page.evaluate(`(() => {
          const visible = el => {
            const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
            return el.getClientRects().length && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          };
          const tableOver = [...document.querySelectorAll('.table-wrap')].filter(visible).map(w => ({
            head: (w.querySelector('thead th')?.innerText || '').trim().slice(0, 30),
            sw: w.scrollWidth, cw: w.clientWidth,
          })).filter(x => x.sw > x.cw + 1);
          const cardGaps = [...document.querySelectorAll('.card')].filter(visible).map(card => {
            const cs = getComputedStyle(card);
            const r = card.getBoundingClientRect();
            const padBottom = parseFloat(cs.paddingBottom || '0');
            const kids = [...card.children].filter(visible);
            const lastBottom = kids.length ? Math.max(...kids.map(k => k.getBoundingClientRect().bottom)) : r.top;
            return {
              head: (card.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
              gap: Math.round(r.bottom - padBottom - lastBottom),
              h: Math.round(r.height),
            };
          }).filter(x => x.gap > 48);
          const form = document.querySelector('.form-grid');
          const formCols = form && visible(form) ? getComputedStyle(form).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
          const badCells = [...document.querySelectorAll('table th, table td')].filter(visible).map(c => ({
            text: (c.innerText || '').trim().slice(0, 30), w: Math.round(c.getBoundingClientRect().width),
          })).filter(x => x.w > 0 && x.text.length > 2 && x.w < 42);
          const planTables = [...document.querySelectorAll('.view-transparency .split-tables table')].map(el => Math.round(el.getBoundingClientRect().top));
          const verdictStack = document.querySelector('.verdict-out .verdict-stack');
          const riskTop = [...document.querySelectorAll('.verdict-out h4')].find(h => h.innerText.includes('Risk score'))?.getBoundingClientRect().top || 0;
          const noteBottom = [...document.querySelectorAll('.verdict-out p')].find(p => p.innerText.includes('Signals use bounded buckets'))?.getBoundingClientRect().bottom || 0;
          const text = document.body.innerText;
          const lines = text.split('\\n').map(l => l.trim()).filter(Boolean);
          const badLines = lines.filter(l => /^(null|undefined|NaN|\\[object Object\\])$/.test(l) || /\\bPRD\\b|Motor\\s+C|fallback_honest_/i.test(l));
          return {
            planTablesAligned: planTables.length < 2 || Math.abs(planTables[0] - planTables[1]) <= 2,
            verdictStacked: !!verdictStack && getComputedStyle(verdictStack).flexDirection === 'column' && riskTop >= noteBottom - 1,
            bodyBg: getComputedStyle(document.body).backgroundColor,
            colorScheme: getComputedStyle(document.documentElement).colorScheme,
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
            tableOver, cardGaps, formCols, badCells, badLines,
            viewport: innerWidth,
          };
        })()`);
        const tag = `${routeDef.name} ${vp.width}x${vp.height}`;
        if (info.bodyBg !== 'rgb(250, 246, 237)' || info.colorScheme !== 'light') errors.push(`${tag}: theme changed ${info.bodyBg}/${info.colorScheme}`);
        if (info.overflowX) errors.push(`${tag}: horizontal overflow`);
        if (audit.clipped.length) errors.push(`${tag}: clipped ${JSON.stringify(audit.clipped.slice(0, 3))}`);
        if (audit.overlaps.length) errors.push(`${tag}: overlap ${JSON.stringify(audit.overlaps.slice(0, 3))}`);
        if (audit.horizontalOverflow) errors.push(`${tag}: matrix overflow ${audit.scrollWidth}`);
        if (info.badCells.length) errors.push(`${tag}: collapsed table cells ${JSON.stringify(info.badCells.slice(0, 4))}`);
        if (info.tableOver.length) errors.push(`${tag}: tables require horizontal scroll ${JSON.stringify(info.tableOver.slice(0, 4))}`);
        if (info.cardGaps.length) errors.push(`${tag}: stretched card gaps ${JSON.stringify(info.cardGaps.slice(0, 3))}`);
        if (routeDef.name === 'passport' && info.formCols > 2) errors.push(`${tag}: Passport form ${info.formCols} columns (max 2)`);
        if (routeDef.name === 'transparency' && !info.planTablesAligned) errors.push(`${tag}: Planning-case tables misaligned`);
        if (routeDef.name === 'anti-abuse' && !info.verdictStacked) errors.push(`${tag}: Verdict signals/risk not stacked`);
        if (info.badLines.length) errors.push(`${tag}: bad text ${JSON.stringify(info.badLines.slice(0, 3))}`);
        if (page.consoleErrors.length || page.pageErrors.length || page.failedResponses.length || page.loadingFailures.length) {
          errors.push(`${tag}: console/network errors ${JSON.stringify({c: page.consoleErrors.slice(0,2), p: page.pageErrors.slice(0,2), f: page.failedResponses.slice(0,2), l: page.loadingFailures.slice(0,2)})}`);
        }
        if (page.petfinderRequests().length) errors.push(`${tag}: requested petfinder.my`);
      }
    }
  } finally {
    await page.dispose();
  }
  assert.equal(errors.length, 0, errors.slice(0, 30).join('\n'));
}

