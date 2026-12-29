// Client-side demo state. LocalStorage is guarded (sandboxed iframe has no storage).
import { validLedgerPrefix } from '../core/ledger.js';

const STORAGE_KEY = 'pawpilot.demo.v1';

function safeGet() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
  } catch (err) {
    console.warn('demo state load skipped:', err?.name || 'error');
    return null;
  }
}

function safeSet(value) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    return true;
  } catch (err) {
    console.warn('demo persistence unavailable:', err?.name || 'error');
    return false;
  }
}

/**
 * @returns {{ ledger: object[], usedNonces: Set<string>, passport: object|null, persistOk: boolean, persist: () => boolean, entitlement: () => object|null }}
 */
export function createStore() {
  const saved = safeGet();
  const ledger = validLedgerPrefix(Array.isArray(saved?.ledger) ? saved.ledger : []);
  const usedNonces = new Set(
    ledger.filter(e => e.event_type === 'CARE_DAY_RELEASED' && e.nonce?.nonce_id)
      .map(e => e.nonce.nonce_id),
  );
  const store = {
    ledger,
    usedNonces,
    passport: null,
    persistOk: true,
    persist() {
      store.persistOk = safeSet({ ledger: store.ledger, usedNonces: [...store.usedNonces] });
      return store.persistOk;
    },
    entitlement() {
      const paid = store.ledger.find(e => e.event_type === 'PASSPORT_PAID');
      return paid ? { receipt_id: paid.receipt_id, event_id: paid.event_id, created_at: paid.created_at } : null;
    },
  };
  return store;
}
