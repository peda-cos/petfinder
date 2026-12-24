// Client-side demo state. LocalStorage is guarded (sandboxed iframe has no storage).

const STORAGE_KEY = 'pawpilot.demo.v1';

function safeGet() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); }
  catch { return null; }
}

function safeSet(value) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(value)); }
  catch { /* sandboxed/opaque origin or storage disabled — in-memory only */ }
}

export function createStore() {
  const saved = safeGet();
  const store = {
    ledger: Array.isArray(saved?.ledger) ? saved.ledger : [],
    usedNonces: new Set(Array.isArray(saved?.usedNonces) ? saved.usedNonces : []),
    passport: null,
    persist() {
      safeSet({ ledger: store.ledger, usedNonces: [...store.usedNonces] });
    },
    entitlement() {
      const paid = store.ledger.find(e => e.event_type === 'PASSPORT_PAID');
      return paid ? { receipt_id: paid.receipt_id, event_id: paid.event_id, created_at: paid.created_at } : null;
    },
  };
  return store;
}
