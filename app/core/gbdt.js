// JSON-GBDT evaluator (M1 care-cost model). Pure ES module, float64 arithmetic.
// Mirrors src/pawpilot_eval.js and src/contract_eval.py predict_m1.

export function evalTree(tree, x) {
  const f = tree[0], t = tree[1], l = tree[2], r = tree[3], v = tree[4];
  let i = 0;
  while (l[i] >= 0) i = x[f[i]] <= t[i] ? l[i] : r[i];
  return v[i];
}

export function predict(model, x) {
  const temp = Number(model.ordinal.temperature) || 1.0;
  const raw = model.ordinal.trees.map(trees =>
    trees.reduce((s, tr) => s + evalTree(tr, x), 0.0) / temp);
  const m = Math.max(...raw);
  const exps = raw.map(v => Math.exp(v - m));
  const z = exps.reduce((a, b) => a + b, 0.0);
  const probs = exps.map(v => v / z);
  const rawLs = model.long_stay.trees.reduce((s, tr) => s + evalTree(tr, x), 0.0);
  const zls = Number(model.long_stay.platt_a) * rawLs + Number(model.long_stay.platt_b);
  const pLong = zls >= 0 ? 1.0 / (1.0 + Math.exp(-zls)) : Math.exp(zls) / (1.0 + Math.exp(zls));
  const days = model.days;
  const daily = Number(model.daily_cost_rm);
  let qty = x[model.quantity_feature_index];
  if (!Number.isFinite(qty) || qty <= 0) qty = 1.0;
  const expectedDays = probs.reduce((s, p, k) => s + p * days[k], 0.0);
  let cum = 0.0, p10 = days[days.length - 1], p90 = days[days.length - 1];
  let got10 = false, got90 = false;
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

/**
 * Deterministic local explanation: replace one feature at a time with its
 * contract missing_fill and measure the change in expected care cost.
 * No fitted SHAP values are claimed.
 */
export function predictWithDrivers(model, x, contract) {
  const prediction = predict(model, x);
  const base = prediction.expected_care_cost_rm;
  const candidates = [];
  contract.features.forEach((f, idx) => {
    const probe = x.slice();
    probe[idx] = Number(f.missing_fill);
    let cf;
    try { cf = predict(model, probe).expected_care_cost_rm; } catch { return; }
    if (!Number.isFinite(cf)) return;
    const contribution = base - cf;
    if (Math.abs(contribution) > 1e-9) {
      candidates.push({
        feature: f.name,
        direction: contribution > 0 ? 'increases' : 'decreases',
        contribution_rm: contribution,
      });
    }
  });
  candidates.sort((a, b) => Math.abs(b.contribution_rm) - Math.abs(a.contribution_rm));
  const drivers = candidates.slice(0, 4);
  if (drivers.length === 0) {
    drivers.push({ feature: contract.features[0].name, direction: 'decreases', contribution_rm: 0.0 });
  }
  return { prediction, drivers };
}
