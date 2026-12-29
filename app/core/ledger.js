// Idempotent, hash-chained simulated donation ledger event generator.
// Pure ES module; event shape matches schemas/donation_ledger_event.json.
// Every event is SIMULATED (simulation=true, payment.live=false).

import { sha256Hex, canonicalJson } from './sha256.js';

export const GENESIS = 'GENESIS';
export const LEDGER_LABEL = 'SIMULATED - no real money moves';
const NONCE_TTL_HOURS = 72;

const IDEMPOTENCY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const EVENT_TYPES = new Set(['PASSPORT_PAID', 'CARE_DAY_FUNDED', 'CARE_DAY_RELEASED', 'REFUND', 'SPONSOR_MATCH']);
const PAY_PROVIDERS = new Set(['stripe-test', 'mock-simulated']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const PREV_HASH_RE = /^(?:sha256:[0-9a-f]{64}|GENESIS)$/;
const NONCE_ID_RE = /^nonce_[0-9a-f]{16}$/;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * @typedef {Object} LedgerEvent
 * @property {string} event_id
 * @property {string} idempotency_key
 * @property {string} event_type
 * @property {number} amount_rm
 * @property {boolean} simulation
 * @property {string} prev_event_hash
 * @property {string} event_hash
 */

/**
 * @typedef {Object} LedgerSpec
 * @property {string} idempotency_key
 * @property {string} event_type
 * @property {number} amount_rm
 * @property {string} [created_at]
 * @property {{ platform_rm?: number, care_day_rm?: number, care_days?: number }} [split]
 * @property {{ provider?: string, payment_ref?: string, fee_rm?: number }} [payment]
 * @property {string} [pet_ref]
 * @property {string} [rescuer_ref]
 * @property {string} [receipt_id]
 * @property {string} [event_id]
 * @property {object} [nonce]
 * @property {object} [release_verification]
 * @property {object} [sponsor]
 */

/**
 * @typedef {Object} LedgerAppendResult
 * @property {LedgerEvent[]} events
 * @property {LedgerEvent} event
 * @property {boolean} duplicate
 */

/** @param {string} seed @returns {string} */
export function uuidFromSeed(seed) {
  const h = sha256Hex(String(seed));
  const v = h.slice(0, 12) + '4' + h.slice(13, 16) + '8' + h.slice(17, 20) + h.slice(20, 32);
  return `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20, 32)}`;
}

function hexFromSeed(seed, len) {
  return sha256Hex(String(seed)).slice(0, len);
}

export function makeNonce(seed, nowMs = Date.now()) {
  const issued = new Date(nowMs).toISOString();
  const expires = new Date(nowMs + NONCE_TTL_HOURS * 3600 * 1000).toISOString();
  return {
    nonce_id: 'nonce_' + hexFromSeed('nonce:' + seed, 16),
    issued_at: issued,
    expires_at: expires,
    single_use: true,
  };
}

export function makeReceiptId(seed) {
  return 'RCPT-' + hexFromSeed('receipt:' + seed, 8).toUpperCase();
}

export function makePetRef(seed) {
  return 'synthetic_' + hexFromSeed('pet:' + seed, 8);
}

export function makeRescuerRef(seed) {
  return 'synthetic_' + hexFromSeed('rescuer:' + seed, 8);
}

export function eventHash(eventWithoutHash) {
  return 'sha256:' + sha256Hex(canonicalJson(eventWithoutHash));
}

function isRfc3339(s) {
  return typeof s === 'string' && RFC3339_RE.test(s) && !Number.isNaN(Date.parse(s));
}

function reqMoney(v, label) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') throw new Error('invalid ' + label);
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error('invalid ' + label);
  return n;
}

function validNonce(n) {
  if (!n || !NONCE_ID_RE.test(n.nonce_id || '') || !isRfc3339(n.issued_at) || !isRfc3339(n.expires_at)) {
    throw new Error('invalid nonce');
  }
  return { nonce_id: n.nonce_id, issued_at: n.issued_at, expires_at: n.expires_at, single_use: true };
}

function validVerification(v) {
  if (!v || !['photo_checkin', 'clinic_invoice'].includes(v.method)
      || v.verdict !== 'ALLOW'
      || !Number.isInteger(v.dhash_hamming) || v.dhash_hamming < 0 || v.dhash_hamming > 64
      || !Number.isFinite(Number(v.same_pet_score)) || Number(v.same_pet_score) < 0 || Number(v.same_pet_score) > 1
      || !['simulated_nonce', 'server_nonce_registry'].includes(v.verification_mode)) {
    throw new Error('invalid release_verification');
  }
  return {
    method: v.method, verdict: 'ALLOW', dhash_hamming: v.dhash_hamming,
    same_pet_score: Number(v.same_pet_score), verification_mode: v.verification_mode,
  };
}

/**
 * @param {LedgerSpec} spec
 * @param {string} [prevEventHash]
 * @returns {LedgerEvent}
 */
function createLedgerEvent(spec, prevEventHash = GENESIS) {
  if (!spec || typeof spec !== 'object') throw new Error('invalid ledger spec');
  if (typeof spec.idempotency_key !== 'string' || !IDEMPOTENCY_RE.test(spec.idempotency_key)) {
    throw new Error('invalid idempotency_key');
  }
  const key = spec.idempotency_key;
  if (!EVENT_TYPES.has(spec.event_type)) throw new Error('invalid event_type');
  const eventId = spec.event_id || uuidFromSeed(key + '|' + spec.event_type);
  if (!UUID_RE.test(eventId)) throw new Error('invalid event_id');
  const createdAt = spec.created_at || '2026-12-23T22:40:00Z';
  if (!isRfc3339(createdAt)) throw new Error('invalid created_at');
  if (!PREV_HASH_RE.test(prevEventHash)) throw new Error('invalid prev_event_hash');
  const payment = {
    provider: spec.payment?.provider || 'mock-simulated',
    payment_ref: spec.payment?.payment_ref || ('sim_' + hexFromSeed(key, 12)),
    fee_rm: reqMoney(spec.payment?.fee_rm ?? 0, 'payment.fee_rm'),
    live: false,
  };
  if (!PAY_PROVIDERS.has(payment.provider) || typeof payment.payment_ref !== 'string'
      || payment.payment_ref.length < 3 || payment.payment_ref.length > 64) {
    throw new Error('invalid payment');
  }
  const petRef = spec.pet_ref || makePetRef(key);
  const rescuerRef = spec.rescuer_ref || makeRescuerRef(key);
  const receiptId = spec.receipt_id || makeReceiptId(key);
  if (!/^(pet|synthetic)_[0-9a-f]{8}$/.test(petRef)) throw new Error('invalid pet_ref');
  if (!/^(rescuer|synthetic)_[0-9a-f]{8}$/.test(rescuerRef)) throw new Error('invalid rescuer_ref');
  if (!/^RCPT-[0-9A-F]{8}$/.test(receiptId)) throw new Error('invalid receipt_id');
  const base = {
    schema_version: '1.0.0',
    event_id: eventId,
    idempotency_key: key,
    event_type: spec.event_type,
    created_at: createdAt,
    simulation: true,
    currency: 'MYR',
    amount_rm: reqMoney(spec.amount_rm, 'amount_rm'),
    split: {
      platform_rm: reqMoney(spec.split?.platform_rm ?? 0, 'split.platform_rm'),
      care_day_rm: reqMoney(spec.split?.care_day_rm ?? 0, 'split.care_day_rm'),
      care_days: reqMoney(spec.split?.care_days ?? 0, 'split.care_days'),
    },
    payment,
    pet_ref: petRef,
    rescuer_ref: rescuerRef,
    receipt_id: receiptId,
    prev_event_hash: prevEventHash,
    label: LEDGER_LABEL,
    units: { currency: 'MYR', amount: 'MYR', care_days: 'count' },
  };
  const nonce = spec.nonce ? validNonce(spec.nonce) : null;
  const verification = spec.release_verification ? validVerification(spec.release_verification) : null;
  const sponsor = spec.sponsor ? {
    sponsor_ref: spec.sponsor.sponsor_ref, mock: true,
    cap_rm: reqMoney(spec.sponsor.cap_rm, 'sponsor.cap_rm'),
  } : null;
  if (sponsor && !/^mock_[a-z0-9-]{3,32}$/.test(sponsor.sponsor_ref || '')) throw new Error('invalid sponsor');
  if (base.event_type === 'CARE_DAY_RELEASED' && (!nonce || !verification)) {
    throw new Error('CARE_DAY_RELEASED requires nonce and release_verification');
  }
  if (base.event_type === 'SPONSOR_MATCH' && !sponsor) throw new Error('SPONSOR_MATCH requires sponsor');
  if (nonce) base.nonce = nonce;
  if (verification) base.release_verification = verification;
  if (sponsor) base.sponsor = sponsor;
  base.event_hash = eventHash(base);
  return base;
}

function findByIdempotency(events, key) {
  return events.find(e => e.idempotency_key === key) || null;
}

/**
 * @param {LedgerEvent[]} events
 * @param {LedgerSpec} spec
 * @returns {LedgerAppendResult}
 */
export function appendEvent(events, spec) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  if (!spec || typeof spec.idempotency_key !== 'string' || !IDEMPOTENCY_RE.test(spec.idempotency_key)) {
    throw new Error('invalid idempotency_key');
  }
  const existing = findByIdempotency(events, spec.idempotency_key);
  if (existing) {
    if (existing.event_type !== spec.event_type || Number(existing.amount_rm) !== Number(spec.amount_rm)) {
      throw new Error('idempotency_key conflict with different event payload');
    }
    return { events, event: existing, duplicate: true };
  }
  const prev = events.length ? events[events.length - 1].event_hash : GENESIS;
  const event = createLedgerEvent(spec, prev);
  return { events: [...events, event], event, duplicate: false };
}

/**
 * One CARE_DAY_RELEASED event per nonce, enforced by nonce-derived idempotency key.
 * @param {LedgerEvent[]} events
 * @param {LedgerSpec} spec
 * @returns {LedgerAppendResult}
 */
export function appendRelease(events, spec) {
  const nonceId = spec?.nonce?.nonce_id;
  if (!nonceId || !NONCE_ID_RE.test(nonceId)) throw new Error('release requires nonce.nonce_id');
  const existingRelease = events.find(e =>
    e.event_type === 'CARE_DAY_RELEASED' && e.nonce?.nonce_id === nonceId);
  if (existingRelease) return { events, event: existingRelease, duplicate: true };
  const withKey = { ...spec, event_type: 'CARE_DAY_RELEASED', idempotency_key: spec.idempotency_key || ('release:' + nonceId) };
  return appendEvent(events, withKey);
}

/**
 * Return the longest prefix of persisted events whose chain hashes and keys are valid.
 * @param {Array<object>} rawEvents
 * @returns {LedgerEvent[]}
 */
export function validLedgerPrefix(rawEvents) {
  if (!Array.isArray(rawEvents)) return [];
  const out = [];
  const seenKeys = new Set();
  let prevHash = GENESIS;
  for (const e of rawEvents) {
    if (!e || typeof e !== 'object') break;
    if (e.prev_event_hash !== prevHash) break;
    if (typeof e.event_hash !== 'string' || !HASH_RE.test(e.event_hash)) break;
    if (typeof e.idempotency_key !== 'string' || !IDEMPOTENCY_RE.test(e.idempotency_key) || seenKeys.has(e.idempotency_key)) break;
    if (!EVENT_TYPES.has(e.event_type) || typeof e.amount_rm !== 'number' || !Number.isFinite(e.amount_rm) || e.amount_rm < 0) break;
    try {
      const rest = { ...e };
      delete rest.event_hash;
      if (eventHash(rest) !== e.event_hash) break;
    } catch {
      break;
    }
    out.push(e);
    seenKeys.add(e.idempotency_key);
    prevHash = e.event_hash;
  }
  return out;
}
