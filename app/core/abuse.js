// M4 deterministic anti-abuse rules. Port of src/evaluate.py M4 block.
// Pure ES module, no fitted model, no DOM, no fs.

export const RULE_HIT_ORDER = [
  'nonce_reused', 'dhash_near_duplicate', 'same_pet_below_threshold',
  'rate_limit_exceeded', 'dwell_too_short', 'claim_velocity',
];

// Same defaults as evaluate.py ABUSE_THRESHOLDS; the app passes thresholds
// read from artifacts/metrics.json m4.thresholds at runtime.
export const DEFAULT_ABUSE_THRESHOLDS = {
  hamming_near_dup_max: 6,
  same_pet_min: 0.60,
  dwell_too_short_bucket: 'lt_1s',
  claim_velocity_review_buckets: ['6_20'],
  claim_velocity_block_bucket: 'gt_20',
  rate_limit_bucket: 'high',
};

export function evaluateAbuseRules(signals, thresholds) {
  const th = { ...DEFAULT_ABUSE_THRESHOLDS, ...(thresholds || {}) };
  const hits = new Set();
  if (signals.nonce_reused) hits.add('nonce_reused');
  if (Math.trunc(signals.dhash_hamming_to_ref) <= Math.trunc(th.hamming_near_dup_max)) {
    hits.add('dhash_near_duplicate');
  }
  if (Number(signals.same_pet_score) < Number(th.same_pet_min)) {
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
  if ([...hits].some(h => blockHits.has(h))) verdict = 'BLOCK';
  else if (hits.size > 0) verdict = 'REVIEW';
  const ordered = RULE_HIT_ORDER.filter(h => hits.has(h));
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

function uuidFromSeed(seed) {
  // Deterministic UUID-shaped id (version 4 variant 8) from hex chars of seed.
  const h = (seed + '').replace(/[^0-9a-fA-F]/g, '').toLowerCase().padEnd(32, '0').slice(0, 32);
  const v = h.slice(0, 12) + '4' + h.slice(13, 16) + '8' + h.slice(17, 20) + h.slice(20, 32);
  return `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20, 32)}`;
}

export function buildTelemetry(signals, index = 0, surface = 'checkin_verify', thresholds) {
  const { verdict, rule_hits } = evaluateAbuseRules(signals, thresholds);
  const seed = `${index}:${surface}:${verdict}:${signals.photo_dhash || ''}`;
  return {
    schema_version: '1.0.0',
    telemetry_id: uuidFromSeed(seed),
    collected_at: '2026-12-23T22:40:00Z',
    surface,
    signals: { ...signals },
    verdict,
    rule_hits,
    privacy: { pii_included: false, ip_retained: false, raw_photo_retained: false, free_text_included: false },
    units: { time: 'bucket', score: '0-1', hash: '64-bit dhash' },
  };
}

export function mulberry32(seed) {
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
  const rng = mulberry32(seed + PROFILE_NAMES.indexOf(profile) * 7919);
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
