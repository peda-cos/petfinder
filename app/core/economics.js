// Unit-economics formulas ported from src/economics_sim.py.
// Every assumption is read from artifacts/unit_economics.json at runtime;
// no economic number is duplicated in UI code.

function roundHalfEven(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

// Decimal round-half-even matching Python round(float, nd) closely enough for cents.
export function roundTo(x, nd) {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0;
  const abs = Math.abs(x);
  const s = abs.toFixed(15);
  const [ip, fp = ''] = s.split('.');
  const frac = (fp + '0'.repeat(nd + 1)).slice(0, nd + 1);
  const kept = frac.slice(0, nd);
  const next = Number(frac[nd]);
  let keptNum = Number(ip + kept);
  let roundUp = false;
  if (next > 5) roundUp = true;
  else if (next === 5) {
    const restIsZero = /^0*$/.test(fp.slice(nd + 1));
    roundUp = restIsZero ? (keptNum % 2 === 1) : true;
  }
  if (roundUp) keptNum += 1;
  const val = keptNum / (10 ** nd);
  return neg ? -val : val;
}

export function round2(x) {
  return roundTo(x, 2);
}

function round6(x) {
  return roundTo(x, 6);
}

function closePercentages(lines, total) {
  const pct = {};
  for (const k of Object.keys(lines)) pct[k] = round6(100.0 * lines[k] / total);
  const residual = round6(100.0 - Object.values(pct).reduce((a, b) => a + b, 0));
  if (residual) {
    let biggest = Object.keys(pct)[0];
    for (const k of Object.keys(pct)) {
      if (Math.abs(lines[k]) > Math.abs(lines[biggest])) biggest = k;
    }
    pct[biggest] = round6(pct[biggest] + residual);
  }
  return pct;
}

export function baseMau(unit) {
  const keys = Object.keys(unit.tiers || {}).map(Number).sort((a, b) => a - b);
  if (keys.length) return keys[0];
  return Number(unit.inputs.funnel.kill_case_verified_visitors);
}

export function defaultAssumptions(unit) {
  const i = unit.inputs;
  const lb = unit.source_bindings.ledger_bindings;
  return {
    conversion: Number(lb.conversion_planning),
    ticket: Number(i.ticket_rm),
    fpr: 0.5 * (Number(i.review.fpr_not_allow.low) + Number(i.review.fpr_not_allow.high)),
    matchRatio: Number(i.sponsor.match_ratio.p50),
    sponsorCap: Number(i.sponsor.cap_rm_per_1000_mau.p50),
    maliciousShare: Number(i.baseline_malicious_share),
    careDayCost: Number(i.care_day_cost_rm),
    careSplit: Number(lb.care_split),
    reserveRate: Number(i.reserve_rate),
    shelterShare: Number(i.shelter_share_of_care_pool),
    reviewMinutes: Number(i.review.minutes_per_flag),
    reviewHourly: Number(i.review.hourly_cost_rm),
    reviewAttackShare: Number(i.review.review_flag_share_of_attacks),
    pspPct: Number(i.stripe_live.pct),
    pspFixed: Number(i.stripe_live.fixed_rm),
    v1PspFee: Number(i.stripe_live.v1_simulated_psp_fee_rm),
    verifiedVisitorsPerMau: Number(i.verified_visitors_per_mau),
  };
}

export function rawMoneyFlow(unit, assumptions, live = false) {
  const a = { ...defaultAssumptions(unit), ...(assumptions || {}) };
  const visitors = baseMau(unit) * a.verifiedVisitorsPerMau;
  const purchases = visitors * a.conversion;
  const gross = purchases * a.ticket;
  const perTx = a.ticket * a.pspPct + a.pspFixed;
  const pspFee = live ? purchases * perTx : a.v1PspFee * purchases;
  const reserve = gross * a.reserveRate;
  const carePotPre = Math.max(gross - pspFee - reserve, 0.0) * a.careSplit;
  const legitDays = carePotPre / a.careDayCost;
  const attacks = a.maliciousShare < 1 ? legitDays * a.maliciousShare / (1.0 - a.maliciousShare) : 0.0;
  const reviewFlags = a.fpr * legitDays + a.reviewAttackShare * attacks;
  const reviewCost = reviewFlags * (a.reviewMinutes / 60.0) * a.reviewHourly;
  const netDistributable = Math.max(gross - pspFee - reserve - reviewCost, 0.0);
  const carePool = a.careSplit * netDistributable;
  const platform = (1.0 - a.careSplit) * netDistributable;
  const shelter = carePool * a.shelterShare;
  const rescuer = carePool * (1.0 - a.shelterShare);
  const sponsorMatch = Math.min(carePool * a.matchRatio, a.sponsorCap);
  const operatingCost = pspFee + reserve + reviewCost;
  return {
    assumptions: a,
    visitors,
    purchases,
    gross_rm: gross,
    psp_fee_rm: pspFee,
    reserve_rm: reserve,
    review_rm: reviewCost,
    review_flags: reviewFlags,
    care_pool_rm: carePool,
    platform_rm: platform,
    shelter_rm: shelter,
    individual_rescuer_rm: rescuer,
    sponsor_match_rm: sponsorMatch,
    net_distributable_rm: netDistributable,
    legit_days: legitDays,
    attacks,
    care_days: carePool / a.careDayCost,
    roi_operational: operatingCost > 0 ? carePool / operatingCost : 0.0,
    per_tx_fee_rm: perTx,
    operating_cost_rm: operatingCost,
  };
}

/** Integer-cent closure identical to economics_sim.split_block. */
export function computeSplitScenario(unit, overrides, live = false) {
  const f = rawMoneyFlow(unit, overrides, live);
  const a = f.assumptions;
  const grossC = roundHalfEven(Math.round(f.gross_rm * 1e6) / 1e4);
  const pspC = roundHalfEven(Math.round(f.psp_fee_rm * 1e6) / 1e4);
  const reserveC = roundHalfEven(Math.round(f.reserve_rm * 1e6) / 1e4);
  const reviewC = roundHalfEven(Math.round(f.review_rm * 1e6) / 1e4);
  const netC = grossC - pspC - reserveC - reviewC;
  const careC = roundHalfEven(Math.round(netC * a.careSplit * 1e6) / 1e6);
  const platformC = netC - careC;
  const shelterC = roundHalfEven(Math.round(careC * a.shelterShare * 1e6) / 1e6);
  const rescuerC = careC - shelterC;
  const lines = {
    psp_fee_rm: pspC / 100.0,
    reserve_rm: reserveC / 100.0,
    review_rm: reviewC / 100.0,
    shelter_rm: shelterC / 100.0,
    individual_rescuer_rm: rescuerC / 100.0,
    petfinder_rm: platformC / 100.0,
  };
  const netR = netC / 100.0;
  const pctGross = closePercentages(lines, grossC / 100.0);
  const recipients = {
    shelter_rm: lines.shelter_rm,
    individual_rescuer_rm: lines.individual_rescuer_rm,
    petfinder_rm: lines.petfinder_rm,
  };
  const pctNet = closePercentages(recipients, netR);
  const totalCheck = Object.values(lines).reduce((x, y) => x + y, 0);
  return {
    gross_rm: grossC / 100.0,
    psp_fee_rm: lines.psp_fee_rm,
    reserve_rm: lines.reserve_rm,
    review_rm: lines.review_rm,
    care_pool_rm: careC / 100.0,
    shelter_rm: lines.shelter_rm,
    individual_rescuer_rm: lines.individual_rescuer_rm,
    petfinder_rm: lines.petfinder_rm,
    net_distributable_rm: netR,
    pct_of_gross: pctGross,
    pct_of_net_distributable: pctNet,
    gross_pct_sum: round6(Object.values(pctGross).reduce((x, y) => x + y, 0)),
    recipient_pct_sum: round6(Object.values(pctNet).reduce((x, y) => x + y, 0)),
    gross_line_sum_rm: round6(totalCheck),
    closes_100pct: Math.abs(totalCheck - grossC / 100.0) < 1e-9 &&
      Math.abs(Object.values(pctNet).reduce((x, y) => x + y, 0) - 100.0) < 1e-6,
    care_days: (careC / 100.0) / a.careDayCost,
    purchases: f.purchases,
    sponsor_match_rm: f.sponsor_match_rm,
    care_day_cost_rm: a.careDayCost,
    match_ratio: a.matchRatio,
    sponsor_cap_rm: a.sponsorCap,
    conversion: a.conversion,
    fpr: a.fpr,
    malicious_share: a.maliciousShare,
    per_tx_fee_rm: f.per_tx_fee_rm,
    live,
    scenario: live
      ? 'if_live_stripe: Stripe MY 3% + fixed fee per ticket (hypothetical)'
      : 'v1_simulated: PSP fee RM0 (simulated, no real charges)',
  };
}

/** Port of economics_sim.stress_case. */
export function stressCase(unit, params) {
  const a = { ...defaultAssumptions(unit), ...(params || {}) };
  const legit = Number(params?.legit ?? rawMoneyFlow(unit, a, false).legit_days);
  const maliciousShare = Number(params?.maliciousShare ?? 0.5);
  const blockRate = Number(params?.blockRate ?? 0.0);
  const fpr = Number(params?.fpr ?? a.fpr);
  const matchRatio = Number(params?.matchRatio ?? a.matchRatio);
  const sponsorCap = Number(params?.sponsorCap ?? a.sponsorCap);
  const reviewHourly = Number(params?.reviewHourly ?? a.reviewHourly);
  const reviewMinutes = Number(params?.reviewMinutes ?? a.reviewMinutes);
  const reviewAttackShare = Number(params?.reviewAttackShare ?? a.reviewAttackShare);
  const careDay = Number(params?.careDay ?? a.careDayCost);
  const malicious = maliciousShare < 1 ? legit * maliciousShare / (1.0 - maliciousShare) : 0.0;
  const approved = malicious * (1.0 - blockRate);
  const reviewAttacks = malicious * blockRate * reviewAttackShare;
  const legitFlags = fpr * legit;
  const flags = legitFlags + reviewAttacks;
  const reviewCost = flags * (reviewMinutes / 60.0) * reviewHourly;
  const careDayDrained = approved * careDay;
  const legitMatch = Math.min(legit * careDay * matchRatio, sponsorCap);
  const remainingCap = Math.max(sponsorCap - legitMatch, 0.0);
  const matchDrained = Math.min(approved * careDay * matchRatio, remainingCap);
  const delayedLegit = legitFlags * careDay;
  const total = careDayDrained + matchDrained + delayedLegit + reviewCost;
  return {
    malicious_claims: round2(malicious),
    approved_attacks: round2(approved),
    flags_for_review: round2(flags),
    care_days_drained_rm: round2(careDayDrained),
    match_drained_rm: round2(matchDrained),
    delayed_legit_rm: round2(delayedLegit),
    review_hours_rm: round2(reviewCost),
    total_loss_rm: round2(total),
    sponsor_cap_rm: round2(sponsorCap),
    remaining_sponsor_cap_rm: round2(Math.max(remainingCap - matchDrained, 0.0)),
  };
}

export function stressDefaults(unit) {
  const sb = unit.source_bindings;
  const a = defaultAssumptions(unit);
  return {
    legit: rawMoneyFlow(unit, a, false).legit_days,
    maliciousShare: 0.5,
    careDay: a.careDayCost,
    matchRatio: a.matchRatio,
    sponsorCap: a.sponsorCap,
    reviewHourly: a.reviewHourly,
    reviewMinutes: a.reviewMinutes,
    reviewAttackShare: a.reviewAttackShare,
    fprSynthetic: Number(sb.m4_synthetic_suite?.fpr_not_ALLOW ?? unit.stress_test.synthetic_point.fpr),
    fprTarget: Number(unit.inputs.review.fpr_target),
  };
}

export function curveAt(unit, blockRate) {
  const curve = unit.stress_test.block_rate_curve || [];
  if (!curve.length) return null;
  let best = curve[0];
  for (const p of curve) {
    if (Math.abs(p.block_rate - blockRate) < Math.abs(best.block_rate - blockRate)) best = p;
  }
  return best;
}

/** Recompute the full split/flow view for the transparency panel. */
export function transparencyScenario(unit, overrides = {}) {
  const base = defaultAssumptions(unit);
  const assumptions = { ...base, ...overrides };
  const v1 = computeSplitScenario(unit, assumptions, false);
  const live = computeSplitScenario(unit, assumptions, true);
  const flow = rawMoneyFlow(unit, assumptions, false);
  return { assumptions, v1, live, flow };
}

export function baselineMatches(unit) {
  const base = defaultAssumptions(unit);
  const v1 = computeSplitScenario(unit, base, false);
  const live = computeSplitScenario(unit, base, true);
  const artifactV1 = unit.split_gross.v1_simulated;
  const artifactLive = unit.split_gross.if_live_stripe;
  const keys = ['gross_rm', 'psp_fee_rm', 'reserve_rm', 'review_rm', 'care_pool_rm',
    'shelter_rm', 'individual_rescuer_rm', 'petfinder_rm', 'net_distributable_rm'];
  const diffs = [];
  for (const k of keys) {
    if (Math.abs(v1[k] - artifactV1[k]) > 1e-9) diffs.push({ scenario: 'v1_simulated', key: k, computed: v1[k], artifact: artifactV1[k] });
    if (Math.abs(live[k] - artifactLive[k]) > 1e-9) diffs.push({ scenario: 'if_live_stripe', key: k, computed: live[k], artifact: artifactLive[k] });
    if (Math.abs(v1.pct_of_gross[k] - artifactV1.pct_of_gross[k]) > 1e-6) diffs.push({ scenario: 'v1_simulated', key: 'pct_of_gross.' + k });
  }
  return { ok: diffs.length === 0, diffs, v1, live };
}
