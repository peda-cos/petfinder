// Sandboxed iframe content: same core modules + same runtime artifacts, compact UI.
import { loadArtifacts } from './data-loader.js';
import { extractFeatures } from '../core/contract.js';
import { predict } from '../core/gbdt.js';
import { imageCanvasFeatures } from '../core/photo.js';
import { appendEvent, makeReceiptId, makePetRef, makeRescuerRef } from '../core/ledger.js';
import { defaultAssumptions, computeSplitScenario } from '../core/economics.js';
import { renderSyntheticPet } from '../core/samples.js';
import { h, fmtRM, fmtPct, shortHash, icon } from './dom.js';

const root = document.getElementById('embed-root');
let data;
let ledger = [];

function post(type, payload) {
  if (window.parent === window) return;
  const targetOrigin = (window.location.ancestorOrigins && window.location.ancestorOrigins[0])
    || new URL(document.baseURI).origin;
  parent.postMessage({ type, ...payload }, targetOrigin);
}
function resize() {
  const hgt = Math.ceil(document.documentElement.scrollHeight);
  if (hgt <= 0) return;
  post('pawpilot:resize', { height: hgt });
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
  let receipt = null;

  const out = h('div', { class: 'embed-out', 'aria-live': 'polite' });
  const speciesSel = h('select', { class: 'select', id: 'embed-species', 'aria-label': 'Species' },
    h('option', { value: 'cat' }, 'Cat'), h('option', { value: 'dog' }, 'Dog'));
  speciesSel.value = baseRaw.species;
  const ageError = h('p', { class: 'field-error', id: 'embed-age-error', 'aria-live': 'polite' });
  const ageInput = h('input', { class: 'input', id: 'embed-age', type: 'number', min: '0', max: '255', value: String(baseRaw.age_months), 'aria-label': 'Age in months', 'aria-describedby': 'embed-age-hint embed-age-error' });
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

  function computeEstimate() {
    if (!validateAge()) return null;
    const raw = { ...baseRaw, species: speciesSel.value, age_months: Number(ageInput.value) };
    const features = extractFeatures(raw, contract);
    return predict(data.model, features);
  }

  function renderBlocks(pred) {
    const blocks = [
      h('div', { class: 'embed-result' },
        h('div', { class: 'embed-band' },
          h('span', { class: 'small muted' }, 'Estimated care cost · synthetic fixture (FIXTURE_SYNTHETIC)'),
          h('strong', { class: 'embed-price' }, fmtRM(pred.expected_care_cost_rm)),
          h('span', { class: 'small' }, `P10 ${fmtRM(pred.band_p10_rm)} – P90 ${fmtRM(pred.band_p90_rm)} · long-stay ${fmtPct(pred.long_stay_probability, 1)}`)),
        h('div', { class: 'embed-meta small muted' },
          h('div', { class: 'embed-meta-line' }, 'dHash ', h('code', { class: 'hash' }, diag.dhashHex)),
          h('div', { class: 'embed-meta-line' }, `M3 reference · model ${shortHash(data.metadata.model_hash, 8, 4)} · FIXTURE_SYNTHETIC`))),
      h('p', { class: 'small muted embed-disclaimer' }, 'Estimate, not veterinary advice. The cost-model gate failed on the synthetic fixture, so cost is shown as a P10–P90 band plus a care checklist.'),
      receipt ? h('div', { class: 'callout callout-ok', role: 'status' },
        icon('check', 'status-icon'),
        h('div', {}, h('strong', {}, `Receipt ${receipt.receipt_id}`),
          h('p', { class: 'small' }, 'SIMULATED / SANDBOX — No real charges.'))) : null,
      h('div', { class: 'cta-row' },
        h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: pay }, 'Pay RM9 simulated'),
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: run }, 'Re-run estimate')),
    ].filter(Boolean);
    out.replaceChildren(...blocks);
    resize();
  }

  function run() {
    const pred = computeEstimate();
    if (pred) renderBlocks(pred);
  }

  function pay() {
    const pred = computeEstimate();
    if (!pred) return;
    if (!receipt) {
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
    renderBlocks(pred);
  }

  const card = h('div', { class: 'embed-card' },
    h('div', { class: 'embed-head' },
      h('div', {},
        h('h1', {}, 'Live cost estimate')),
      h('span', { class: 'badge badge-warn' }, icon('alert', 'badge-icon'), 'FIXTURE_SYNTHETIC')),
    h('div', { class: 'embed-form' },
      h('div', { class: 'field' }, h('label', { for: 'embed-species' }, 'Species'), speciesSel),
      h('div', { class: 'field' }, h('label', { for: 'embed-age' }, 'Age (months)'), ageInput, ageError, h('p', { class: 'small muted', id: 'embed-age-hint' }, '0–255 months')),
      h('div', { class: 'field field-btn' }, h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: run }, 'Run live check'))),
    out,
    h('div', { class: 'embed-foot small muted' },
      'Images processed locally — never uploaded. ',
      h('span', { class: 'badge badge-warn' }, icon('alert', 'badge-icon'), 'SIMULATED / SANDBOX — No real charges')));
  root.replaceChildren(card);
  run();
  root.removeAttribute('aria-busy');
}

async function boot() {
  try {
    data = await loadArtifacts(['contract', 'model', 'metadata', 'metrics', 'unitEconomics', 'parity']);
    build();
    if ('ResizeObserver' in window) {
      new ResizeObserver(() => resize()).observe(document.body);
    }
    window.addEventListener('resize', resize);
    // Re-announce height over the first seconds so late-attaching host listeners never miss resize.
    for (const ms of [60, 250, 750, 2000, 5000]) setTimeout(resize, ms);
  } catch (err) {
    root.replaceChildren(h('div', { class: 'callout callout-danger', role: 'alert' },
      icon('x', 'status-icon'),
      h('div', {}, h('strong', {}, 'Embed could not load its data.'), h('p', { class: 'small' }, err.message || ''))));
    root.removeAttribute('aria-busy');
    resize();
  }
}
boot();
