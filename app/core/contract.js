// Feature-contract driven cleaning + 24-feature extraction.
// Pure ES module: mirrors src/pawpilot_eval.js / src/features.py, no DOM, no fs.

function cleanValue(v, def) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  if (def.type === 'string-enum') {
    if (typeof v !== 'string') return null;
    const s = v.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(def.enum_map, s) ? s : null;
  }
  const n = typeof v === 'boolean' ? Number(v) : (typeof v === 'string' ? Number(v.trim()) : v);
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (def.type === 'integer' && !Number.isInteger(n)) return null;
  if (def.range && (n < def.range.min || n > def.range.max)) return null;
  return n;
}

/** Clean raw inputs; also returns per-field status for reviewer diagnostics. */
export function cleanInputs(raw, contract) {
  const cleaned = {};
  const status = {};
  const input = raw && typeof raw === 'object' ? raw : {};
  for (const def of contract.input_fields) {
    const v = input[def.name];
    const c = cleanValue(v, def);
    cleaned[def.name] = c;
    if (c !== null) status[def.name] = 'ok';
    else if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) status[def.name] = 'missing';
    else status[def.name] = 'invalid';
  }
  return { cleaned, status };
}

/**
 * @param {object} raw
 * @param {object} contract
 * @returns {number[]}
 */
export function extractFeatures(raw, contract) {
  return extractFeaturesFromCleaned(cleanInputs(raw, contract).cleaned, contract);
}

/**
 * @param {object} cleaned
 * @param {object} contract
 * @returns {number[]}
 */
export function extractFeaturesFromCleaned(cleaned, contract) {
  const defs = {};
  for (const d of contract.input_fields) defs[d.name] = d;
  return contract.features.map(f => {
    const val = cleaned[f.source];
    if (val === null) return Number(f.missing_fill);
    if (f.transform === 'label_map') return Number(defs[f.source].enum_map[val]);
    if (f.transform === 'identity') return Number(val);
    if (f.transform === 'eq_zero') return Number(val) === 0 ? 1.0 : 0.0;
    if (f.transform === 'neq_zero') return Number(val) !== 0 ? 1.0 : 0.0;
    if (f.transform === 'gt_zero') return Number(val) > 0 ? 1.0 : 0.0;
    throw new Error('unknown transform ' + f.transform);
  });
}

export function featureNames(contract) {
  return contract.features.map(f => f.name);
}

export function descriptionLength(text, trim = true) {
  if (text === null || text === undefined) return 0;
  const s = String(text);
  const t = trim ? s.trim() : s;
  return Array.from(t).length; // Unicode code points, not UTF-16 units
}
