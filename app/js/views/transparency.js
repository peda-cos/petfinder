import { h, badge, fmtRM, fmtNum, fmtPct, fmtUsdFromRm, table, detailsSummary, publicCopy } from '../dom.js';
import { buildTransparencyViewModel } from '../../core/data.js';
import {
  defaultAssumptions, transparencyScenario, baselineMatches, baseMau,
} from '../../core/economics.js';

function splitBar(block) {
  const segs = [
    ['shelter_rm', 'Shelter', 'seg-shelter'],
    ['individual_rescuer_rm', 'Rescuer', 'seg-rescuer'],
    ['petfinder_rm', 'PetFinder.my', 'seg-platform'],
    ['reserve_rm', 'Reserve', 'seg-reserve'],
    ['review_rm', 'Review', 'seg-review'],
    ['psp_fee_rm', 'PSP fee', 'seg-psp'],
  ];
  const parts = segs.map(([key, label]) => [key, label, block.pct_of_gross[key] || 0]).filter(([, , pct]) => pct > 0);
  const labelText = 'Gross split bar: ' + parts.map(([key, label, pct]) => `${label} ${fmtRM(block[key])} (${pct.toFixed(1)}%)`).join(', ');
  const bar = h('div', { class: 'bar-stack', role: 'img', 'aria-label': labelText });
  for (const [key, label, cls] of segs) {
    const pct = block.pct_of_gross[key] || 0;
    if (pct <= 0) continue;
    const seg = h('div', { class: `seg ${cls}`, style: `width:${pct}%`, title: `${label}: ${fmtRM(block[key])} (${pct.toFixed(1)}%)` });
    bar.appendChild(seg);
  }
  return bar;
}

function lineRows(block) {
  const defs = [
    ['shelter_rm', 'Shelter (share of care pool)'],
    ['individual_rescuer_rm', 'Individual rescuer'],
    ['petfinder_rm', 'PetFinder.my platform'],
    ['reserve_rm', 'Refund reserve'],
    ['review_rm', 'Manual REVIEW hours'],
    ['psp_fee_rm', 'PSP payment fee'],
  ];
  return defs.map(([key, label]) => ({
    key, label, value: block[key], pct: block.pct_of_gross[key],
  }));
}

export function renderTransparency(ctx) {
  const { data, navigate } = ctx;
  const unit = data.unitEconomics;
  const vm = buildTransparencyViewModel(unit);
  const base = defaultAssumptions(unit);
  const fx = unit.inputs.currency.fx_rm_per_usd;
  const p = vm.per1000Mau;
  const mau = baseMau(unit);
  const el = h('div', { class: 'view view-transparency' });
  const controls = { ...base };

  el.appendChild(h('header', { class: 'page-head wrap' },
    h('h1', {}, 'Follow the money, line by line'),
    h('p', { class: 'lede' }, 'Every figure on this page is read from the packaged unit-economics artifact at runtime. Move an assumption and the same formulas recompute the split.'),
    h('div', { class: 'chip-row' },
      badge(vm.provenance, 'neutral', 'info'),
      badge('SIMULATED / SANDBOX — No real charges', 'warn', 'alert'),
      badge(`Hosting + inference ${fmtRM(p.hosting_inference_rm.p50)} in v1 simulated`, 'ok', 'check'))));

  const main = h('div', { class: 'wrap stack' });
  el.appendChild(main);

  // --- Baseline split
  const artV1 = vm.splitGross.v1_simulated;
  const artLive = vm.splitGross.if_live_stripe;
  const gross = artV1.gross_rm;
  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'split-title' },
    h('div', { class: 'section-head' },
      h('h2', { id: 'split-title' }, `Planning case: ${fmtRM(gross, 0)} gross per ${mau.toLocaleString('en-US')} MAU`),
      h('p', { class: 'muted small' }, 'Version 1 simulated: PSP fee RM0, 5% false-positive prior, 0.5× sponsor match, RM50 cap per 1,000 MAU, 5% baseline malicious traffic.')),
    h('div', { class: 'card card-pad' },
      splitBar(artV1),
      h('div', { class: 'grid-2 split-tables' },
        h('div', {},
          h('h3', {}, 'Version 1 simulated split (100% of gross)'),
          table(['Line', 'RM', '% gross'], lineRows(artV1).map(r => [r.label, fmtRM(r.value), r.pct.toFixed(2) + '%']))),
        h('div', {},
          h('h3', {}, 'Hypothetical live Stripe'),
          h('p', { class: 'small muted' }, 'Hypothetical live Stripe pricing: 3% + RM1.00 per ticket, shown for margin sensitivity only.'),
          table(['Line', 'RM', '% gross'], lineRows(artLive).map(r => [r.label, fmtRM(r.value), r.pct.toFixed(2) + '%'])))),
      h('p', { class: 'small muted' },
        `Recipients (shelter + rescuer + PetFinder.my) sum to ${fmtRM(artV1.net_distributable_rm)} = 100% of net distributable. `,
        `The live Stripe line is shown for margin honesty only: ${fmtRM(unit.inputs.stripe_live.per_tx_fee_rm)} per RM${unit.inputs.ticket_rm} ticket = ${fmtRM(artLive.psp_fee_rm)} at planning volume; v1 checkout is simulated.`))));

  // --- Interactive assumptions
  const out = h('div', { class: 'card card-pad', 'aria-live': 'polite' });
  const baselineCheck = baselineMatches(unit);
  const update = () => {
    const scen = transparencyScenario(unit, controls);
    const v1 = scen.v1;
    out.replaceChildren();
    out.appendChild(h('div', { class: 'spread' },
      h('h3', {}, 'Recalculated split'),
      h('span', { class: 'small ' + (baselineCheck.ok && Math.abs(controls.careDayCost - base.careDayCost) < 1e-9 && Math.abs(controls.fpr - base.fpr) < 1e-9 && Math.abs(controls.matchRatio - base.matchRatio) < 1e-9 && Math.abs(controls.sponsorCap - base.sponsorCap) < 1e-9 && Math.abs(controls.conversion - base.conversion) < 1e-9 ? 'ok-text' : 'muted') },
        `Gross ${fmtRM(v1.gross_rm)} · ${v1.purchases.toFixed(1)} simulated purchases`)));
    out.appendChild(splitBar(v1));
    out.appendChild(h('div', { class: 'grid-2 split-tables' },
      h('div', {},
        table(['Line', 'Baseline', 'Your assumptions'], lineRows(artV1).map(r => [
          r.label, fmtRM(r.value), fmtRM(v1[r.key]),
        ]))),
      h('div', { class: 'stat-list' },
        h('div', { class: 'stat-row' }, h('span', {}, 'Care pool'), h('strong', {}, fmtRM(v1.care_pool_rm))),
        h('div', { class: 'stat-row' }, h('span', {}, `Care days @ RM${controls.careDayCost}/day`), h('strong', {}, fmtNum(v1.care_days, 2))),
        h('div', { class: 'stat-row' }, h('span', {}, 'Mock sponsor match (capped)'), h('strong', {}, fmtRM(v1.sponsor_match_rm))),
        h('div', { class: 'stat-row' }, h('span', {}, 'Review flags'), h('strong', {}, fmtNum(transparencyScenario(unit, controls).flow.review_flags, 2))),
        h('div', { class: 'stat-row' }, h('span', {}, 'Closes 100% of gross'), h('strong', {}, v1.closes_100pct ? 'Yes' : 'No')))),
      h('p', { class: 'small muted' }, `Mock sponsor: ${unit.inputs.sponsor.name}. Match ratio ${controls.matchRatio.toFixed(2)}×, cap ${fmtRM(controls.sponsorCap, 0)} per 1,000 MAU.`));
  };

  const careSel = h('select', { class: 'select', id: 'assump-care' },
    unit.inputs.care_daily_sens_rm.map(v => h('option', { value: String(v), selected: Math.abs(v - base.careDayCost) < 1e-9 }, `RM${v} / day`)));
  const matchInput = h('input', { class: 'range', id: 'assump-match', type: 'range', min: '0', max: '1', step: '0.05', value: String(base.matchRatio) });
  const capInput = h('input', { class: 'range', id: 'assump-cap', type: 'range', min: '0', max: String(unit.inputs.sponsor.cap_rm_per_1000_mau.p90), step: '5', value: String(base.sponsorCap) });
  const convInput = h('input', { class: 'range', id: 'assump-conv', type: 'range', min: '0', max: String(unit.source_bindings.ledger_bindings.conversion_cap), step: '0.005', value: String(base.conversion) });
  const fprInput = h('input', { class: 'range', id: 'assump-fpr', type: 'range', min: String(unit.inputs.review.fpr_not_allow.low), max: String(unit.inputs.review.fpr_not_allow.high), step: '0.005', value: String(base.fpr) });
  const matchOut = h('span', { class: 'range-value' }, base.matchRatio.toFixed(2) + '×');
  const capOut = h('span', { class: 'range-value' }, fmtRM(base.sponsorCap, 0));
  const convOut = h('span', { class: 'range-value' }, fmtPct(base.conversion, 1));
  const fprOut = h('span', { class: 'range-value' }, fmtPct(base.fpr, 1));

  careSel.addEventListener('change', () => { controls.careDayCost = Number(careSel.value); update(); });
  matchInput.addEventListener('input', () => { controls.matchRatio = Number(matchInput.value); matchOut.textContent = controls.matchRatio.toFixed(2) + '×'; update(); });
  capInput.addEventListener('input', () => { controls.sponsorCap = Number(capInput.value); capOut.textContent = fmtRM(controls.sponsorCap, 0); update(); });
  convInput.addEventListener('input', () => { controls.conversion = Number(convInput.value); convOut.textContent = fmtPct(controls.conversion, 1); update(); });
  fprInput.addEventListener('input', () => { controls.fpr = Number(fprInput.value); fprOut.textContent = fmtPct(controls.fpr, 1); update(); });

  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'assump-title' },
    h('div', { class: 'section-head' },
      h('h2', { id: 'assump-title' }, 'Adjust the declared assumptions'),
      h('p', { class: 'muted small' }, 'These are editable assumptions, not field measurements. Formulas are the same as src/economics_sim.py.')),
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad' },
        h('div', { class: 'field' },
          h('label', { for: 'assump-care' }, 'Care day cost'),
          careSel,
          h('p', { class: 'hint' }, `Cost sensitivity options: ${unit.inputs.care_daily_sens_rm.map(v => 'RM' + v + '/day').join(' / ')}`)),
        h('div', { class: 'field' },
          h('label', { for: 'assump-match' }, 'Sponsor match ratio ', matchOut),
          matchInput,
          h('p', { class: 'hint' }, `Baseline ${unit.inputs.sponsor.match_ratio.p50}× (P10 ${unit.inputs.sponsor.match_ratio.p10}×, P90 ${unit.inputs.sponsor.match_ratio.p90}×)`)),
        h('div', { class: 'field' },
          h('label', { for: 'assump-cap' }, `Sponsor cap per ${mau.toLocaleString('en-US')} MAU `, capOut),
          capInput),
        h('div', { class: 'field' },
          h('label', { for: 'assump-conv' }, 'Paid conversion ', convOut),
          convInput,
          h('p', { class: 'hint' }, `Planning ${fmtPct(unit.source_bindings.ledger_bindings.conversion_planning, 1)}; cap ${fmtPct(unit.source_bindings.ledger_bindings.conversion_cap, 1)}`)),
        h('div', { class: 'field' },
          h('label', { for: 'assump-fpr' }, 'False-positive rate (REVIEW/BLOCK) ', fprOut),
          fprInput,
          h('p', { class: 'hint' }, `Prior range ${fmtPct(unit.inputs.review.fpr_not_allow.low, 0)}–${fmtPct(unit.inputs.review.fpr_not_allow.high, 0)}; the ${fmtPct(unit.inputs.review.fpr_target, 0)} planning target is a reference, not measured field FPR.`)),
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => {
          Object.assign(controls, base);
          careSel.value = String(base.careDayCost); matchInput.value = String(base.matchRatio);
          capInput.value = String(base.sponsorCap); convInput.value = String(base.conversion); fprInput.value = String(base.fpr);
          matchOut.textContent = base.matchRatio.toFixed(2) + '×'; capOut.textContent = fmtRM(base.sponsorCap, 0);
          convOut.textContent = fmtPct(base.conversion, 1); fprOut.textContent = fmtPct(base.fpr, 1);
          update();
        } }, 'Reset to baseline assumptions')),
      out)));
  update();

  // --- Per 1,000 MAU + kill case
  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'mau-title' },
    h('div', { class: 'section-head' },
      h('h2', { id: 'mau-title' }, `Monthly range per ${mau.toLocaleString('en-US')} MAU`),
      h('p', { class: 'muted small' }, `P10 / P50 / P90 from the Monte Carlo artifact (${unit.inputs.mc.n} draws, seed ${unit.inputs.mc.seed}). FX ${fx} RM/USD.`)),
    h('div', { class: 'card card-pad' },
      table(['Metric', 'P10', 'P50', 'P90'], [
        ['Gross donations', `${fmtRM(p.gross_rm.p10)} (${fmtUsdFromRm(p.gross_rm.p10, fx)})`, `${fmtRM(p.gross_rm.p50)} (${fmtUsdFromRm(p.gross_rm.p50, fx)})`, `${fmtRM(p.gross_rm.p90)} (${fmtUsdFromRm(p.gross_rm.p90, fx)})`],
        ['Net delivered care pool', `${fmtRM(p.net_delivered_rm.p10)} (${fmtUsdFromRm(p.net_delivered_rm.p10, fx)})`, `${fmtRM(p.net_delivered_rm.p50)} (${fmtUsdFromRm(p.net_delivered_rm.p50, fx)})`, `${fmtRM(p.net_delivered_rm.p90)} (${fmtUsdFromRm(p.net_delivered_rm.p90, fx)})`],
        ['Incl. mock sponsor match', `${fmtRM(p.net_delivered_incl_sponsor_rm.p10)}`, `${fmtRM(p.net_delivered_incl_sponsor_rm.p50)}`, `${fmtRM(p.net_delivered_incl_sponsor_rm.p90)}`],
        ['Review + reserve', fmtRM(p.review_reserve_rm.p10), fmtRM(p.review_reserve_rm.p50), fmtRM(p.review_reserve_rm.p90)],
        ['Hosting + inference', fmtRM(p.hosting_inference_rm.p10), fmtRM(p.hosting_inference_rm.p50), fmtRM(p.hosting_inference_rm.p90)],
        ['ROI (care pool / operating cost)', fmtNum(p.roi_operational.p10, 2) + '×', fmtNum(p.roi_operational.p50, 2) + '×', fmtNum(p.roi_operational.p90, 2) + '×'],
        [`Care days @ ${fmtRM(unit.inputs.care_day_cost_rm, 0)}`, fmtNum(p.care_days_rm6.p10, 2), fmtNum(p.care_days_rm6.p50, 2), fmtNum(p.care_days_rm6.p90, 2)],
      ]))));

  const kc = vm.killCase;
  main.appendChild(h('section', { class: 'section-tight' },
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad' },
        h('h2', {}, 'Product stop rule'),
        h('p', { class: 'muted' }, `If fewer than ${kc.min_purchases_to_avoid_kill} paid Care Passports are sold per 1,000 verified visitors in 30 days, PawPilot stops and the CareDay/PawProof fallback takes over.`),
        h('p', { class: 'small' }, publicCopy(kc.note)),
        h('div', { class: 'chip-row' },
          badge(`Product stops at ${kc.min_purchases_to_avoid_kill - 1} purchases: ${kc.product_killed_by_prd_at_14_purchases ? 'yes' : 'no'}`, kc.product_killed_by_prd_at_14_purchases ? 'warn' : 'neutral', kc.product_killed_by_prd_at_14_purchases ? 'alert' : 'info'),
          badge(`Economy survives below threshold: ${kc.economy_survives_below_kill_threshold ? 'yes' : 'no'}`, 'neutral', 'info'))),
      h('div', { class: 'card card-pad' },
        h('h2', {}, 'Synthetic notice'),
        h('p', { class: 'muted' }, 'All model metrics come from the FIXTURE_SYNTHETIC run. M3 is descriptive only (n_pos = 5 in the synthetic fixture) and M4 is a synthetic stress test only — no number here is a field TPR/FPR or a real-market forecast.'),
        detailsSummary('Show model limitations', h('ul', {}, vm.limitations.map(x => h('li', { class: 'small' }, publicCopy(x)))),
          false)))));

  main.appendChild(h('p', { class: 'small muted' },
    'Next: ', h('a', { class: 'text-link', href: '#/anti-abuse' }, 'Inspect the anti-abuse rules'), ' or ',
    h('a', { class: 'text-link', href: '#/model' }, 'Read the model card'), '.'));
  return el;
}
