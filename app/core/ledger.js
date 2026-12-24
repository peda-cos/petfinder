// Idempotent, hash-chained simulated donation ledger event generator.
// Pure ES module; event shape matches schemas/donation_ledger_event.json.
// Every event is SIMULATED (simulation=true, payment.live=false).

import { sha256Hex, canonicalJson } from './sha256.js';

export const GENESIS = 'GENESIS';
export const LEDGER_LABEL = 'SIMULATED - no real money moves';
export const NONCE_TTL_HOURS = 72;

export function uuidFromSeed(seed) {
  const h = sha256Hex(String(seed));
  const v = h.slice(0, 12) + '4' + h.slice(13, 16) + '8' + h.slice(17, 20) + h.slice(20, 32);
  return `${v.slice(0, 8)}-${v.slice(8, 12)}-${v.slice(12, 16)}-${v.slice(16, 20)}-${v.slice(20, 32)}`;
}

export function hexFromSeed(seed, len) {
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

export function createLedgerEvent(spec, prevEventHash = GENESIS) {
  const key = String(spec.idempotency_key || '');
  const base = {
    schema_version: '1.0.0',
    event_id: spec.event_id || uuidFromSeed(key + '|' + spec.event_type),
    idempotency_key: key,
    event_type: spec.event_type,
    created_at: spec.created_at || '2026-12-23T22:40:00Z',
    simulation: true,
    currency: 'MYR',
    amount_rm: Number(spec.amount_rm),
    split: {
      platform_rm: Number(spec.split?.platform_rm ?? 0),
      care_day_rm: Number(spec.split?.care_day_rm ?? 0),
      care_days: Number(spec.split?.care_days ?? 0),
    },
    payment: {
      provider: spec.payment?.provider || 'mock-simulated',
      payment_ref: spec.payment?.payment_ref || ('sim_' + hexFromSeed(key, 12)),
      fee_rm: Number(spec.payment?.fee_rm ?? 0),
      live: false,
    },
    pet_ref: spec.pet_ref || makePetRef(key),
    rescuer_ref: spec.rescuer_ref || makeRescuerRef(key),
    receipt_id: spec.receipt_id || makeReceiptId(key),
    prev_event_hash: prevEventHash,
    label: LEDGER_LABEL,
    units: { currency: 'MYR', amount: 'MYR', care_days: 'count' },
  };
  if (spec.nonce) base.nonce = { ...spec.nonce, single_use: true };
  if (spec.release_verification) base.release_verification = { ...spec.release_verification };
  if (spec.sponsor) base.sponsor = { ...spec.sponsor, mock: true };
  base.event_hash = eventHash(base);
  return base;
}

function findByIdempotency(events, key) {
  return events.find(e => e.idempotency_key === key) || null;
}

export function appendEvent(events, spec) {
  const existing = findByIdempotency(events, String(spec.idempotency_key));
  if (existing) return { events, event: existing, duplicate: true };
  const prev = events.length ? events[events.length - 1].event_hash : GENESIS;
  const event = createLedgerEvent(spec, prev);
  return { events: [...events, event], event, duplicate: false };
}

/** One CARE_DAY_RELEASED event per nonce, enforced by nonce-derived idempotency key. */
export function appendRelease(events, spec) {
  const nonceId = spec.nonce?.nonce_id;
  if (!nonceId) throw new Error('release requires nonce.nonce_id');
  const existingRelease = events.find(e =>
    e.event_type === 'CARE_DAY_RELEASED' && e.nonce?.nonce_id === nonceId);
  if (existingRelease) return { events, event: existingRelease, duplicate: true };
  const withKey = { ...spec, idempotency_key: spec.idempotency_key || ('release:' + nonceId) };
  return appendEvent(events, withKey);
}
