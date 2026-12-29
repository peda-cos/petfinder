// M4 deterministic anti-abuse rules. Port of src/evaluate.py M4 block.
// Pure ES module, no fitted model, no DOM, no fs.

import { uuidFromSeed } from './ledger.js';

const RULE_HIT_ORDER = [
  'nonce_reused', 'dhash_near_duplicate', 'same_pet_below_threshold',
  'rate_limit_exceeded', 'dwell_too_short', 'claim_velocity',
];

// Same defaults as evaluate.py ABUSE_THRESHOLDS; the app passes thresholds
// read from artifacts/metrics.json m4.thresholds at runtime.
const DEFAULT_ABUSE_THRESHOLDS = {
  hamming_near_dup_max: 6,
  same_pet_min: 0.60,
  dwell_too_short_bucket: 'lt_1s',
  claim_velocity_review_buckets: ['6_20'],
  claim_velocity_block_bucket: 'gt_20',
  rate_limit_bucket: 'high',
};

export function evaluateAbuseRules(signals, thresholds) {
  const th = { ...DEFAULT_ABUSE_THRESHOLDS, ...(thresholds || {}) };
  const rawH = signals.dhash_hamming_to_ref;
  const rawScore = signals.same_pet_score;
  const h = Number(rawH);
  const sc = Number(rawScore);
  const validH = rawH !== null && rawH !== undefined && rawH !== '' && typeof rawH !== 'boolean'
    && Number.isFinite(h) && h >= 0 && h <= 64;
  const validScore = rawScore !== null && rawScore !== undefined && rawScore !== '' && typeof rawScore !== 'boolean'
    && Number.isFinite(sc) && sc >= 0 && sc <= 1;
  const hits = new Set();
  if (signals.nonce_reused) hits.add('nonce_reused');
  if (validH && Math.trunc(h) <= Math.trunc(th.hamming_near_dup_max)) {
    hits.add('dhash_near_duplicate');
  }
  if (validScore && sc < Number(th.same_pet_min)) {
    hits.add('same_pet_below_threshold');
  }
  if (signals.session_rate_bucket === th.rate_limit_bucket) hits.add('rate_limit_exceeded');
  if (signals.dwell_ms_bucket === th.dwell_too_short_bucket) hits.add('dwell_too_short');
  const cv = signals.claim_velocity_24h_bucket;
  if ((th.claim_velocity_review_buckets || []).includes(cv) || cv === th.claim_velocity_block_bucket) {
    hits.add('claim_velocity');
  }
  const blockHits = new Set(['nonce_reused', 'dhash_near_duplicate', 'rate_limit_exceeded']);
  if (hits.has('claim_velocity') && cv === th.claim_velocity_block_bucket) blockHits.add('claim_velocity');
  let verdict = 'ALLOW';
  if ([...hits].some(hit => blockHits.has(hit))) verdict = 'BLOCK';
  else if (hits.size > 0 || !validH || !validScore) verdict = 'REVIEW';
  const ordered = RULE_HIT_ORDER.filter(hit => hits.has(hit));
  return { verdict, rule_hits: ordered };
}

export function riskScore(signals) {
  let s = 0.0;
  if (signals.nonce_reused) s += 1.0;
  const h = signals.dhash_hamming_to_ref;
  s += h <= 6 ? 0.9 : Math.max(0.0, (18.0 - h) / 18.0) * 0.4;
  s += (1.0 - Number(signals.same_pet_score)) * 0.5;
  s += ({ normal: 0.0, elevated: 0.25, high: 0.7 })[signals.session_rate_bucket] ?? 0;
  s += ({ lt_1s: 0.55, '1s_5s': 0.1, '5s_30s': 0.0, gt_30s: 0.0 })[signals.dwell_ms_bucket] ?? 0;
  s += ({ low: 0.25, medium: 0.05, high: 0.0 })[signals.pointer_entropy] ?? 0;
  s += ({ '0_1': 0.0, '2_5': 0.1, '6_20': 0.45, gt_20: 0.8 })[signals.claim_velocity_24h_bucket] ?? 0;
  return s;
}

const TELEMETRY_SURFACES = new Set(['checkin_verify', 'checkout', 'sponsor_match', 'embed_widget']);
const TELEMETRY_SIGNAL_KEYS = [
  'photo_dhash', 'dhash_hamming_to_ref', 'same_pet_score', 'nonce_reused',
  'dwell_ms_bucket', 'tap_count_bucket', 'pointer_entropy',
  'claim_velocity_24h_bucket', 'session_rate_bucket',
];

export function buildTelemetry(signals, index = 0, surface = 'checkin_verify', thresholds) {
  if (!TELEMETRY_SURFACES.has(surface)) throw new Error('invalid telemetry surface');
  const { verdict, rule_hits } = evaluateAbuseRules(signals, thresholds);
  const seed = `${index}:${surface}:${verdict}:${signals.photo_dhash || ''}`;
  const cleanSignals = {};
  for (const k of TELEMETRY_SIGNAL_KEYS) cleanSignals[k] = signals[k];
  return {
    schema_version: '1.0.0',
    telemetry_id: uuidFromSeed(seed),
    collected_at: '2026-12-23T22:40:00Z',
    surface,
    signals: cleanSignals,
    verdict,
    rule_hits,
    privacy: { pii_included: false, ip_retained: false, raw_photo_retained: false, free_text_included: false },
    units: { time: 'bucket', score: '0-1', hash: '64-bit dhash' },
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hex16(rng) {
  let s = '';
  for (let i = 0; i < 16; i++) s += Math.floor(rng() * 16).toString(16);
  return s;
}

function pick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }

function baseLegit(rng, lowQuality = false) {
  const score = lowQuality ? (0.45 + rng() * 0.14) : (0.66 + rng() * 0.33);
  return {
    photo_dhash: hex16(rng),
    dhash_hamming_to_ref: 10 + Math.floor(rng() * 20),
    same_pet_score: Math.round(score * 10000) / 10000,
    nonce_reused: false,
    dwell_ms_bucket: pick(rng, ['5s_30s', 'gt_30s', 'gt_30s']),
    tap_count_bucket: pick(rng, ['4_10', '11_30']),
    pointer_entropy: pick(rng, ['medium', 'high']),
    claim_velocity_24h_bucket: pick(rng, ['0_1', '0_1', '2_5']),
    session_rate_bucket: 'normal',
  };
}

export const PROFILE_NAMES = [
  'legit_human', 'legit_poor_photo', 'burst', 'sybil', 'replay_nonce',
  'recycled_photo', 'impossible_tempo', 'low_same_pet', 'ood_unseen_combo',
];

export function generateProfileSignals(profile, seed = 42) {
  const idx = PROFILE_NAMES.indexOf(profile);
  if (idx < 0) throw new Error('unknown abuse profile: ' + profile);
  const rng = mulberry32(seed + idx * 7919);
  if (profile === 'legit_human') return baseLegit(rng, false);
  if (profile === 'legit_poor_photo') return baseLegit(rng, true);
  const s = baseLegit(rng);
  if (profile === 'burst') {
    s.claim_velocity_24h_bucket = 'gt_20';
    s.session_rate_bucket = 'elevated';
  } else if (profile === 'sybil') {
    s.session_rate_bucket = 'high';
    s.claim_velocity_24h_bucket = '6_20';
  } else if (profile === 'replay_nonce') {
    s.nonce_reused = true;
  } else if (profile === 'recycled_photo') {
    s.dhash_hamming_to_ref = Math.floor(rng() * 7);
    s.same_pet_score = Math.round((0.85 + rng() * 0.15) * 10000) / 10000;
  } else if (profile === 'impossible_tempo') {
    s.dwell_ms_bucket = 'lt_1s';
    s.tap_count_bucket = 'gt_30';
    s.pointer_entropy = 'low';
  } else if (profile === 'low_same_pet') {
    s.same_pet_score = Math.round((rng() * 0.55) * 10000) / 10000;
  } else if (profile === 'ood_unseen_combo') {
    s.nonce_reused = true;
    s.dhash_hamming_to_ref = Math.floor(rng() * 3);
    s.same_pet_score = 0.0;
    s.dwell_ms_bucket = 'lt_1s';
    s.tap_count_bucket = 'gt_30';
    s.pointer_entropy = 'low';
    s.claim_velocity_24h_bucket = 'gt_20';
    s.session_rate_bucket = 'high';
  }
  return s;
}
