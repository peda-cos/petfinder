#!/usr/bin/env node
// PawPilot JSON-GBDT evaluator (no ML runtime, float64, mirrors src/features.py).
const fs = require('fs');

function clean(v, def) {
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

function extractFeatures(raw, contract) {
  const defs = {};
  for (const d of contract.input_fields) defs[d.name] = d;
  const cleaned = {};
  for (const d of contract.input_fields) cleaned[d.name] = clean(raw?.[d.name], d);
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

function evalTree(tr, x) {
  const [f, t, l, r, v] = tr;
  let i = 0;
  while (l[i] >= 0) i = x[f[i]] <= t[i] ? l[i] : r[i];
  return v[i];
}

function predict(model, x) {
  const temp = Number(model.ordinal.temperature) || 1.0;
  const raw = model.ordinal.trees.map(trees => trees.reduce((s, tr) => s + evalTree(tr, x), 0.0) / temp);
  const m = Math.max(...raw);
  const exps = raw.map(v => Math.exp(v - m));
  const z = exps.reduce((a, b) => a + b, 0.0);
  const probs = exps.map(v => v / z);
  const rawLs = model.long_stay.trees.reduce((s, tr) => s + evalTree(tr, x), 0.0);
  const zls = Number(model.long_stay.platt_a) * rawLs + Number(model.long_stay.platt_b);
  const pLong = zls >= 0 ? 1.0 / (1.0 + Math.exp(-zls)) : Math.exp(zls) / (1.0 + Math.exp(zls));
  const [days, daily] = [model.days, Number(model.daily_cost_rm)];
  let qty = x[model.quantity_feature_index];
  if (!Number.isFinite(qty) || qty <= 0) qty = 1.0;
  const expectedDays = probs.reduce((s, p, k) => s + p * days[k], 0.0);
  let cum = 0.0, p10 = days[days.length - 1], p90 = days[days.length - 1], got10 = false, got90 = false;
  for (let k = 0; k < probs.length; k++) {
    cum += probs[k];
    if (!got10 && cum >= 0.10) { p10 = days[k]; got10 = true; }
    if (!got90 && cum >= 0.90) { p90 = days[k]; got90 = true; }
  }
  return {
    expected_care_cost_rm: expectedDays * daily * qty,
    band_p10_rm: Number(p10) * daily * qty,
    band_p90_rm: Number(p90) * daily * qty,
    long_stay_probability: pLong,
    ordinal_probs: probs,
  };
}

function main() {
  const args = process.argv.slice(2);
  const get = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const modelPath = get('--model');
  const inputsPath = get('--inputs');
  if (!modelPath || !inputsPath) {
    process.stderr.write('usage: node src/pawpilot_eval.js --model <path> --inputs <path> [--contract <path>] [--iters N]\n');
    process.exit(2);
  }
  const model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
  const contract = JSON.parse(fs.readFileSync(get('--contract') || 'schemas/examples/feature_contract.valid.json', 'utf8'));
  const raws = JSON.parse(fs.readFileSync(inputsPath, 'utf8'));
  const iters = Number(get('--iters') || 1);
  const t0 = process.hrtime.bigint();
  let out = [];
  for (let it = 0; it < iters; it++) {
    out = raws.map(raw => {
      const features = extractFeatures(raw, contract);
      return { features, prediction: predict(model, features) };
    });
  }
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6 / iters / Math.max(1, raws.length);
  process.stdout.write(JSON.stringify({ results: out, mean_eval_ms: elapsedMs }));
}

main();
