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

async function sweepRoutes(viewport) {
  const page = await browser.newPage(viewport);
  const results = [];
  try {
    for (const r of ROUTES) {
      const target = r.url(server.baseUrl);
      const [pathPart, hashPart] = target.split('#');
      const freshUrl = `${pathPart}?qa=${encodeURIComponent(r.name)}${hashPart !== undefined ? '#' + hashPart : ''}`;
      const nav = await page.navigate(freshUrl, r.sel);
      if (r.name === 'embed-route' || r.name === 'embed-demo.html') await sleep(450);
      else await sleep(80);
      const info = await page.evaluate(`(() => ({
        textLength: document.body.innerText.length,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        title: document.title,
        iframeSandbox: document.querySelector('iframe')?.getAttribute('sandbox') || null,
        hasFixtureLabel: document.body.innerText.includes('FIXTURE_SYNTHETIC'),
        crossOriginIsolated: window.crossOriginIsolated,
        hasSharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
      }))()`);
      assert.ok(info.textLength > 120, `${r.name} rendered too little text`);
      assert.equal(info.crossOriginIsolated, false, 'browser gate runs without COOP/COEP');
      assert.equal(info.hasSharedArrayBuffer, false, 'single-thread fallback: no SharedArrayBuffer exposed');
      assert.equal(info.overflow, false, `${r.name} horizontal overflow at ${viewport.name}`);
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

    const frame = await page.attachIframe('embed.html');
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
