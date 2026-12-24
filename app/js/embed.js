// Sandboxed iframe content: same core modules + same runtime artifacts, compact UI.
import { loadArtifacts } from './data-loader.js';
import { extractFeatures } from '../core/contract.js';
import { predict } from '../core/gbdt.js';
import { imageCanvasFeatures } from '../core/photo.js';
import { hammingDistanceHex } from '../core/dhash.js';
import { appendEvent, makeReceiptId, makePetRef, makeRescuerRef } from '../core/ledger.js';
import { defaultAssumptions, computeSplitScenario } from '../core/economics.js';
import { renderSyntheticPet } from '../core/samples.js';
import { fmtRM, fmtPct, shortHash, icon } from './dom.js';

const root = document.getElementById('embed-root');
let data;
let ledger = [];

function post(type, payload) {
  try { parent.postMessage({ type, ...payload }, '*'); } catch { /* no parent */ }
}
function resize() {
  const hgt = Math.ceil(document.documentElement.scrollHeight);
  post('pawpilot:resize', { height: hgt });
}

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, String(v));
  }
  for (const k of kids) {
    if (k === null || k === undefined) continue;
    if (k instanceof Node) e.appendChild(k);
    else e.appendChild(document.createTextNode(String(k)));
  }
  return e;
}

function build() {
  const contract = data.contract;
  const parity = data.parity.raw_input;
  const baseRaw = { ...parity };
  const sample = renderSyntheticPet('catA');
  const diag = imageCanvasFeatures(sample.data, sample.width, sample.height, {
    darkThreshold: data.metrics.error_analysis?.image_diagnostics?.dark_luma_threshold ?? 60,
    blurThreshold: data.metrics.error_analysis?.image_diagnostics?.blurry_sharpness_threshold ?? 10,
  });
  let result = null;
  let receipt = null;

  const out = el('div', { class: 'embed-out', 'aria-live': 'polite' });
  const speciesSel = el('select', { class: 'select', id: 'embed-species', 'aria-label': 'Species' },
    el('option', { value: 'cat' }, 'Cat'), el('option', { value: 'dog' }, 'Dog'));
  speciesSel.value = baseRaw.species;
  const ageError = el('p', { class: 'field-error', id: 'embed-age-error', 'aria-live': 'polite' });
  const ageInput = el('input', { class: 'input', id: 'embed-age', type: 'number', min: '0', max: '255', value: String(baseRaw.age_months), 'aria-label': 'Age in months', 'aria-describedby': 'embed-age-hint embed-age-error' });
  function validateAge() {
    const v = Number(ageInput.value);
    const bad = ageInput.value === '' || !Number.isFinite(v) || v < 0 || v > 255;
    if (bad) {
      ageInput.setAttribute('aria-invalid', 'true');
      ageError.textContent = 'Use an age from 0 to 255 months.';
    } else {
      ageInput.removeAttribute('aria-invalid');
      ageError.textContent = '';
    }
    return !bad;
  }
  ageInput.addEventListener('input', validateAge);

  function run() {
    if (!validateAge()) return;
    const raw = { ...baseRaw, species: speciesSel.value, age_months: Number(ageInput.value) };
    const features = extractFeatures(raw, contract);
    const pred = predict(data.model, features);
    const latency = 0.1;
    result = { raw, features, pred, latency };
    const blocks = [
      el('div', { class: 'embed-result' },
        el('div', { class: 'embed-band' },
          el('span', { class: 'small muted' }, 'Estimated care cost · synthetic fixture (FIXTURE_SYNTHETIC)'),
          el('strong', { class: 'embed-price' }, fmtRM(pred.expected_care_cost_rm)),
          el('span', { class: 'small' }, `P10 ${fmtRM(pred.band_p10_rm)} – P90 ${fmtRM(pred.band_p90_rm)} · long-stay ${fmtPct(pred.long_stay_probability, 1)}`)),
        el('div', { class: 'embed-meta small muted' },
          el('div', { class: 'embed-meta-line' }, 'dHash ', el('code', { class: 'hash' }, diag.dhashHex)),
          el('div', { class: 'embed-meta-line' }, `M3 reference · model ${shortHash(data.metadata.model_hash, 8, 4)} · FIXTURE_SYNTHETIC`))),
      el('p', { class: 'small muted embed-disclaimer' }, 'Estimate, not veterinary advice. The cost-model gate failed on the synthetic fixture, so cost is shown as a P10–P90 band plus a care checklist.'),
      receipt ? el('div', { class: 'callout callout-ok', role: 'status' },
        icon('check', 'status-icon'),
        el('div', {}, el('strong', {}, `Receipt ${receipt.receipt_id}`),
          el('p', { class: 'small' }, 'SIMULATED / SANDBOX — No real charges.'))) : null,
      el('div', { class: 'cta-row' },
        el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: pay }, 'Pay RM9 simulated'),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: run }, 'Re-run estimate')),
    ].filter(Boolean);
    out.replaceChildren(...blocks);
    resize();
  }

  function pay() {
    if (!result) run();
    if (receipt) {
      // Idempotent: same idempotency key returns the existing event.
      receipt = ledger.find(e => e.idempotency_key === 'embed:passport');
    } else {
      const key = 'embed:passport';
      const scen = computeSplitScenario(data.unitEconomics, defaultAssumptions(data.unitEconomics), false);
      const perTicket = Math.max(1, scen.purchases);
      const res = appendEvent(ledger, {
        event_type: 'PASSPORT_PAID', idempotency_key: key, created_at: new Date().toISOString(),
        amount_rm: Number(data.unitEconomics.inputs.ticket_rm),
        split: {
          platform_rm: Number((scen.petfinder_rm / perTicket).toFixed(2)),
          care_day_rm: Number((scen.care_pool_rm / perTicket).toFixed(2)),
          care_days: Number((scen.care_pool_rm / perTicket / data.unitEconomics.inputs.care_day_cost_rm).toFixed(4)),
        },
        payment: { provider: 'mock-simulated', payment_ref: 'sim_embed', fee_rm: 0, live: false },
        pet_ref: makePetRef(diag.dhashHex), rescuer_ref: makeRescuerRef('embed-mock'),
        receipt_id: makeReceiptId(key),
      });
      ledger = res.events;
      receipt = res.event;
      post('pawpilot:receipt', {
        receipt_id: receipt.receipt_id,
        amount_rm: receipt.amount_rm,
        currency: receipt.currency,
        simulation: receipt.simulation,
        event_id: receipt.event_id,
      });
    }
    run();
  }

  const card = el('div', { class: 'embed-card' },
    el('div', { class: 'embed-head' },
      el('div', {},
        el('h1', {}, 'Live cost estimate')),
      el('span', { class: 'badge badge-warn' }, icon('alert', 'badge-icon'), 'FIXTURE_SYNTHETIC')),
    el('div', { class: 'embed-form' },
      el('div', { class: 'field' }, el('label', { for: 'embed-species' }, 'Species'), speciesSel),
      el('div', { class: 'field' }, el('label', { for: 'embed-age' }, 'Age (months)'), ageInput, ageError, el('p', { class: 'small muted', id: 'embed-age-hint' }, '0–255 months')),
      el('div', { class: 'field field-btn' }, el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: run }, 'Run live check'))),
    out,
    el('div', { class: 'embed-foot small muted' },
      'Images processed locally — never uploaded. ',
      el('span', { class: 'badge badge-warn' }, icon('alert', 'badge-icon'), 'SIMULATED / SANDBOX — No real charges')));
  root.replaceChildren(card);
  run();
  root.removeAttribute('aria-busy');
}

async function boot() {
  try {
    data = await loadArtifacts();
    build();
    if ('ResizeObserver' in window) {
      new ResizeObserver(() => resize()).observe(document.body);
    }
    window.addEventListener('resize', resize);
    setTimeout(resize, 60);
  } catch (err) {
    root.replaceChildren(el('div', { class: 'callout callout-danger', role: 'alert' },
      icon('x', 'status-icon'),
      el('div', {}, el('strong', {}, 'Embed could not load its data.'), el('p', { class: 'small' }, err.message || ''))));
    root.removeAttribute('aria-busy');
    resize();
  }
}
boot();
