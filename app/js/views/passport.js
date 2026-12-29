import {
  h, clear, badge, statusBadge, fmtRM, fmtNum, fmtPct, fmtUsdFromRm, table, detailsSummary,
  jsonBlock, shortHash, humanFeature, icon,
} from '../dom.js';
import { loadArtifacts } from '../data-loader.js';
import { extractFeaturesFromCleaned, cleanInputs, descriptionLength } from '../../core/contract.js';
import { hammingDistanceHex } from '../../core/dhash.js';
import { imageCanvasFeatures } from '../../core/photo.js';
import { evaluateAbuseRules, buildTelemetry } from '../../core/abuse.js';
import {
  appendEvent, appendRelease, makeNonce, makeReceiptId, makePetRef, makeRescuerRef, uuidFromSeed,
} from '../../core/ledger.js';
import { defaultAssumptions, computeSplitScenario } from '../../core/economics.js';
import { dwellBucket, tapBucket, velocityBucket } from '../../core/upload.js';
import { renderSyntheticPet } from '../../core/samples.js';

const SIM_LABEL = 'SIMULATED / SANDBOX — No real charges';

function fieldDefs(contract) {
  const out = {};
  for (const d of contract.input_fields) out[d.name] = d;
  return out;
}

function defaultRaw(contract) {
  const raw = {};
  for (const d of contract.input_fields) {
    if (d.type === 'string-enum') {
      const keys = Object.keys(d.enum_map);
      raw[d.name] = (d.name === 'species') ? 'dog' : keys[0];
    } else if (d.type === 'integer') {
      raw[d.name] = d.name === 'quantity' ? 1 : (d.range ? d.range.min : 0);
    } else {
      raw[d.name] = 0;
    }
  }
  raw.gender = 'female';
  raw.health = 'healthy';
  raw.vaccinated = 'yes';
  raw.dewormed = 'yes';
  raw.sterilised = 'yes';
  raw.fur_length = 'short';
  raw.maturity_size = 'medium';
  raw.age_months = 12;
  raw.photo_amt = 0;
  return raw;
}

function selectFor(name, def, value) {
  const keys = Object.keys(def.enum_map);
  return h('select', { class: 'select', id: `f-${name}`, name, 'aria-describedby': `h-${name} e-${name}` },
    keys.map(k => h('option', { value: k, selected: String(value) === k }, k.replace(/_/g, ' '))));
}

function numberFor(name, def, value) {
  const r = def.range || {};
  const step = def.type === 'integer' ? '1' : '0.01';
  return h('input', {
    class: 'input', id: `f-${name}`, name, type: 'number', inputmode: 'decimal',
    min: String(r.min ?? ''), max: String(r.max ?? ''), step, value: value === null || value === undefined ? '' : String(value),
    'aria-describedby': `h-${name} e-${name}`,
  });
}

function fieldWrap(name, label, control, hint) {
  return h('div', { class: 'field' },
    h('label', { for: `f-${name}` }, label),
    control,
    h('p', { class: 'field-error', id: `e-${name}`, 'aria-live': 'polite' }),
    h('p', { class: 'hint', id: `h-${name}` }, hint));
}

function readRawForm(form, contract) {
  const raw = {};
  for (const d of contract.input_fields) {
    if (d.name === 'description_len') continue;
    const el = form.elements[d.name];
    const v = el ? el.value : '';
    if (d.type === 'string-enum') raw[d.name] = v;
    else if (v === '' || v === null || v === undefined) raw[d.name] = null;
    else raw[d.name] = Number(v);
  }
  const textEl = form.elements.description_text;
  raw.description_len = descriptionLength(textEl ? textEl.value : '');
  return raw;
}

function fillForm(form, raw, descriptionText) {
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'description_len') continue;
    const el = form.elements[k];
    if (el) el.value = v === null || v === undefined ? '' : String(v);
  }
  const textEl = form.elements.description_text;
  if (textEl && descriptionText !== undefined) textEl.value = descriptionText;
}

export function renderPassport(ctx) {
  const { data, store } = ctx;
  const { contract, metrics, unitEconomics } = data;
  let model = data.model, metadata = data.metadata;
  const defs = fieldDefs(contract);
  const thresholds = metrics.m4.thresholds;
  let imageDecodeMod = null;
  async function loadImageDecode() {
    if (!imageDecodeMod) imageDecodeMod = await import('../image-decode.js');
    return imageDecodeMod;
  }
  async function ensureModels() {
    if (model && data.modelM3 && metadata) return;
    const loaded = await loadArtifacts(['model', 'modelM3', 'metadata']);
    data.model = model = loaded.model;
    data.modelM3 = loaded.modelM3;
    metadata = loaded.metadata;
  }
  const diagThresholds = metrics.error_analysis?.image_diagnostics || {};
  const darkThreshold = diagThresholds.dark_luma_threshold ?? 60.0;
  const blurThreshold = diagThresholds.blurry_sharpness_threshold ?? 10.0;
  const gate = metrics.m1.gate;
  const fx = unitEconomics.inputs.currency.fx_rm_per_usd;
  const baseScen = computeSplitScenario(unitEconomics, defaultAssumptions(unitEconomics), false);
  const purchases = baseScen.purchases || 1;
  const perTicket = {
    care: baseScen.care_pool_rm / purchases,
    platform: baseScen.petfinder_rm / purchases,
    reserve: baseScen.reserve_rm / purchases,
    review: baseScen.review_rm / purchases,
    sponsorMatch: baseScen.sponsor_match_rm / purchases,
  };
  const careDayCost = Number(unitEconomics.inputs.care_day_cost_rm);
  const ticket = Number(unitEconomics.inputs.ticket_rm);

  const state = store.passport || {
    photo: null, result: null, checkin: null,
    flowStart: performance.now(), checkinStart: null, pointerMoves: 0, clicks: 0, attempts: 0,
    draftRaw: null, draftDescription: null,
  };
  let photoSeq = 0;
  let checkinSeq = 0;
  let viewDisposed = false;
  let runningCheck = false;
  store.passport = state;
  if (!state.flowStart) state.flowStart = performance.now();

  const el = h('div', { class: 'view view-passport' });
  const alerts = h('div', { class: 'alerts', 'aria-live': 'assertive' });
  const photoState = h('div', { class: 'photo-state' });
  const diagOut = h('div', { class: 'diag-out' });
  const ledgerOut = h('div', { class: 'ledger-out' });

  const showAlert = (message, kind = 'danger') => {
    clear(alerts);
    alerts.appendChild(h('div', { class: `callout callout-${kind}`, role: 'alert' },
      icon(kind === 'ok' ? 'check' : 'x', 'status-icon'),
      h('div', {}, message)));
  };
  const clearAlert = () => clear(alerts);

  el.addEventListener('pointermove', () => { state.pointerMoves++; }, { passive: true });
  el.addEventListener('click', () => { state.clicks++; }, { passive: true });

  el.appendChild(h('header', { class: 'page-head wrap' },
    h('h1', {}, 'One photo. One honest care estimate.'),
    h('p', { class: 'lede' }, 'Everything below runs in this browser tab. Photos are never uploaded. The cost model is real; the money is simulated.'),
    h('div', { class: 'chip-row' },
      badge('Images processed locally in your browser — never uploaded', 'ok', 'check'),
      badge('FIXTURE_SYNTHETIC model', 'warn', 'alert'),
      badge(SIM_LABEL, 'warn', 'alert'))));

  const main = h('div', { class: 'wrap stack' });
  el.appendChild(main);
  main.appendChild(alerts);

  // ---------------- Step 1: photo ----------------
  const fileInput = h('input', { type: 'file', id: 'photo-input', accept: 'image/*', class: 'sr-only', tabindex: '-1', 'aria-label': 'Upload a pet photo' });
  const dropzone = h('div', {
    class: 'dropzone', tabindex: '0', role: 'button',
    'aria-describedby': 'photo-error',
  },
    icon('plus', 'dropzone-icon'),
    h('div', {},
      h('strong', {}, 'Drop a pet photo here'),
      h('p', { class: 'small muted', id: 'photo-hint' }, 'or choose a file (JPEG, PNG, WebP, GIF · up to 10 MB). Stays on this device.')));
  const openPicker = () => fileInput.click();
  dropzone.addEventListener('click', openPicker);
  dropzone.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); }
  });
  dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('is-drag'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag'));
  dropzone.addEventListener('drop', e => {
    e.preventDefault(); dropzone.classList.remove('is-drag');
    const f = e.dataTransfer?.files?.[0];
    if (f) handleUpload(f);
  });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    if (f) handleUpload(f);
    fileInput.value = '';
  });

  const sampleCat = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => loadSample('catA', true) }, 'Use synthetic sample');
  const sampleDog = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => loadSample('dogB', false) }, 'Try a different pet');

  const photoError = h('p', { class: 'field-error', id: 'photo-error', 'aria-live': 'polite' });
  const photoCard = h('section', { class: 'card card-pad step-card', 'aria-labelledby': 'step1-title' },
    h('div', { class: 'step-head' },
      h('span', { class: 'step-num', 'aria-hidden': 'true' }, '1'),
      h('div', {}, h('h2', { id: 'step1-title' }, 'Photo check'), h('p', { class: 'small muted' }, 'Deterministic M2 canvas diagnostics — not a learned cuteness ranker.'))),
    h('div', { class: 'photo-grid' },
      h('div', {},
        dropzone,
        fileInput,
        photoError,
        h('div', { class: 'cta-row top-gap' }, sampleCat, sampleDog),
        photoState,
        diagOut)));
  main.appendChild(photoCard);

  // ---------------- Step 2: profile ----------------
  const initial = state.draftRaw || state.result?.raw || defaultRaw(contract);
  const form = h('form', { class: 'profile-form', id: 'profile-form', novalidate: true });
  const group = (legend, fields) => h('fieldset', { class: 'fieldset' },
    h('legend', { class: 'legend' }, legend),
    h('div', { class: 'form-grid' }, fields));
  const fld = (name, label, hint) => {
    const d = defs[name];
    if (!d) return null;
    const value = initial[name];
    const control = d.type === 'string-enum' ? selectFor(name, d, value) : numberFor(name, d, value);
    return fieldWrap(name, label, control, hint);
  };
  form.appendChild(group('Pet basics', [
    fld('species', 'Species', 'Contract enum: dog or cat.'),
    fld('age_months', 'Age (months)', '0 means unknown; contract range 0–255, out-of-range falls back to missing-fill.'),
    fld('gender', 'Gender', 'Label from the starter dictionary.'),
    fld('maturity_size', 'Maturity size', 'Small to extra large.'),
    fld('fur_length', 'Fur length', 'Short, medium or long.'),
    fld('quantity', 'Quantity in listing', 'Number of pets in this listing (1–20).'),
    fld('breed_1_id', 'Breed 1 label ID', 'Starter dictionary label id (0–307).'),
    fld('breed_2_id', 'Breed 2 label ID', '0 = none / purebred.'),
  ]));
  form.appendChild(group('Colours, health & care', [
    fld('color_1_id', 'Colour 1 label ID', 'Label id 0–7.'),
    fld('color_2_id', 'Colour 2 label ID', 'Label id 0–7.'),
    fld('color_3_id', 'Colour 3 label ID', 'Label id 0–7.'),
    fld('health', 'Health', 'Healthy, minor injury, serious injury or unknown.'),
    fld('vaccinated', 'Vaccinated', 'Yes, no or not sure.'),
    fld('dewormed', 'Dewormed', 'Yes, no or not sure.'),
    fld('sterilised', 'Sterilised', 'Yes, no or not sure.'),
    fld('fee_rm', 'Adoption fee (RM)', '0 = free; contract range 0–9999.'),
  ]));
  form.appendChild(group('Listing context', [
    fld('state_id', 'State label ID', 'Label id 0–14.'),
    fld('photo_amt', 'Number of photos', 'Count 0–30.'),
    fld('video_amt', 'Number of videos', 'Count 0–10.'),
    h('div', { class: 'field field-wide' },
      h('label', { for: 'f-description_text' }, 'Description'),
      h('textarea', { class: 'textarea', id: 'f-description_text', name: 'description_text', rows: '4', 'aria-describedby': 'desc-count desc-error', placeholder: 'Write a short description (or paste anything — the counter handles long text).' }, state.draftDescription !== null && state.draftDescription !== undefined ? state.draftDescription : ''),
      h('p', { class: 'field-error', id: 'desc-error', 'aria-live': 'polite' }),
      h('p', { class: 'hint', id: 'desc-count' })),
  ]));

  const descCounter = form.querySelector('#desc-count');
  const textarea = form.elements.description_text;
  const updateDesc = () => {
    const n = descriptionLength(textarea.value);
    descCounter.textContent = `${n} Unicode code points after trimming. Contract range 0–2000${n > 2000 ? ' — over-range, model uses missing-fill (0)' : ''}.`;
  };
  const validateForm = () => {
    for (const d of contract.input_fields) {
      if (d.name === 'description_len' || d.type === 'string-enum') continue;
      const el = form.elements[d.name];
      const errEl = form.querySelector(`#e-${d.name}`);
      if (!el || !errEl) continue;
      const v = el.value === '' ? null : Number(el.value);
      const r = d.range || {};
      const bad = v !== null && Number.isFinite(v) && ((r.min !== undefined && v < r.min) || (r.max !== undefined && v > r.max));
      const invalidRange = v !== null && !Number.isFinite(v);
      if (bad || invalidRange) {
        el.setAttribute('aria-invalid', 'true');
        errEl.textContent = `Use a value from ${r.min ?? 'the minimum'} to ${r.max ?? 'the maximum'}.`;
      } else {
        el.removeAttribute('aria-invalid');
        errEl.textContent = '';
      }
    }
    const lenErr = form.querySelector('#desc-error');
    const n = descriptionLength(textarea.value);
    if (lenErr) {
      if (n > 2000) {
        textarea.setAttribute('aria-invalid', 'true');
        lenErr.textContent = `Shorten the description to 2,000 code points or fewer (currently ${n}).`;
      } else {
        textarea.removeAttribute('aria-invalid');
        lenErr.textContent = '';
      }
    }
  };
  textarea.addEventListener('input', updateDesc);
  form.addEventListener('input', validateForm);
  form.addEventListener('change', validateForm);
  updateDesc();
  validateForm();

  const runBtn = h('button', { type: 'submit', class: 'btn btn-primary btn-lg' }, 'Run live check');
  const runState = h('span', { class: 'small muted', role: 'status' });
  form.appendChild(h('div', { class: 'cta-row form-actions' }, runBtn, runState));

  const profileCard = h('section', { class: 'card card-pad step-card', 'aria-labelledby': 'step2-title' },
    h('div', { class: 'step-head' },
      h('span', { class: 'step-num', 'aria-hidden': 'true' }, '2'),
      h('div', {}, h('h2', { id: 'step2-title' }, 'Profile'), h('p', { class: 'small muted' }, 'All 20 contract inputs are exposed; the 24 features are derived in contract order.'))),
    form);
  main.appendChild(profileCard);

  // ---------------- Step 3 output containers ----------------
  const resultSection = h('section', { class: 'step-card result-section', id: 'result-section', 'aria-label': 'Care Passport results' });
  const ledgerSection = h('section', { class: 'card card-pad step-card', 'aria-labelledby': 'ledger-title' },
    h('div', { class: 'spread' },
      h('div', {}, h('h2', { id: 'ledger-title' }, 'Simulated donation ledger'), h('p', { class: 'small muted' }, 'Idempotent, hash-chained, no PII, never settles.')),
      badge(SIM_LABEL, 'warn', 'alert')),
    ledgerOut);
  const resultWrap = h('div', { class: 'stack' }, resultSection, ledgerSection);
  main.appendChild(resultWrap);

  // ---------------- photo handlers ----------------
  function diagnosticsFor(photo) {
    return imageCanvasFeatures(photo.pixels, photo.width, photo.height, {
      darkThreshold, blurThreshold,
    });
  }

  function setPhoto(photo) {
    const prevPhotoUrl = state.photo?.previewUrl;
    const prevCheckinUrl = state.checkin?.previewUrl;
    checkinSeq += 1;
    state.photo = photo;
    state.result = null;
    state.checkin = null;
    state.checkinStart = null;
    state.clicks = 0;
    state.pointerMoves = 0;
    state.attempts = 0;
    state.flowStart = performance.now();
    renderPhoto();
    renderResult(false);
    if (prevPhotoUrl && prevPhotoUrl.startsWith('blob:')) URL.revokeObjectURL(prevPhotoUrl);
    if (prevCheckinUrl && prevCheckinUrl.startsWith('blob:') && prevCheckinUrl !== prevPhotoUrl) {
      URL.revokeObjectURL(prevCheckinUrl);
    }
  }

  async function handleUpload(file) {
    const id = ++photoSeq;
    clearAlert();
    photoError.textContent = '';
    dropzone.removeAttribute('aria-invalid');
    showAlert(h('span', {}, 'Reading the photo locally…'), 'info');
    try {
      const { decodeImageFile } = await loadImageDecode();
      const decoded = await decodeImageFile(file);
      if (id !== photoSeq || viewDisposed) return;
      const photo = {
        pixels: decoded.data, width: decoded.width, height: decoded.height,
        name: file.name, size: file.size,
        previewUrl: null,
        source: 'upload',
      };
      photo.diag = diagnosticsFor(photo);
      photo.dhashHex = photo.diag.dhashHex;
      photo.previewUrl = URL.createObjectURL(file);
      setPhoto(photo);
      clearAlert();
      const pa = form.elements.photo_amt;
      if (pa && (!pa.value || Number(pa.value) < 1)) pa.value = '1';
    } catch (err) {
      if (id !== photoSeq || viewDisposed) return;
      const message = err.message || 'That file could not be read as an image.';
      photoError.textContent = `${message} Try a JPEG, PNG, WebP or GIF under 10 MB.`;
      dropzone.setAttribute('aria-invalid', 'true');
      showAlert(h('div', {}, h('strong', {}, 'That file could not be read. '), message), 'danger');
    }
  }

  async function loadSample(variant, fillProfile) {
    const id = ++photoSeq;
    try {
      const sample = renderSyntheticPet(variant);
      const { pixelsToDataUrl } = await loadImageDecode();
      const url = await pixelsToDataUrl(sample.data, sample.width, sample.height);
      if (id !== photoSeq || viewDisposed) {
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        return;
      }
      const photo = {
        pixels: sample.data, width: sample.width, height: sample.height,
        name: `synthetic-${variant}.png`, size: sample.data.length,
        previewUrl: url, source: 'synthetic', variant,
      };
      photo.diag = diagnosticsFor(photo);
      photo.dhashHex = photo.diag.dhashHex;
      setPhoto(photo);
      clearAlert();
      photoError.textContent = '';
      dropzone.removeAttribute('aria-invalid');
      if (fillProfile) {
        const parity = data.parity || (await loadArtifacts(['parity'])).parity;
        const raw = { ...parity.raw_input };
        const desc = 'A friendly rescue pet who loves gentle company, sunny windowsills and a calm home. '.repeat(3).slice(0, raw.description_len);
        fillForm(form, raw, desc);
        updateDesc();
        validateForm();
      }
    } catch (err) {
      if (id !== photoSeq || viewDisposed) return;
      showAlert(h('div', {}, h('strong', {}, 'Could not render the sample photo. '), err.message || ''), 'danger');
    }
  }

  function renderPhoto() {
    clear(photoState);
    clear(diagOut);
    const photo = state.photo;
    if (!photo) {
      photoState.appendChild(h('div', { class: 'empty-state' },
        h('strong', {}, 'No photo selected yet'),
        h('p', { class: 'small muted' }, 'Upload one locally or use a synthetic sample to run the check.')));
      return;
    }
    const f = photo.diag.features;
    photoState.appendChild(h('div', { class: 'photo-preview-wrap' },
      h('img', { class: 'photo-preview', src: photo.previewUrl, alt: `Selected photo preview: ${photo.name}`, width: '112', height: '112' }),
      h('div', { class: 'photo-meta' },
        h('strong', {}, photo.name),
        h('div', { class: 'small muted' }, `${photo.width}×${photo.height}px · ${(photo.size / 1024).toFixed(1)} KB`),
        h('div', { class: 'chip-row' },
          badge(photo.source === 'synthetic' ? 'Synthetic sample' : 'Local file', 'neutral', 'info'),
          photo.diag.isDark ? badge('Looks dark', 'warn', 'alert') : badge('Brightness OK', 'ok', 'check'),
          photo.diag.isBlurry ? badge('Soft focus', 'warn', 'alert') : badge('Sharpness OK', 'ok', 'check'),
          photo.diag.isLowResolution ? badge('Low resolution', 'warn', 'alert') : null),
        h('div', { class: 'small muted' }, 'dHash ', h('code', { class: 'hash' }, photo.dhashHex), ' · ', f.dhash_popcount.toFixed(3), ' bit density'))));

    const fixes = [
      photo.diag.isDark
        ? 'Move toward daylight or raise exposure (photo is darker than the deterministic dark-luma threshold).'
        : 'Keep the face well lit — the current brightness is inside the deterministic comfort band.',
      photo.diag.isBlurry
        ? 'Tap to focus and hold steady — mean gradient is below the blur threshold.'
        : 'Keep focus on the eyes; sharpness is above the blur threshold.',
      photo.diag.isLowResolution
        ? 'Use the original, larger photo so the card and crop stay crisp.'
        : 'Crop loosely around the pet and keep the background calm.',
    ];
    diagOut.appendChild(h('div', { class: 'grid-2 diag-grid' },
      h('div', { class: 'stat-card' },
        h('h3', {}, 'Canvas diagnostics'),
        table(['Feature', 'Value'], [
          ['brightness mean', fmtNum(f.brightness_mean, 1)],
          ['brightness std', fmtNum(f.brightness_std, 1)],
          ['contrast p95−p5', fmtNum(f.contrast_p95_p5, 1)],
          ['sharpness', fmtNum(f.sharpness, 1)],
          ['dark / bright fraction', `${fmtPct(f.dark_fraction, 1)} / ${fmtPct(f.bright_fraction, 1)}`],
          ['center / edge ratio', fmtNum(f.center_edge_ratio, 2)],
          ['saturation mean', fmtNum(f.saturation_mean, 3)],
          ['colorfulness', fmtNum(f.colorfulness, 1)],
          ['dHash popcount', fmtNum(f.dhash_popcount, 3)],
        ])),
      h('div', { class: 'stat-card' },
        h('h3', {}, 'Three concrete fixes'),
        h('ol', { class: 'fix-list' }, fixes.map(x => h('li', {}, x))),
        h('p', { class: 'small muted' }, `Deterministic thresholds from the packaged metrics artifact: luma < ${darkThreshold}, sharpness < ${blurThreshold}. Photo-ranker gate: ${metrics.m2.gate.passed ? 'passed' : 'failed on the synthetic fixture, so diagnostics only'}.`))));
  }

  // ---------------- run inference ----------------
  form.addEventListener('submit', async e => {
    e.preventDefault();
    clearAlert();
    validateForm();
    if (!state.photo) {
      showAlert(h('div', {}, h('strong', {}, 'Add a photo to continue. '), 'Upload a pet photo or choose “Use synthetic sample”.'), 'danger');
      dropzone.focus();
      return;
    }
    if (runningCheck) return;
    runningCheck = true;
    runBtn.disabled = true;
    runBtn.setAttribute('aria-busy', 'true');
    runBtn.classList.add('is-loading');
    runState.textContent = 'Running JSON-GBDT locally…';
    try {
      await new Promise(r => setTimeout(r, 0)); // let loading state paint
      const [{ predictWithDrivers }] = await Promise.all([import('../../core/gbdt.js'), ensureModels()]);
      const raw = readRawForm(form, contract);
      const { cleaned, status } = cleanInputs(raw, contract);
      const features = extractFeaturesFromCleaned(cleaned, contract);
      const t0 = performance.now();
      const { prediction, drivers } = predictWithDrivers(model, features, contract);
      const latencyMs = performance.now() - t0;
      const now = Date.now();
      state.attempts += 1;
      const nonce = makeNonce(`passport:${now}:${state.photo.dhashHex}`, now);
      const signals = {
        photo_dhash: state.photo.dhashHex,
        dhash_hamming_to_ref: 64,
        same_pet_score: 1.0,
        nonce_reused: false,
        dwell_ms_bucket: dwellBucket(performance.now() - state.flowStart),
        tap_count_bucket: tapBucket(state.clicks),
        pointer_entropy: state.pointerMoves > 30 ? 'high' : state.pointerMoves > 8 ? 'medium' : 'low',
        claim_velocity_24h_bucket: velocityBucket(state.attempts),
        session_rate_bucket: 'normal',
      };
      const rule = evaluateAbuseRules(signals, thresholds);
      const telemetry = buildTelemetry(signals, state.attempts, 'checkout', thresholds);
      const requestId = uuidFromSeed(`request:${now}:${state.photo.dhashHex}`);
      const createdAt = new Date(now).toISOString();
      const predictionResponse = {
        schema_version: '1.0.0',
        request_id: requestId,
        created_at: createdAt,
        model_id: metadata.model_id,
        model_hash: metadata.model_hash,
        feature_contract_version: metadata.feature_contract_version,
        simulation: false,
        disclaimer: 'Estimate, not veterinary advice.',
        prediction,
        drivers,
        inference: { runtime: 'browser-js-gbdt', latency_ms: Number(latencyMs.toFixed(3)), network_requests: 0 },
        units: { currency: 'MYR', probability: '0-1', latency: 'ms' },
      };
      state.result = {
        raw, status, features, prediction, drivers, latencyMs, predictionResponse,
        signals, verdict: rule.verdict, rule_hits: rule.rule_hits, telemetry,
        nonce, createdAt, modelHash: metadata.model_hash,
        contractVersion: metadata.feature_contract_version,
        contractHash: metadata.feature_contract_hash,
        invalidFields: Object.entries(status).filter(([, v]) => v !== 'ok').map(([k, v]) => `${k}: ${v}`),
      };
      state.checkin = null;
      state.draftRaw = raw;
      state.draftDescription = textarea.value;
      renderResult(true);
      runState.textContent = `Done in ${latencyMs.toFixed(2)} ms — all in this tab.`;
    } catch (err) {
      showAlert(h('div', {}, h('strong', {}, 'The estimate could not run. '), err.message || 'Unknown error'), 'danger');
      runState.textContent = '';
    } finally {
      runningCheck = false;
      runBtn.disabled = false;
      runBtn.removeAttribute('aria-busy');
      runBtn.classList.remove('is-loading');
    }
  });

  // ---------------- result rendering ----------------
  function bandBar(pred) {
    const max = Math.max(pred.band_p90_rm, pred.expected_care_cost_rm, 1) * 1.12;
    const left = (pred.band_p10_rm / max) * 100;
    const width = Math.max(0, ((pred.band_p90_rm - pred.band_p10_rm) / max) * 100);
    const mark = Math.min(100, (pred.expected_care_cost_rm / max) * 100);
    return h('div', { class: 'band-wrap' },
      h('div', { class: 'band-labels' },
        h('span', {}, `P10 ${fmtRM(pred.band_p10_rm)}`),
        h('strong', {}, `Estimate ${fmtRM(pred.expected_care_cost_rm)}`),
        h('span', {}, `P90 ${fmtRM(pred.band_p90_rm)}`)),
      h('div', { class: 'band-track', role: 'img', 'aria-label': `Cost band from ${fmtRM(pred.band_p10_rm)} to ${fmtRM(pred.band_p90_rm)}, estimate ${fmtRM(pred.expected_care_cost_rm)}` },
        h('div', { class: 'band-fill', style: { left: left + '%', width: width + '%' } }),
        h('div', { class: 'band-marker', style: { left: mark + '%' } })));
  }

  function renderResult(scroll) {
    clear(resultSection);
    if (!state.result) {
      resultSection.appendChild(h('div', { class: 'card card-pad empty-state' },
        h('h2', {}, 'Your Care Passport will appear here'),
        h('p', { class: 'muted' }, 'Add a photo, review the profile, and press “Run live check”. No network request is made for inference.')));
      renderLedger();
      return;
    }
    const r = state.result;
    const pred = r.prediction;
    const photo = state.photo;

    const estimateCard = h('article', { class: 'card card-pad estimate-card' },
      h('div', { class: 'spread' },
        h('div', {},
          h('h2', {}, 'Care estimate · expected cost until adoption'),
          h('div', { class: 'estimate-number' }, fmtRM(pred.expected_care_cost_rm)),
          h('div', { class: 'small muted' }, `≈ ${fmtUsdFromRm(pred.expected_care_cost_rm, fx)} at FX ${fx}`)),
        badge('FIXTURE_SYNTHETIC', 'warn', 'alert')),
      bandBar(pred),
      h('p', { class: 'small muted' }, 'Estimate, not veterinary advice. Model is trained on a 400-row synthetic fixture, not the real PetFinder.my starter dataset.'),
      h('div', { class: 'grid-3 estimate-stats' },
        h('div', { class: 'stat-card' }, h('span', { class: 'small muted' }, 'Long-stay probability'), h('strong', {}, fmtPct(pred.long_stay_probability, 1)), h('span', { class: 'small muted' }, 'P(AdoptionSpeed = 4)')),
        h('div', { class: 'stat-card' }, h('span', { class: 'small muted' }, 'Model hash'), h('code', { class: 'hash' }, shortHash(r.modelHash, 12, 8)), h('span', { class: 'small muted' }, r.contractVersion)),
        h('div', { class: 'stat-card' }, h('span', { class: 'small muted' }, 'Inference'), h('strong', {}, `${r.latencyMs.toFixed(2)} ms`), h('span', { class: 'small muted' }, 'JSON-GBDT · 0 network requests'))),
      detailsSummary('Show adoption-speed probability distribution (ordinal head)',
        h('div', { class: 'prob-bars' }, pred.ordinal_probs.map((p, i) => h('div', { class: 'bar-row' },
          h('span', { class: 'bar-label' }, `Class ${i}${i === 4 ? ' (long-stay)' : ''}`),
          h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: { width: (p * 100).toFixed(2) + '%' } })),
          h('span', { class: 'bar-value' }, fmtPct(p, 1))))), false));

    const driverCard = h('article', { class: 'card card-pad' },
      h('h2', {}, 'What moves this estimate'),
      h('p', { class: 'small muted' }, 'Deterministic local sensitivity: replace one feature with its contract missing-fill and re-run the same model. Not fitted SHAP values.'),
      h('div', { class: 'driver-list' }, r.drivers.map(d => h('div', { class: 'driver-row' },
        icon(d.direction === 'increases' ? 'arrow-up' : 'arrow-down', `driver-dir ${d.direction === 'increases' ? 'up' : 'down'}`),
        h('span', { class: 'driver-name' }, humanFeature(d.feature)),
        h('strong', { class: 'driver-val' }, `${d.contribution_rm >= 0 ? '+' : '−'}${fmtRM(Math.abs(d.contribution_rm))}`),
        h('span', { class: 'small muted' }, d.direction)))),
      r.invalidFields.length ? h('p', { class: 'small muted' }, `Inputs outside the contract (cleaned to missing-fill): ${r.invalidFields.join(', ')}.`) : null);

    const fallbackCard = h('article', { class: 'card card-pad callout-warn-border' },
      h('div', { class: 'spread' },
        h('h2', {}, 'Honest fallback active'),
        badge('M1 gate failed', 'warn', 'alert')),
      h('p', { class: 'muted' }, `On the fixture, M1 MAE was ${fmtRM(gate.model_mae_rm)} vs median baseline ${fmtRM(gate.median_baseline_mae_rm)} — a ${fmtPct(gate.relative_improvement_vs_median, 2)} improvement against a ${fmtPct(gate.threshold_relative_improvement, 0)} gate. The paid report is re-scoped to photo/card + care checklist; the cost above stays an estimate with a P10–P90 band.`),
      h('h3', {}, 'Care checklist'),
      h('ul', { class: 'checklist' },
        h('li', {}, 'Book a vet visit for a general check-up and vaccination review.'),
        h('li', {}, 'Plan for spay/neuter and deworming in the first months.'),
        h('li', {}, 'Set a monthly food + vet buffer; do not treat the estimate as a quote.')));

    const verdictCard = h('article', { class: 'card card-pad' },
      h('div', { class: 'spread' },
        h('div', {}, h('h2', {}, 'Same-pet & anti-abuse verdict')),
        statusBadge(r.verdict)),
      h('div', { class: 'grid-2' },
        h('div', {},
          h('h3', {}, 'M3 reference registered'),
          table(['Check', 'Value'], [
            ['Reference dHash', photo?.dhashHex || '—'],
            ['Same-pet score ', '1.000 (self reference)'],
            ['Hamming rule', `≤ ${data.modelM3.hamming_near_dup_max} = recycled/review`],
            ['Same-pet threshold', `≥ ${data.modelM3.same_pet_min}`],
            ['Verifier status', data.modelM3.calibration_status],
          ])),
        h('div', {},
          h('h3', {}, 'M4 deterministic rules'),
          h('div', { class: 'chip-row' },
            r.rule_hits.length ? r.rule_hits.map(x => badge(x, r.verdict === 'BLOCK' ? 'danger' : 'warn', 'alert')) : badge('No rule hits', 'ok', 'check')),
          h('p', { class: 'small muted' }, 'Signals are derived from real UI timing, bucket counts and the photo hash. No IP, no raw photo, no free text.'),
          detailsSummary('Show telemetry JSON', jsonBlock(r.telemetry), false))));

    const reviewer = detailsSummary('Show details for reviewers — raw input, 24 features, hashes, version', h('div', { class: 'reviewer-grid' },
      h('div', {},
        h('h3', {}, 'Raw input'),
        jsonBlock(r.raw),
        h('h3', {}, 'Prediction response (schema shape)'),
        jsonBlock(r.predictionResponse)),
      h('div', {},
        h('h3', {}, '24 contract features (order pinned)'),
        table(['#', 'Feature', 'Value'], r.features.map((v, i) => [String(i), contract.features[i].name, fmtNum(v, 4)])),
        h('h3', {}, 'Model identity'),
        table(['Field', 'Value'], [
          ['model_id', metadata.model_id],
          ['model_hash', r.modelHash],
          ['feature_contract_version', r.contractVersion],
          ['feature_contract_hash', r.contractHash],
          ['runtime', 'browser-js-gbdt'],
          ['network_requests', '0'],
          ['latency_ms', r.latencyMs.toFixed(3)],
          ['training_data', metadata.training_data.source + ' (FIXTURE_SYNTHETIC)'],
        ]))), false);

    resultSection.appendChild(h('div', { class: 'stack' },
      h('div', { class: 'result-head' }, h('h2', {}, 'Step 3 · Care Passport'), badge('Runs for real in your browser', 'ok', 'check')),
      estimateCard,
      h('div', { class: 'grid-2' }, driverCard, fallbackCard),
      verdictCard,
      h('div', { class: 'card card-pad' }, reviewer),
      checkoutCard(),
      checkinCard()));

    if (scroll) {
      resultSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    renderLedger();
  }

  // ---------------- checkout ----------------
  function receiptFor(nonce) {
    return store.ledger.find(e => e.event_type === 'PASSPORT_PAID' && e.idempotency_key === `passport:${nonce?.nonce_id}`);
  }

  function checkoutCard() {
    const r = state.result;
    const nonce = r.nonce;
    const existing = receiptFor(nonce);
    const statusOut = h('div', { class: 'checkout-status', 'aria-live': 'polite' },
      existing ? h('div', { class: 'callout callout-ok', role: 'status' },
        icon('check', 'status-icon'),
        h('div', {}, h('strong', {}, `Simulated receipt ${existing.receipt_id}`),
          h('p', { class: 'small' }, 'SIMULATED / SANDBOX — No real charges. Receipt and ledger are local to this demo.'))) : null);
    const payBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg' }, existing ? `Paid (simulated) · ${existing.receipt_id}` : `Pay ${fmtRM(ticket)} — simulated`);
    payBtn.addEventListener('click', () => {
      const currentReceipt = receiptFor(nonce);
      if (!nonce.expires_at || Date.parse(nonce.expires_at) <= Date.now()) {
        statusOut.replaceChildren(h('div', { class: 'callout callout-warn', role: 'status' },
          icon('alert', 'status-icon'),
          h('div', {}, h('strong', {}, 'Simulated nonce expired. '), 'Run a fresh live check to generate a new nonce (72 h TTL).')));
        return;
      }
      const reused = store.usedNonces.has(nonce.nonce_id) || Boolean(currentReceipt);
      const signals = {
        ...r.signals,
        nonce_reused: reused,
        dwell_ms_bucket: dwellBucket(performance.now() - state.flowStart),
        tap_count_bucket: tapBucket(state.clicks),
        pointer_entropy: state.pointerMoves > 30 ? 'high' : state.pointerMoves > 8 ? 'medium' : 'low',
        claim_velocity_24h_bucket: velocityBucket(state.attempts),
      };
      const verdict = evaluateAbuseRules(signals, thresholds);
      if (verdict.verdict === 'BLOCK') {
        statusOut.replaceChildren(h('div', { class: 'callout callout-danger', role: 'alert' },
          icon('x', 'status-icon'),
          h('div', {}, h('strong', {}, `Blocked by M4: ${verdict.rule_hits.join(', ')}`),
            h('p', { class: 'small' }, 'Reusing this nonce cannot create a second ledger event. No duplicate charge or release was written.'))));
        return;
      }
      const now = new Date();
      const key = `passport:${nonce.nonce_id}`;
      const receipt = makeReceiptId(key);
      const petRef = makePetRef(state.photo?.dhashHex || key);
      const rescuerRef = makeRescuerRef('mock-rescuer-pawpilot');
      const split = {
        platform_rm: Number(perTicket.platform.toFixed(2)),
        care_day_rm: Number(perTicket.care.toFixed(2)),
        care_days: Number((perTicket.care / careDayCost).toFixed(4)),
      };
      let ledger = store.ledger;
      let res = appendEvent(ledger, {
        event_type: 'PASSPORT_PAID', idempotency_key: key, created_at: now.toISOString(),
        amount_rm: ticket, split,
        payment: { provider: 'mock-simulated', payment_ref: 'sim_' + nonce.nonce_id, fee_rm: 0, live: false },
        pet_ref: petRef, rescuer_ref: rescuerRef, receipt_id: receipt,
      });
      ledger = res.events;
      res = appendEvent(ledger, {
        event_type: 'CARE_DAY_FUNDED', idempotency_key: `fund:${nonce.nonce_id}`, created_at: now.toISOString(),
        amount_rm: careDayCost, split: { platform_rm: 0, care_day_rm: careDayCost, care_days: 1 },
        payment: { provider: 'mock-simulated', payment_ref: 'sim_fund_' + nonce.nonce_id, fee_rm: 0, live: false },
        pet_ref: petRef, rescuer_ref: rescuerRef, receipt_id: makeReceiptId(`fund:${nonce.nonce_id}`),
      });
      ledger = res.events;
      store.ledger = ledger;
      store.persist();
      state.checkinStart = performance.now();
      renderResult(false);
    });

    return h('article', { class: 'card card-pad checkout-card' },
      h('div', { class: 'spread' },
        h('div', {}, h('h2', {}, `Simulated checkout: fund a care day for ${fmtRM(ticket)}`)),
        badge(SIM_LABEL, 'warn', 'alert')),
      h('p', { class: 'muted' }, 'Mock sponsor: ', h('strong', {}, unitEconomics.inputs.sponsor.name), '. Match releases only on an ALLOW verification event; the sponsor pool is capped.'),
      h('div', { class: 'grid-2' },
        h('div', { class: 'stat-list' },
          h('div', { class: 'stat-row' }, h('span', {}, 'Ticket price'), h('strong', {}, fmtRM(ticket))),
          h('div', { class: 'stat-row' }, h('span', {}, 'Care day pool per ticket (artifact split)'), h('strong', {}, fmtRM(perTicket.care))),
          h('div', { class: 'stat-row' }, h('span', {}, 'PetFinder.my platform per ticket'), h('strong', {}, fmtRM(perTicket.platform))),
          h('div', { class: 'stat-row' }, h('span', {}, 'Refund reserve / review per ticket'), h('strong', {}, `${fmtRM(perTicket.reserve)} / ${fmtRM(perTicket.review)}`)),
          h('div', { class: 'stat-row' }, h('span', {}, 'Mock sponsor match per ticket (capped)'), h('strong', {}, fmtRM(perTicket.sponsorMatch))),
          h('div', { class: 'stat-row total' }, h('span', {}, `Care days funded @ ${fmtRM(careDayCost)}/day`), h('strong', {}, fmtNum(perTicket.care / careDayCost, 2)))),
        h('div', {},
          h('div', { class: 'callout callout-info' },
            icon('info', 'status-icon'),
            h('div', {}, h('strong', {}, 'If live Stripe (hypothetical, separate line)'),
              h('p', { class: 'small' }, `${fmtRM(unitEconomics.inputs.stripe_live.per_tx_fee_rm)} per ${fmtRM(ticket)} ticket at the Stripe MY quote; v1 checkout is simulated so PSP fee is ${fmtRM(unitEconomics.inputs.stripe_live.v1_simulated_psp_fee_rm)} and no live keys exist.`))),
          h('div', { class: 'cta-row' }, payBtn),
          statusOut,
          existing ? h('p', { class: 'small muted' }, store.persistOk ? `Entitlement stored locally: ${existing.receipt_id}` : `In-memory only (browser storage unavailable): ${existing.receipt_id}`) : null)));
  }

  // ---------------- check-in / release ----------------
  function checkinCard() {
    const r = state.result;
    const nonce = r.nonce;
    const paid = Boolean(receiptFor(nonce)) || store.ledger.some(e => e.event_type === 'CARE_DAY_FUNDED' && e.idempotency_key === `fund:${nonce.nonce_id}`);
    const findRelease = () => store.ledger.find(e => e.event_type === 'CARE_DAY_RELEASED' && e.nonce?.nonce_id === nonce.nonce_id) || null;
    const checkinState = h('div', { class: 'photo-state' });
    const resultOutEl = h('div', { class: 'verdict-out', 'aria-live': 'polite' });

    async function setCheckin(sampleVariant, file) {
      const id = ++checkinSeq;
      clearAlert();
      try {
        const { decodeImageFile, pixelsToDataUrl } = await loadImageDecode();
        let photo;
        if (sampleVariant) {
          const sample = renderSyntheticPet(sampleVariant);
          photo = {
            pixels: sample.data, width: sample.width, height: sample.height,
            name: `synthetic-${sampleVariant}.png`, size: sample.data.length,
            source: 'synthetic', variant: sampleVariant,
          };
          photo.diag = diagnosticsFor(photo);
          photo.dhashHex = photo.diag.dhashHex;
          const previewUrl = await pixelsToDataUrl(sample.data, sample.width, sample.height);
          if (id !== checkinSeq || viewDisposed) {
            if (previewUrl.startsWith('blob:')) URL.revokeObjectURL(previewUrl);
            return;
          }
          photo.previewUrl = previewUrl;
        } else {
          const decoded = await decodeImageFile(file);
          if (id !== checkinSeq || viewDisposed) return;
          photo = {
            pixels: decoded.data, width: decoded.width, height: decoded.height,
            name: file.name, size: file.size, source: 'upload', previewUrl: null,
          };
          photo.diag = diagnosticsFor(photo);
          photo.dhashHex = photo.diag.dhashHex;
          photo.previewUrl = URL.createObjectURL(file);
        }
        const oldUrl = state.checkin?.previewUrl;
        state.checkin = photo;
        renderCheckinPreview();
        if (oldUrl && oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl);
      } catch (err) {
        if (id !== checkinSeq || viewDisposed) return;
        showAlert(h('div', {}, h('strong', {}, 'That check-in file could not be read. '), err.message || ''), 'danger');
      }
    }

    function renderCheckinPreview() {
      clear(checkinState);
      const c = state.checkin;
      const existingRelease = findRelease();
      if (!c) {
        checkinState.appendChild(h('div', { class: 'empty-state' },
          h('strong', {}, existingRelease ? 'Release already recorded' : 'No check-in photo selected'),
          h('p', { class: 'small muted' }, existingRelease
            ? `Receipt ${existingRelease.receipt_id}. Re-submitting this nonce is blocked (one release per nonce).`
            : 'Choose a check-in photo: same photo (duplicate), second angle (same pet), or a different pet.')));
        return;
      }
      const hamming = hammingDistanceHex(r.signals.photo_dhash, c.dhashHex);
      const score = Number((1 - hamming / 64).toFixed(4));
      checkinState.appendChild(h('div', { class: 'photo-preview-wrap' },
        h('img', { class: 'photo-preview photo-preview-small', src: c.previewUrl, alt: `Check-in preview: ${c.name}`, width: '78', height: '78' }),
        h('div', { class: 'photo-meta' },
          h('strong', {}, c.name),
          h('div', { class: 'small' }, `dHash ${h('code', { class: 'hash' }, c.dhashHex)}`),
          h('div', { class: 'small' }, `M3: Hamming ${hamming} · same-pet score ${score.toFixed(4)} · threshold ≥ ${data.modelM3.same_pet_min}`),
          h('div', { class: 'chip-row' },
            hamming <= data.modelM3.hamming_near_dup_max ? badge(`Hamming ≤ ${data.modelM3.hamming_near_dup_max} → duplicate rule`, 'danger', 'x') : badge('Not a near-duplicate', 'ok', 'check'),
            score < data.modelM3.same_pet_min ? badge('Below same-pet threshold', 'warn', 'alert') : badge('Same-pet score above threshold', 'ok', 'check')))));
    }

    const checkinInput = h('input', { type: 'file', id: 'checkin-input', accept: 'image/*', class: 'sr-only', tabindex: '-1', 'aria-label': 'Upload check-in photo' });
    checkinInput.addEventListener('change', () => {
      const f = checkinInput.files?.[0];
      if (f) setCheckin(null, f);
      checkinInput.value = '';
    });

    const verifyBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Verify & release care day (simulated)');
    verifyBtn.addEventListener('click', () => {
      if (!state.checkin) {
        resultOutEl.replaceChildren(h('div', { class: 'callout callout-warn', role: 'alert' },
          icon('alert', 'status-icon'),
          h('div', {}, 'Pick a check-in photo first.')));
        return;
      }
      if (!nonce.expires_at || Date.parse(nonce.expires_at) <= Date.now()) {
        resultOutEl.replaceChildren(h('div', { class: 'callout callout-warn', role: 'status' },
          icon('alert', 'status-icon'),
          h('div', {}, 'Simulated nonce expired — run a fresh live check to continue.')));
        return;
      }
      const c = state.checkin;
      const hamming = hammingDistanceHex(r.signals.photo_dhash, c.dhashHex);
      const score = Number((1 - hamming / 64).toFixed(4));
      const reused = store.usedNonces.has(nonce.nonce_id) || Boolean(findRelease());
      state.attempts += 1;
      const signals = {
        photo_dhash: c.dhashHex,
        dhash_hamming_to_ref: hamming,
        same_pet_score: score,
        nonce_reused: reused,
        dwell_ms_bucket: dwellBucket(performance.now() - (state.checkinStart || state.flowStart)),
        tap_count_bucket: tapBucket(state.clicks),
        pointer_entropy: state.pointerMoves > 30 ? 'high' : state.pointerMoves > 8 ? 'medium' : 'low',
        claim_velocity_24h_bucket: velocityBucket(state.attempts),
        session_rate_bucket: state.attempts > 20 ? 'high' : state.attempts > 5 ? 'elevated' : 'normal',
      };
      const rule = evaluateAbuseRules(signals, thresholds);
      const telemetry = buildTelemetry(signals, state.attempts, 'checkin_verify', thresholds);
      const head = [
        h('div', { class: 'spread' },
          h('div', {}, h('h3', {}, `M3/M4: ${rule.verdict}`)),
          statusBadge(rule.verdict)),
        h('div', { class: 'chip-row' },
          rule.rule_hits.length ? rule.rule_hits.map(x => badge(x, rule.verdict === 'BLOCK' ? 'danger' : 'warn', 'alert')) : badge('No rule hits', 'ok', 'check')),
        h('p', { class: 'small' }, `dHash Hamming ${hamming} · same-pet score ${score.toFixed(4)} · nonce ${nonce.nonce_id}`),
      ];
      if (rule.verdict !== 'ALLOW') {
        resultOutEl.replaceChildren(
          ...head,
          h('p', { class: 'small' }, rule.verdict === 'REVIEW'
            ? 'Under review — no money released. This is not an error; it is queued for manual review.'
            : 'Blocked by deterministic anti-abuse rules — no money released and no ledger release event written.'),
          detailsSummary('Show telemetry JSON', jsonBlock(telemetry), false));
        return;
      }

      const now = new Date();
      const petRef = makePetRef(state.photo?.dhashHex || nonce.nonce_id);
      const rescuerRef = makeRescuerRef('mock-rescuer-pawpilot');
      const receipt = makeReceiptId(`release:${nonce.nonce_id}`);
      let res = appendRelease(store.ledger, {
        event_type: 'CARE_DAY_RELEASED', created_at: now.toISOString(),
        amount_rm: careDayCost, split: { platform_rm: 0, care_day_rm: careDayCost, care_days: 1 },
        payment: { provider: 'mock-simulated', payment_ref: 'sim_release_' + nonce.nonce_id, fee_rm: 0, live: false },
        nonce, release_verification: {
          method: 'photo_checkin', verdict: 'ALLOW', dhash_hamming: hamming,
          same_pet_score: score, verification_mode: 'simulated_nonce',
        },
        pet_ref: petRef, rescuer_ref: rescuerRef, receipt_id: receipt,
      });
      store.ledger = res.events;
      const parts = [...head];
      if (!res.duplicate) {
        store.usedNonces.add(nonce.nonce_id);
        res = appendEvent(store.ledger, {
          event_type: 'SPONSOR_MATCH', idempotency_key: `sponsor:${nonce.nonce_id}`, created_at: now.toISOString(),
          amount_rm: Number(perTicket.sponsorMatch.toFixed(2)),
          split: { platform_rm: 0, care_day_rm: 0, care_days: 0 },
          payment: { provider: 'mock-simulated', payment_ref: 'sim_sponsor_' + nonce.nonce_id, fee_rm: 0, live: false },
          sponsor: {
            sponsor_ref: 'mock_pawpilot-care', mock: true,
            cap_rm: Number(unitEconomics.inputs.sponsor.cap_rm_per_1000_mau.p50),
          },
          pet_ref: petRef, rescuer_ref: rescuerRef, receipt_id: makeReceiptId(`sponsor:${nonce.nonce_id}`),
        });
        store.ledger = res.events;
        store.persist();
        parts.push(h('p', { class: 'small' }, `Verified — ${fmtRM(careDayCost)} released to the simulated clinic/rescuer receipt.`));
        parts.push(h('div', { class: 'callout callout-ok', role: 'status' },
          icon('check', 'status-icon'),
          h('div', {}, h('strong', {}, `Release receipt ${receipt} · mock sponsor matched ${fmtRM(perTicket.sponsorMatch)}`),
            h('p', { class: 'small' }, 'SIMULATED / SANDBOX — No real charges. Sponsor match released only because this event was ALLOW.'))));
      } else {
        parts.push(h('p', { class: 'small' }, 'Existing release returned — exactly one CARE_DAY_RELEASED event per nonce.'));
      }
      parts.push(detailsSummary('Show telemetry JSON', jsonBlock(telemetry), false));
      resultOutEl.replaceChildren(...parts);
      if (!res.duplicate) renderLedger();
    });

    const card = h('article', { class: 'card card-pad' },
      h('div', { class: 'spread' },
        h('div', {}, h('h2', {}, 'Verify a care day')),
        badge('M3 dHash + M4 rules', 'neutral', 'info')),
      paid
        ? h('div', { class: 'stack' },
          h('p', { class: 'muted small' }, 'Check-in compares a new photo against the registered reference hash. A recycled/duplicate photo (Hamming ≤ 6) is blocked; a reused nonce is blocked; dwell under 1s is sent to REVIEW.'),
          h('div', { class: 'cta-row' },
            h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => setCheckin('catA', null) }, 'Use same photo (duplicate)'),
            h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => setCheckin('catA2', null) }, 'Use Second angle (same pet)'),
            h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => setCheckin('dogB', null) }, 'Use different pet'),
            h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => checkinInput.click() }, 'Upload check-in photo'),
            checkinInput),
          checkinState,
          h('div', { class: 'cta-row' }, verifyBtn),
          resultOutEl)
        : h('div', { class: 'callout callout-info' },
          icon('info', 'status-icon'),
          h('div', {}, h('strong', {}, 'Complete the simulated checkout first.'), h('p', { class: 'small' }, 'Once a care day is funded, the check-in verifier unlocks and writes to the same ledger.'))));
    if (paid) renderCheckinPreview();
    return card;
  }

  // ---------------- ledger rendering ----------------
  function renderLedger() {
    clear(ledgerOut);
    const events = store.ledger;
    if (!events.length) {
      ledgerOut.appendChild(h('div', { class: 'empty-state' },
        h('strong', {}, 'No ledger events yet'),
        h('p', { class: 'small muted' }, 'Complete the simulated checkout to write the first event.')));
      return;
    }
    ledgerOut.appendChild(table(['Event', 'Amount', 'Receipt', 'Idempotency key', 'Prev hash', 'Event hash'], events.map(e => [
      e.event_type,
      fmtRM(e.amount_rm),
      e.receipt_id,
      h('code', { class: 'hash' }, e.idempotency_key),
      h('code', { class: 'hash' }, shortHash(e.prev_event_hash, 8, 4)),
      h('code', { class: 'hash' }, shortHash(e.event_hash, 8, 4)),
    ])));
    ledgerOut.appendChild(detailsSummary('Show full ledger JSON (validate against schemas/donation_ledger_event.json)', jsonBlock(events), false));
  }

  // initial paint
  renderPhoto();
  renderResult(false);

  el._cleanup = () => {
    state.draftRaw = readRawForm(form, contract);
    state.draftDescription = textarea.value;
    viewDisposed = true;
    photoSeq += 1;
    checkinSeq += 1;
  };
  return el;
}
