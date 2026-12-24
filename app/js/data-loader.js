// Fetch runtime artifacts (relative, same-origin only). Cached in memory.
const FILES = {
  contract: 'data/feature_contract.json',
  model: 'data/model_m1.json',
  modelM3: 'data/model_m3.json',
  metadata: 'data/model_metadata.json',
  metadataM3: 'data/model_metadata_m3.json',
  metrics: 'data/metrics.json',
  unitEconomics: 'data/unit_economics.json',
  parity: 'data/parity_vector.json',
};

let cache = null;

export async function loadArtifacts() {
  if (cache) return cache;
  cache = (async () => {
    const entries = await Promise.all(Object.entries(FILES).map(async ([key, rel]) => {
      const url = new URL(rel, document.baseURI);
      const res = await fetch(url, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`Could not load ${rel} (${res.status}).`);
      return [key, await res.json()];
    }));
    return Object.fromEntries(entries);
  })();
  try {
    return await cache;
  } catch (err) {
    cache = null;
    throw err;
  }
}
