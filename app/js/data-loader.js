// Fetch runtime artifacts (relative, same-origin only). Cached in memory per artifact key.
const FILES = {
  contract: 'data/feature_contract.json',
  model: 'data/model_m1.json',
  modelM3: 'data/model_m3.json',
  metadata: 'data/model_metadata.json',
  metrics: 'data/metrics.json',
  unitEconomics: 'data/unit_economics.json',
  parity: 'data/parity_vector.json',
};

/** @typedef {'contract'|'model'|'modelM3'|'metadata'|'metrics'|'unitEconomics'|'parity'} ArtifactKey */
const cache = new Map();

/**
 * @param {ArtifactKey[]} [keys] subset of FILES keys (default: all 7 runtime artifacts)
 * @returns {Promise<Record<string, object>>}
 */
export function loadArtifacts(keys = Object.keys(FILES)) {
  const uniqueKeys = [...new Set(keys)];
  for (const key of uniqueKeys) {
    if (!Object.hasOwn(FILES, key)) throw new Error('Unknown artifact key: ' + key);
    if (!cache.has(key)) {
      const rel = FILES[key];
      const p = (async () => {
        const res = await fetch(new URL(rel, document.baseURI), { cache: 'no-cache' });
        if (!res.ok) throw new Error(`Could not load ${rel} (${res.status}).`);
        return res.json();
      })();
      cache.set(key, p);
      p.catch(() => { if (cache.get(key) === p) cache.delete(key); });
    }
  }
  return Promise.all(uniqueKeys.map(async key => [key, await cache.get(key)]))
    .then(entries => Object.fromEntries(entries));
}
