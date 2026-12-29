// Node test suite for the shared browser/Node core (no DOM, no external deps).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { extractFeatures, extractFeaturesFromCleaned, cleanInputs, descriptionLength, featureNames } from '../core/contract.js';
import { predict, predictWithDrivers } from '../core/gbdt.js';
import { dhashFromPixels, hammingDistanceHex, popcountHex } from '../core/dhash.js';
import { imageCanvasFeatures } from '../core/photo.js';
import {
  evaluateAbuseRules, riskScore, buildTelemetry, generateProfileSignals,
  PROFILE_NAMES,
} from '../core/abuse.js';
import {
  appendEvent, appendRelease, makeNonce, makeReceiptId, makePetRef, makeRescuerRef,
  GENESIS, LEDGER_LABEL, eventHash, validLedgerPrefix,
} from '../core/ledger.js';
import {
  computeSplitScenario, stressCase, stressDefaults,
  transparencyScenario, baselineMatches,
} from '../core/economics.js';
import { buildTrustViewModel, buildTransparencyViewModel, modelIdentity } from '../core/data.js';
import { validateUploadMeta, sniffImageMagic, MAX_UPLOAD_BYTES, dwellBucket, tapBucket, velocityBucket } from '../core/upload.js';
import { sha256Hex } from '../core/sha256.js';
import { renderSyntheticPet } from '../core/samples.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const readJson = p => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

const contract = readJson('schemas/examples/feature_contract.valid.json');
const parity = readJson('schemas/parity_vector.json');
const model = readJson('artifacts/models/pawpilot-care-cost-m1.json');
const metadata = readJson('artifacts/model_metadata.json');
const metadataM3 = readJson('artifacts/model_metadata_m3.json');
const metrics = readJson('artifacts/metrics.json');
const unit = readJson('artifacts/unit_economics.json');

const venvPy = path.join(ROOT, '.venv', 'bin', 'python');
const python = fs.existsSync(venvPy) ? venvPy : 'python3';

function validateWithSchema(schemaRel, instances) {
  const py = `
import sys, json
from jsonschema import Draft202012Validator, FormatChecker
schema = json.load(open(sys.argv[1], encoding='utf-8'))
items = json.load(sys.stdin)
errs = []
for i, item in enumerate(items):
    for err in Draft202012Validator(schema, format_checker=FormatChecker()).iter_errors(item):
        errs.append(f"{i}: {err.message}")
print(json.dumps({"valid": not errs, "errors": errs}))
`;
  const res = spawnSync(python, ['-c', py, path.join(ROOT, schemaRel)], {
    input: JSON.stringify(instances), encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error('schema validator failed: ' + res.stderr);
  return JSON.parse(res.stdout);
}

test('feature contract matches parity vector exactly', () => {
  const features = extractFeatures(parity.raw_input, contract);
  assert.deepEqual(features, parity.expected_features.values);
  assert.deepEqual(featureNames(contract), parity.expected_features.order);
  assert.equal(features.length, 24);
  assert.deepEqual(extractFeaturesFromCleaned(cleanInputs(parity.raw_input, contract).cleaned, contract), features);
});

test('JSON-GBDT model output matches parity vector within 1e-4', () => {
  const features = extractFeatures(parity.raw_input, contract);
  const out = predict(model, features);
  const exp = parity.expected_output.js.value;
  for (const key of ['expected_care_cost_rm', 'band_p10_rm', 'band_p90_rm', 'long_stay_probability']) {
    assert.ok(Math.abs(out[key] - exp[key]) <= 1e-4, `${key}: ${out[key]} vs ${exp[key]}`);
  }
  out.ordinal_probs.forEach((p, i) => {
    assert.ok(Math.abs(p - exp.ordinal_probs[i]) <= 1e-4, `ordinal_probs[${i}]`);
  });
  assert.equal(model.feature_order.join(','), parity.expected_features.order.join(','));
});

test('drivers are deterministic finite and sorted by absolute contribution', () => {
  const features = extractFeatures(parity.raw_input, contract);
  const a = predictWithDrivers(model, features, contract);
  const b = predictWithDrivers(model, features, contract);
  assert.deepEqual(a, b);
  assert.ok(a.drivers.length >= 1 && a.drivers.length <= 5);
  for (const d of a.drivers) {
    assert.ok(Number.isFinite(d.contribution_rm));
    assert.ok(d.direction === 'increases' || d.direction === 'decreases');
  }
  for (let i = 1; i < a.drivers.length; i++) {
    assert.ok(Math.abs(a.drivers[i - 1].contribution_rm) >= Math.abs(a.drivers[i].contribution_rm));
  }
  const refDrivers = (xv) => {
    const base = predict(model, xv).expected_care_cost_rm;
    const cands = [];
    for (let idx = 0; idx < contract.features.length; idx++) {
      const f = contract.features[idx];
      const probe = xv.slice();
      probe[idx] = Number(f.missing_fill);
      const cf = predict(model, probe).expected_care_cost_rm;
      if (!Number.isFinite(cf)) continue;
      const contribution = base - cf;
      if (Math.abs(contribution) > 1e-9) {
        cands.push({ feature: f.name, direction: contribution > 0 ? 'increases' : 'decreases', contribution_rm: contribution });
      }
    }
    cands.sort((a, b) => Math.abs(b.contribution_rm) - Math.abs(a.contribution_rm));
    const out = cands.slice(0, 4);
    if (out.length === 0) out.push({ feature: contract.features[0].name, direction: 'decreases', contribution_rm: 0.0 });
    return out;
  };
  for (let i = 0; i < 30; i++) {
    const raw = { ...parity.raw_input, age_months: (i * 37) % 300, fee_rm: (i * 53) % 10000, quantity: (i % 24), description_len: (i * 91) % 2500 };
    if (i % 4 === 0) raw.fee_rm = null;
    if (i % 7 === 0) raw.species = 'cat';
    const xi = extractFeatures(raw, contract);
    assert.deepEqual(predictWithDrivers(model, xi, contract), { prediction: predict(model, xi), drivers: refDrivers(xi) });
  }
});

test('model artifact bytes hash matches metadata model_hash', () => {
  const bytes = fs.readFileSync(path.join(ROOT, 'artifacts/models/pawpilot-care-cost-m1.json'));
  assert.equal('sha256:' + sha256Hex(new Uint8Array(bytes)), metadata.model_hash);
  const m3bytes = fs.readFileSync(path.join(ROOT, 'artifacts/models/pawpilot-same-pet-verifier.json'));
  assert.equal('sha256:' + sha256Hex(new Uint8Array(m3bytes)), metadataM3.model_hash);
});

test('dHash matches a Pillow bilinear/luma-601 reference (fixture files or synthetic pixels)', () => {
  const py = `
import sys, json, base64
from PIL import Image
items = json.load(sys.stdin)
out = []
for it in items:
    w, h = it['w'], it['h']
    raw = base64.b64decode(it['rgb_b64'])
    im = Image.frombytes('RGB', (w, h), raw).resize((9, 8), Image.Resampling.BILINEAR)
    px = im.tobytes()
    bits = 0
    for y in range(8):
        for x in range(9):
            i = (y * 9 + x) * 3
            r, g, b = px[i], px[i + 1], px[i + 2]
            luma = 0.299 * r + 0.587 * g + 0.114 * b
            if x > 0:
                bits = (bits << 1) | (1 if luma > prev else 0)
            prev = luma
    out.append(f'{bits:016x}')
print(json.dumps(out))
`;
  const items = [];
  // Self-contained synthetic RGB buffers make this test work in a clean clone
  // (artifacts/fixture_dataset is gitignored).
  for (const [w, h, seed] of [[37, 29, 7], [64, 48, 19], [920, 690, 42]]) {
    const rgb = new Uint8Array(w * h * 3);
    let x = seed >>> 0;
    for (let i = 0; i < rgb.length; i++) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      const rnd = x & 0xff;
      const px = Math.floor(i / 3);
      const yy = Math.floor(px / w), xx = px % w;
      rgb[i] = (i % 3 === 0)
        ? Math.floor((xx / w) * 255 * 0.6 + rnd * 0.4)
        : (i % 3 === 1)
          ? Math.floor((yy / h) * 255 * 0.5 + ((xx ^ yy) & 31) * 4)
          : Math.floor(Math.sin((xx + yy) / 9) * 120 + 127);
    }
    items.push({ w, h, rgb, rgb_b64: Buffer.from(rgb).toString('base64') });
  }
  const runPillow = arr => {
    const res = spawnSync(python, ['-c', py], {
      input: JSON.stringify(arr.map(it => ({ w: it.w, h: it.h, rgb_b64: it.rgb_b64 }))),
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
    if (res.status !== 0) throw new Error('Pillow decode failed: ' + res.stderr);
    return JSON.parse(res.stdout);
  };
  const expectedSynth = runPillow(items);
  items.forEach((it, i) => {
    const got = dhashFromPixels(it.rgb, it.w, it.h, 3);
    assert.equal(got, expectedSynth[i], `synthetic dHash mismatch for case ${i}`);
  });

  // When the local synthetic fixture exists, also verify up to 10 fixture
  // images against artifacts/dhash_clusters.csv (same production decode path).
  const csvPath = path.join(ROOT, 'artifacts/dhash_clusters.csv');
  const searchDirs = [
    'artifacts/fixture_dataset/petfinder-pawpularity-score/train',
    'artifacts/fixture_dataset/petfinder-pawpularity-score/test',
    'artifacts/fixture_dataset/petfinder-adoption-prediction/train_images',
    'artifacts/fixture_dataset/petfinder-adoption-prediction/test_images',
  ].map(d => path.join(ROOT, d));
  if (!fs.existsSync(csvPath)) return;
  const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
  const header = lines[0].split(',');
  const rows = lines.slice(1).map(l => {
    const cols = l.split(',');
    return Object.fromEntries(header.map((h, i) => [h, cols[i]]));
  });
  const candidates = [];
  for (const row of rows) {
    for (const dir of searchDirs) {
      const p = path.join(dir, row.id + '.jpg');
      if (fs.existsSync(p)) { candidates.push({ row, p }); break; }
    }
    if (candidates.length >= 10) break;
  }
  if (!candidates.length) return;
  const py2 = `
import sys, json, base64
from PIL import Image
paths = json.load(sys.stdin)
out = []
for p in paths:
    with Image.open(p) as im:
        rgb = im.convert('RGB')
        out.append({'w': rgb.size[0], 'h': rgb.size[1], 'rgb': base64.b64encode(rgb.tobytes()).decode()})
print(json.dumps(out))
`;
  const res = spawnSync(python, ['-c', py2], {
    input: JSON.stringify(candidates.map(c => c.p)), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error('Pillow decode failed: ' + res.stderr);
  const decoded = JSON.parse(res.stdout);
  decoded.forEach((img, i) => {
    const rgb = new Uint8Array(Buffer.from(img.rgb, 'base64'));
    const got = dhashFromPixels(rgb, img.w, img.h, 3);
    assert.equal(got, candidates[i].row.dhash_hex, `dHash mismatch for ${candidates[i].row.id}`);
  });
});

test('dHash and photo diagnostics handle 1x1 and synthetic samples without NaN', () => {
  const px = new Uint8ClampedArray([10, 20, 30, 255]);
  assert.equal(dhashFromPixels(px, 1, 1, 4), '0000000000000000');
  const out = imageCanvasFeatures(px, 1, 1);
  for (const [k, v] of Object.entries(out.features)) {
    assert.ok(Number.isFinite(v), `1x1 feature ${k} not finite: ${v}`);
  }
  assert.equal(out.features.width, 1);
  assert.equal(out.features.aspect_ratio, 1);
  assert.equal(out.dhashHex.length, 16);
  const a = renderSyntheticPet('catA');
  const a2 = renderSyntheticPet('catA2');
  const dog = renderSyntheticPet('dogB');
  const ha = dhashFromPixels(a.data, a.width, a.height, 4);
  const ha2 = dhashFromPixels(a2.data, a2.width, a2.height, 4);
  assert.equal(ha, dhashFromPixels(renderSyntheticPet('catA').data, a.width, a.height, 4));
  const h12 = hammingDistanceHex(ha, ha2);
  assert.ok(h12 > 6 && h12 < 25.6, `same-pet angle hamming expected 7..25, got ${h12}`);
  assert.ok(hammingDistanceHex(ha, dhashFromPixels(dog.data, dog.width, dog.height, 4)) > 25.6);
  assert.equal(popcountHex('0000000000000000'), 0);
  assert.throws(() => hammingDistanceHex('', ha), /hex/);
  assert.throws(() => popcountHex('zzzz'), /hex/);
  assert.equal(hammingDistanceHex(ha, ha), 0);
});

test('edge-case inputs never produce NaN and follow missing-fill policy', () => {
  const age0 = extractFeatures({ ...parity.raw_input, age_months: 0 }, contract);
  assert.equal(age0[1], 0);
  assert.equal(age0[2], 1);
  const age999 = extractFeatures({ ...parity.raw_input, age_months: 999 }, contract);
  assert.equal(age999[1], 0);
  assert.equal(age999[2], 0);
  assert.ok(age999.every(Number.isFinite));
  const emptyText = extractFeatures({ ...parity.raw_input, description_len: 0 }, contract);
  assert.equal(emptyText[22], 0);
  assert.equal(emptyText[23], 0);
  const huge = descriptionLength('a'.repeat(100000));
  assert.equal(huge, 100000);
  const hugeFeatures = extractFeatures({ ...parity.raw_input, description_len: huge }, contract);
  assert.ok(hugeFeatures.every(Number.isFinite));
  assert.equal(hugeFeatures[22], 0); // out of contract range -> missing_fill
  assert.equal(descriptionLength('  🐾 cat  '), 5);
  const allNull = extractFeatures({}, contract);
  assert.ok(allNull.every(Number.isFinite));
  const { status } = cleanInputs({ ...parity.raw_input, age_months: 999, description_len: '' }, contract);
  assert.equal(status.age_months, 'invalid');
  assert.equal(status.description_len, 'missing');
  // 999 is a valid float64 input to the evaluator even when out of contract range
  const pred = predict(model, age999);
  assert.ok(Number.isFinite(pred.expected_care_cost_rm));
});

test('upload boundary handles renamed txt/jpg, empty, >10MB and buckets', () => {
  assert.equal(sniffImageMagic(new TextEncoder().encode('this is a text file, not a jpeg')), null);
  assert.equal(sniffImageMagic(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.equal(validateUploadMeta({ name: 'notes.txt.jpg', size: 42, type: 'image/jpeg' }).ok, true);
  assert.equal(validateUploadMeta({ name: 'empty.jpg', size: 0, type: 'image/jpeg' }).code, 'empty_file');
  const tooBig = validateUploadMeta({ name: 'big.jpg', size: MAX_UPLOAD_BYTES + 1, type: 'image/jpeg' });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, 'too_large');
  assert.equal(validateUploadMeta({ name: 'ok.jpg', size: 1024, type: 'image/jpeg' }).ok, true);
  assert.equal(dwellBucket(999), 'lt_1s');
  assert.equal(dwellBucket(1000), '1s_5s');
  assert.equal(dwellBucket(30000), 'gt_30s');
  assert.equal(tapBucket(0), '0_3');
  assert.equal(tapBucket(31), 'gt_30');
  assert.equal(velocityBucket(6), '6_20');
  assert.equal(velocityBucket(21), 'gt_20');
  assert.equal(sniffImageMagic(new TextEncoder().encode('GIF89a')), 'gif');
  assert.equal(sniffImageMagic(new TextEncoder().encode('GIF87a')), 'gif');
  assert.equal(sniffImageMagic(new TextEncoder().encode('GIF1234...')), null);
});

test('M4 rules reproduce expected verdicts and rule_hits', () => {
  const th = metrics.m4.thresholds;
  const legit = generateProfileSignals('legit_human', 7);
  assert.equal(evaluateAbuseRules(legit, th).verdict, 'ALLOW');
  assert.deepEqual(evaluateAbuseRules(legit, th).rule_hits, []);

  const base = {
    photo_dhash: '0123456789abcdef', dhash_hamming_to_ref: 20, same_pet_score: 0.9,
    nonce_reused: false, dwell_ms_bucket: 'gt_30s', tap_count_bucket: '11_30',
    pointer_entropy: 'high', claim_velocity_24h_bucket: '0_1', session_rate_bucket: 'normal',
  };
  let r = evaluateAbuseRules({ ...base, nonce_reused: true }, th);
  assert.equal(r.verdict, 'BLOCK');
  assert.ok(r.rule_hits.includes('nonce_reused'));

  r = evaluateAbuseRules({ ...base, dhash_hamming_to_ref: 6, same_pet_score: 0.9 }, th);
  assert.equal(r.verdict, 'BLOCK');
  assert.ok(r.rule_hits.includes('dhash_near_duplicate'));

  r = evaluateAbuseRules({ ...base, dhash_hamming_to_ref: 7, same_pet_score: 0.9 }, th);
  assert.equal(r.verdict, 'ALLOW');

  r = evaluateAbuseRules({ ...base, dhash_hamming_to_ref: 20, same_pet_score: 0.5 }, th);
  assert.equal(r.verdict, 'REVIEW');
  assert.deepEqual(r.rule_hits, ['same_pet_below_threshold']);

  r = evaluateAbuseRules({ ...base, dwell_ms_bucket: 'lt_1s' }, th);
  assert.equal(r.verdict, 'REVIEW');
  assert.deepEqual(r.rule_hits, ['dwell_too_short']);

  r = evaluateAbuseRules({ ...base, session_rate_bucket: 'high' }, th);
  assert.equal(r.verdict, 'BLOCK');
  assert.ok(r.rule_hits.includes('rate_limit_exceeded'));

  r = evaluateAbuseRules({ ...base, claim_velocity_24h_bucket: '6_20' }, th);
  assert.equal(r.verdict, 'REVIEW');
  assert.deepEqual(r.rule_hits, ['claim_velocity']);

  r = evaluateAbuseRules({ ...base, claim_velocity_24h_bucket: 'gt_20' }, th);
  assert.equal(r.verdict, 'BLOCK');
  assert.ok(r.rule_hits.includes('claim_velocity'));

  // Rule-hit ordering is fixed.
  r = evaluateAbuseRules({ ...base, nonce_reused: true, dhash_hamming_to_ref: 3, same_pet_score: 0.1, session_rate_bucket: 'high', dwell_ms_bucket: 'lt_1s', claim_velocity_24h_bucket: 'gt_20' }, th);
  assert.equal(r.verdict, 'BLOCK');
  assert.deepEqual(r.rule_hits, ['nonce_reused', 'dhash_near_duplicate', 'same_pet_below_threshold', 'rate_limit_exceeded', 'dwell_too_short', 'claim_velocity']);
  assert.ok(riskScore({ ...base, nonce_reused: true }) > riskScore(base));
  assert.equal(evaluateAbuseRules({ ...base, dhash_hamming_to_ref: NaN }, th).verdict, 'REVIEW');
  assert.equal(evaluateAbuseRules({ ...base, dhash_hamming_to_ref: undefined }, th).verdict, 'REVIEW');
  const nullH = evaluateAbuseRules({ ...base, dhash_hamming_to_ref: null }, th);
  assert.equal(nullH.verdict, 'REVIEW');
  assert.ok(!nullH.rule_hits.includes('dhash_near_duplicate'));
  assert.equal(evaluateAbuseRules({ ...base, same_pet_score: NaN }, th).verdict, 'REVIEW');
});

test('M4 profile generator matches metrics.json profile verdicts', () => {
  const th = metrics.m4.thresholds;
  const expected = {};
  for (const [name, block] of Object.entries(metrics.m4.profiles)) {
    const verdicts = Object.keys(block.verdicts);
    assert.equal(verdicts.length, 1, name);
    expected[name] = verdicts[0];
  }
  for (const name of PROFILE_NAMES) {
    const signals = generateProfileSignals(name, 42);
    const { verdict, rule_hits } = evaluateAbuseRules(signals, th);
    assert.equal(verdict, expected[name], `profile ${name}`);
    if (signals.nonce_reused) assert.ok(rule_hits.includes('nonce_reused'));
    const tele = buildTelemetry(signals, 1, 'checkin_verify', th);
    assert.equal(tele.verdict, verdict);
    assert.deepEqual(tele.privacy, { pii_included: false, ip_retained: false, raw_photo_retained: false, free_text_included: false });
  }
  const val = validateWithSchema('schemas/antibot_telemetry.json',
    PROFILE_NAMES.map((n, i) => buildTelemetry(generateProfileSignals(n, 42), i, 'checkin_verify', th)));
  assert.equal(val.valid, true, JSON.stringify(val.errors));
  const probeSig = generateProfileSignals('legit_human', 42);
  assert.throws(() => generateProfileSignals('not_a_profile', 42), /unknown abuse profile/);
  assert.throws(() => buildTelemetry(probeSig, 0, 'bad_surface', th), /surface/);
  const teleA = buildTelemetry(probeSig, 7, 'checkout', th);
  const teleB = buildTelemetry(probeSig, 7, 'checkin_verify', th);
  assert.notEqual(teleA.telemetry_id, teleB.telemetry_id);
  const withExtra = buildTelemetry({ ...probeSig, ip: '10.0.0.1' }, 1, 'checkout', th);
  assert.equal('ip' in withExtra.signals, false);
  assert.equal(validateWithSchema('schemas/antibot_telemetry.json', [teleA, teleB, withExtra]).valid, true);
});

test('ledger events are idempotent, hash-chained and validate against schema', () => {
  const now = Date.UTC(2026, 11, 23, 22, 40, 0);
  const nonce = makeNonce('passport-test', now);
  const context = 'synthetic-test';
  let events = [];
  const passportSpec = {
    event_type: 'PASSPORT_PAID', idempotency_key: 'passport:test-1', created_at: new Date(now).toISOString(),
    amount_rm: 9.0, split: { platform_rm: 4.13, care_day_rm: 4.13, care_days: 4.13 / 6 },
    payment: { provider: 'mock-simulated', payment_ref: 'sim_payment_1', fee_rm: 0, live: false },
    pet_ref: makePetRef(context), rescuer_ref: makeRescuerRef(context), receipt_id: makeReceiptId(context),
  };
  let res = appendEvent(events, passportSpec);
  events = res.events;
  assert.equal(res.duplicate, false);
  assert.equal(events[0].prev_event_hash, GENESIS);
  assert.equal(events[0].label, LEDGER_LABEL);
  assert.equal(events[0].simulation, true);
  assert.equal(events[0].payment.live, false);

  // Retry with same idempotency key -> no second event.
  res = appendEvent(events, passportSpec);
  assert.equal(res.duplicate, true);
  assert.equal(res.events.length, 1);

  res = appendEvent(events, {
    event_type: 'CARE_DAY_FUNDED', idempotency_key: 'fund:' + nonce.nonce_id,
    amount_rm: 6.0, split: { platform_rm: 0, care_day_rm: 6.0, care_days: 1 },
    pet_ref: makePetRef(context), rescuer_ref: makeRescuerRef(context), receipt_id: makeReceiptId(context),
  });
  events = res.events;

  const releaseSpec = {
    event_type: 'CARE_DAY_RELEASED', amount_rm: 6.0,
    split: { platform_rm: 0, care_day_rm: 6.0, care_days: 1 },
    nonce,
    release_verification: { method: 'photo_checkin', verdict: 'ALLOW', dhash_hamming: 12, same_pet_score: 0.8125, verification_mode: 'simulated_nonce' },
    pet_ref: makePetRef(context), rescuer_ref: makeRescuerRef(context), receipt_id: makeReceiptId(context),
  };
  res = appendRelease(events, releaseSpec);
  events = res.events;
  assert.equal(res.duplicate, false);
  assert.equal(res.event.idempotency_key, 'release:' + nonce.nonce_id);
  // Reusing the same nonce -> exactly one release event.
  res = appendRelease(events, { ...releaseSpec, idempotency_key: 'release:another-key' });
  assert.equal(res.duplicate, true);
  assert.equal(res.events.length, 3);
  assert.equal(res.events.filter(e => e.event_type === 'CARE_DAY_RELEASED').length, 1);
  events = res.events;

  res = appendEvent(events, {
    event_type: 'SPONSOR_MATCH', idempotency_key: 'sponsor:' + nonce.nonce_id,
    amount_rm: 2.07, split: { platform_rm: 0, care_day_rm: 0, care_days: 0 },
    sponsor: { sponsor_ref: 'mock_pawpilot-care', mock: true, cap_rm: 50 },
    pet_ref: makePetRef(context), rescuer_ref: makeRescuerRef(context), receipt_id: makeReceiptId(context),
  });
  events = res.events;

  // Hash chain continuity.
  assert.equal(events[0].prev_event_hash, GENESIS);
  for (let i = 1; i < events.length; i++) {
    assert.equal(events[i].prev_event_hash, events[i - 1].event_hash);
  }
  for (const e of events) {
    assert.match(e.event_hash, /^sha256:[0-9a-f]{64}$/);
    assert.match(e.event_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.match(e.receipt_id, /^RCPT-[0-9A-F]{8}$/);
    assert.match(e.pet_ref, /^(pet|synthetic)_[0-9a-f]{8}$/);
    assert.equal(e.simulation, true);
    assert.equal(e.payment.live, false);
    assert.equal(e.currency, 'MYR');
  }
  const val = validateWithSchema('schemas/donation_ledger_event.json', events);
  assert.equal(val.valid, true, JSON.stringify(val.errors));
  // Tampering changes the event hash.
  const tampered = { ...events[0], amount_rm: 10 };
  const recalculated = eventHash(Object.fromEntries(Object.entries(tampered).filter(([k]) => k !== 'event_hash')));
  assert.notEqual(recalculated, events[0].event_hash);
  const full = events;
  assert.equal(validLedgerPrefix(JSON.parse(JSON.stringify(full))).length, full.length);
  const tamperedAmt = JSON.parse(JSON.stringify(full));
  tamperedAmt[1].amount_rm += 1;
  assert.equal(validLedgerPrefix(tamperedAmt).length, 1);
  const brokenPrev = JSON.parse(JSON.stringify(full));
  brokenPrev[1].prev_event_hash = GENESIS;
  assert.equal(validLedgerPrefix(brokenPrev).length, 1);
  const dupKey = JSON.parse(JSON.stringify(full));
  dupKey[1].idempotency_key = dupKey[0].idempotency_key;
  const dupBody = { ...dupKey[1] };
  delete dupBody.event_hash;
  dupKey[1].event_hash = eventHash(dupBody);
  assert.equal(validLedgerPrefix(dupKey).length, 1);
  assert.throws(() => appendEvent(full, { ...passportSpec, amount_rm: 10 }), /idempotency_key conflict/);
  assert.throws(() => appendEvent([], { ...passportSpec, idempotency_key: undefined }), /idempotency_key/);
  assert.throws(() => appendEvent([], { ...passportSpec, idempotency_key: 'short' }), /idempotency_key/);
  assert.throws(() => appendEvent([], { ...passportSpec, amount_rm: NaN }), /amount_rm/);
  assert.throws(() => appendEvent([], { ...passportSpec, amount_rm: -1 }), /amount_rm/);
  assert.throws(() => appendEvent([], { ...passportSpec, event_type: 'BOGUS' }), /event_type/);
  const extraNonceRes = appendRelease([], {
    ...releaseSpec, event_type: 'PASSPORT_PAID', nonce: { ...nonce, rogue: 1 },
  });
  assert.equal(extraNonceRes.event.event_type, 'CARE_DAY_RELEASED');
  assert.deepEqual(Object.keys(extraNonceRes.event.nonce).sort(),
    ['expires_at', 'issued_at', 'nonce_id', 'single_use']);
  assert.equal(validateWithSchema('schemas/donation_ledger_event.json', [extraNonceRes.event]).valid, true);
});

test('app data modules do not diverge from unit_economics.json and metrics.json', () => {
  // Transparency formulas reproduce the artifact baseline exactly.
  const base = baselineMatches(unit);
  assert.equal(base.ok, true, JSON.stringify(base.diffs));
  const scen = transparencyScenario(unit);
  const artV1 = unit.split_gross.v1_simulated;
  assert.equal(scen.v1.gross_rm, artV1.gross_rm);
  assert.equal(scen.v1.shelter_rm, artV1.shelter_rm);
  assert.equal(scen.v1.individual_rescuer_rm, artV1.individual_rescuer_rm);
  assert.equal(scen.v1.petfinder_rm, artV1.petfinder_rm);
  assert.equal(scen.v1.reserve_rm, artV1.reserve_rm);
  assert.equal(scen.v1.review_rm, artV1.review_rm);
  assert.equal(scen.live.psp_fee_rm, unit.split_gross.if_live_stripe.psp_fee_rm);
  assert.equal(scen.live.net_distributable_rm, unit.split_gross.if_live_stripe.net_distributable_rm);
  assert.equal(scen.v1.closes_100pct, true);
  // Adjustable assumptions recalculate from formulas.
  const changed = computeSplitScenario(unit, { careDayCost: 10 }, false);
  assert.ok(changed.gross_rm === artV1.gross_rm);
  assert.ok(Math.abs(changed.care_days - changed.care_pool_rm / 10) < 1e-9);
  const higherFpr = computeSplitScenario(unit, { fpr: 0.1 }, false);
  assert.ok(higherFpr.review_rm > artV1.review_rm);

  // Stress curve values recomputed from formulas equal the artifact curve.
  const sd = stressDefaults(unit);
  for (const point of unit.stress_test.block_rate_curve) {
    const s10 = stressCase(unit, { ...sd, blockRate: point.block_rate, fpr: sd.fprSynthetic });
    const s02 = stressCase(unit, { ...sd, blockRate: point.block_rate, fpr: sd.fprTarget });
    for (const key of ['total_loss_rm', 'care_days_drained_rm', 'match_drained_rm', 'delayed_legit_rm', 'review_hours_rm', 'approved_attacks', 'flags_for_review']) {
      assert.equal(s10[key], point.fpr_synthetic_0_10[key], `curve fpr_synthetic ${point.block_rate} ${key}`);
      assert.equal(s02[key], point.fpr_target_0_02[key], `curve fpr_target ${point.block_rate} ${key}`);
    }
  }
  assert.equal(unit.stress_test.protection_pays_off_at_or_above_malicious_share, 0.2);
  assert.equal(unit.attacker_economics.break_even_block_rate['match_0.5'], 0.7778);

  // View models read artifact values verbatim.
  const tv = buildTransparencyViewModel(unit);
  assert.equal(tv.splitGross.v1_simulated.gross_rm, 135);
  assert.equal(tv.splitGross.v1_simulated.shelter_rm, 15.49);
  assert.equal(tv.splitGross.v1_simulated.individual_rescuer_rm, 46.47);
  assert.equal(tv.splitGross.v1_simulated.petfinder_rm, 61.95);
  assert.equal(tv.splitGross.v1_simulated.reserve_rm, 6.75);
  assert.equal(tv.splitGross.v1_simulated.review_rm, 4.34);
  assert.equal(tv.splitGross.if_live_stripe.psp_fee_rm, 19.05);
  assert.equal(tv.stressTest.protection_pays_off_at_or_above_malicious_share,
    unit.stress_test.protection_pays_off_at_or_above_malicious_share);
  assert.equal(tv.per1000Mau.gross_rm.p50, unit.per_1000_mau.gross_rm.p50);
  assert.equal(tv.stressTest.synthetic_point.total_loss_rm_at_50pct_malicious,
    unit.stress_test.synthetic_point.total_loss_rm_at_50pct_malicious);

  const trust = buildTrustViewModel({ metrics, metadata, metadataM3, parity, unitEconomics: unit });
  assert.equal(trust.m1.metrics.mae_rm, metrics.m1.metrics.mae_rm);
  assert.equal(trust.m1.gate.model_mae_rm, metrics.m1.gate.model_mae_rm);
  assert.equal(trust.m1.gate.median_baseline_mae_rm, metrics.m1.gate.median_baseline_mae_rm);
  assert.equal(trust.m1.gate.relative_improvement_vs_median, metrics.m1.gate.relative_improvement_vs_median);
  assert.equal(trust.m1.gate.passed_beats_median_by_20pct, false);
  assert.equal(trust.m2.gate.passed, false);
  assert.equal(trust.m2.exported, false);
  assert.equal(trust.m3.status, metrics.m3.status);
  assert.equal(trust.m3.n_pos, metrics.m3.n_pos);
  assert.equal(trust.m4.synthetic_suite.tpr_not_ALLOW, metrics.m4.synthetic_suite.tpr_not_ALLOW);
  assert.equal(trust.m4.synthetic_suite.fpr_not_ALLOW, metrics.m4.synthetic_suite.fpr_not_ALLOW);
  assert.equal(trust.ablation.length, metrics.ablation.length);
  assert.equal(trust.provenance, metrics.provenance);
  const id = modelIdentity(metadata, contract, parity);
  assert.equal(id.modelHash, metadata.model_hash);
  assert.equal(id.contractVersion, metadata.feature_contract_version);
  assert.equal(id.gzip9Bytes, metadata.artifact.compressed_bytes);
  assert.equal(id.parityStatus, 'PINNED');
});
