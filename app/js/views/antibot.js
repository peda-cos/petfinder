import { h, badge, statusBadge, fmtRM, fmtNum, fmtPct, table, detailsSummary, jsonBlock, icon } from '../dom.js';
import { buildTransparencyViewModel } from '../../core/data.js';
import {
  evaluateAbuseRules, riskScore, buildTelemetry, generateProfileSignals, PROFILE_NAMES,
} from '../../core/abuse.js';
import { curveAt } from '../../core/economics.js';

const PROFILE_LABELS = {
  legit_human: 'Use Legit human (good photo) profile',
  legit_poor_photo: 'Use Legit human (poor photo) profile',
  burst: 'Use Burst (claim velocity) profile',
  sybil: 'Use Sybil (device rate) profile',
  replay_nonce: 'Use Replay nonce profile',
  recycled_photo: 'Use Recycled photo (dHash) profile',
  impossible_tempo: 'Use Impossible tempo profile',
  low_same_pet: 'Use Low same-pet score profile',
  ood_unseen_combo: 'Use OOD unseen combo profile',
};

function curveSvg(curve, selected, fprSynthetic, fprTarget) {
  const W = 640, H = 260, padL = 52, padR = 16, padT = 16, padB = 34;
  const maxY = Math.max(...curve.flatMap(p => [p.fpr_synthetic_0_10.total_loss_rm, p.fpr_target_0_02.total_loss_rm])) * 1.08;
  const x = b => padL + (W - padL - padR) * b;
  const y = v => padT + (H - padT - padB) * (1 - v / maxY);
  const line = key => curve.map(p => `${x(p.block_rate).toFixed(1)},${y(p[key].total_loss_rm).toFixed(1)}`).join(' ');
  const sel = curveAt({ stress_test: { block_rate_curve: curve } }, selected) || curve[0];
  const grid = [0, 0.25, 0.5, 0.75, 1].map(t => {
    const gy = y(maxY * t);
    return `<line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="var(--color-line-soft)" stroke-width="1"/>
      <text x="${padL - 8}" y="${gy + 4}" text-anchor="end" font-size="11" fill="var(--color-ink-muted)">RM${fmtNum(maxY * t, 0)}</text>`;
  }).join('');
  const xticks = [0, 0.25, 0.5, 0.75, 1].map(b =>
    `<text x="${x(b)}" y="${H - 10}" text-anchor="middle" font-size="11" fill="var(--color-ink-muted)">${Math.round(b * 100)}%</text>`).join('');
  const svg = `
  <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" class="chart-svg" role="img" aria-label="Synthetic loss per 1,000 MAU versus block rate at 50% malicious traffic">
    ${grid}
    <line x1="${x(0)}" y1="${padT}" x2="${x(0)}" y2="${H - padB}" stroke="var(--color-line)" stroke-width="1"/>
    <line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="var(--color-line)" stroke-width="1"/>
    <polyline points="${line('fpr_synthetic_0_10')}" fill="none" stroke="var(--color-accent)" stroke-width="2.6" stroke-linejoin="round"/>
    <polyline points="${line('fpr_target_0_02')}" fill="none" stroke="var(--color-primary)" stroke-width="2.6" stroke-dasharray="6 4" stroke-linejoin="round"/>
    <line x1="${x(sel.block_rate)}" y1="${padT}" x2="${x(sel.block_rate)}" y2="${H - padB}" stroke="var(--color-focus)" stroke-width="1.5" stroke-dasharray="3 3"/>
    <circle cx="${x(sel.block_rate)}" cy="${y(sel.fpr_synthetic_0_10.total_loss_rm)}" r="4.5" fill="var(--color-accent)"/>
    <circle cx="${x(sel.block_rate)}" cy="${y(sel.fpr_target_0_02.total_loss_rm)}" r="4.5" fill="var(--color-primary)"/>
    ${xticks}
    <text x="${padL}" y="${H - 22}" font-size="11" fill="var(--color-ink-muted)">Block rate →</text>
  </svg>
  <div class="chart-legend">
    <span><i class="legend-line legend-warn"></i>Synthetic FPR ${fmtPct(fprSynthetic, 0)} (M4 point, not field)</span>
    <span><i class="legend-line legend-ok"></i>PRD target FPR ${fmtPct(fprTarget, 0)} (comparison only)</span>
  </div>`;
  const wrap = h('div', { class: 'chart-wrap' });
  wrap.innerHTML = svg;
  return wrap;
}

export function renderAntibot(ctx) {
  const { data } = ctx;
  const unit = data.unitEconomics;
  const metrics = data.metrics;
  const vm = buildTransparencyViewModel(unit);
  const stress = vm.stressTest;
  const thresholds = metrics.m4.thresholds;
  const el = h('div', { class: 'view view-antibot' });

  el.appendChild(h('header', { class: 'page-head wrap' },
    h('h1', {}, 'Motor C: rules you can inspect'),
    h('p', { class: 'lede' }, 'Generate legitimate or malicious profiles and watch the real deterministic M4 rules decide. Then see where protection pays for itself — and where it does not.'),
    h('div', { class: 'chip-row' },
      badge(stress.provenance, 'neutral', 'info'),
      badge('Deterministic rules — no fitted fraud model', 'neutral', 'info'),
      badge(`Crossover at ${fmtPct(stress.protection_pays_off_at_or_above_malicious_share, 0)} malicious share`, 'warn', 'alert'))));

  const main = h('div', { class: 'wrap stack' });
  el.appendChild(main);

  // --- Live profile generator
  let seedCounter = 0;
  const verdictOut = h('div', { class: 'verdict-out', 'aria-live': 'polite' });
  const renderProfile = (name, seed) => {
    const signals = generateProfileSignals(name, seed);
    const { verdict, rule_hits } = evaluateAbuseRules(signals, thresholds);
    const tele = buildTelemetry(signals, seed, 'checkin_verify', thresholds);
    verdictOut.replaceChildren(
      h('div', { class: 'spread' },
        h('div', {},
          h('h3', {}, `Verdict: ${verdict}`)),
        statusBadge(verdict)),
      h('div', { class: 'chip-row' },
        rule_hits.length
          ? rule_hits.map(r => badge(r, verdict === 'BLOCK' ? 'danger' : 'warn', 'alert'))
          : badge('No rule hits', 'ok', 'check')),
      h('div', { class: 'grid-2' },
        h('div', {},
          h('h4', {}, 'Signals (bucketed, PII-free)'),
          table(['Signal', 'Value'], Object.entries(signals).map(([k, v]) => [k, String(v)]))),
        h('div', {},
          h('h4', {}, 'Risk score (priority only)'),
          h('p', { class: 'big-number' }, fmtNum(riskScore(signals), 3)),
          h('p', { class: 'small muted' }, 'Continuous score used only for synthetic Recall@FPR; verdict comes from rules, not this score.'),
          detailsSummary('Show telemetry JSON', jsonBlock(tele), false))),
      h('p', { class: 'small muted' }, 'Signals use bounded buckets. No IP, no raw photo, no free text.'),
    );
  };

  const profileButtons = h('div', { class: 'chip-row profile-buttons' },
    PROFILE_NAMES.map(name => h('button', {
      type: 'button', class: 'btn btn-secondary btn-sm',
      onclick: () => renderProfile(name, 42 + seedCounter++),
    }, PROFILE_LABELS[name] || name)));
  renderProfile('legit_human', 42);

  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'gen-title' },
    h('div', { class: 'section-head' },
      h('h2', { id: 'gen-title' }, 'Generate traffic, see the real rule verdict'),
      h('p', { class: 'muted small' }, 'The rule evaluator is core/abuse.js, ported from src/evaluate.py. Each click generates a new deterministic synthetic profile.')),
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad' },
        h('h3', {}, 'Choose a profile'),
        profileButtons,
        h('p', { class: 'small muted' }, 'Legit human should ALLOW; poor photo can REVIEW; replay/recycled/burst/Sybil/OOD should BLOCK.'),
        h('div', { class: 'rule-thresholds' },
          h('h4', {}, 'Thresholds in force (from metrics.json m4.thresholds)'),
          table(['Rule', 'Threshold'], Object.entries(thresholds).filter(([k]) => k !== 'provenance').map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v)])),
          badge(thresholds.provenance, 'warn', 'alert'))),
      h('div', { class: 'card card-pad' }, verdictOut))));

  // --- Curve & crossover
  let blockRate = 0;
  const curveOut = h('div', { class: 'curve-out', 'aria-live': 'polite' });
  const renderCurvePoint = () => {
    const point = curveAt(unit, blockRate);
    const fprSynth = unit.source_bindings.m4_synthetic_suite?.fpr_not_ALLOW ?? stress.synthetic_point.fpr;
    const fprTarget = unit.inputs.review.fpr_target;
    const sel = curveSvg(stress.block_rate_curve, point.block_rate, fprSynth, fprTarget);
    const prev = curveOut.querySelector('.chart-wrap');
    if (prev) prev.replaceWith(sel); else curveOut.prepend(sel);
    const s10 = point.fpr_synthetic_0_10;
    const s02 = point.fpr_target_0_02;
    const detail = curveOut.querySelector('.curve-detail');
    const content = [
      h('div', { class: 'stat-list' },
        h('div', { class: 'stat-row' }, h('span', {}, 'Block rate selected'), h('strong', {}, fmtPct(point.block_rate, 0))),
        h('div', { class: 'stat-row' }, h('span', {}, 'Care days drained (approved attacks)'), h('strong', {}, fmtRM(s10.care_days_drained_rm))),
        h('div', { class: 'stat-row' }, h('span', {}, 'Mock sponsor match drained'), h('strong', {}, fmtRM(s10.match_drained_rm))),
        h('div', { class: 'stat-row' }, h('span', {}, 'Legit releases delayed (synthetic FPR)'), h('strong', {}, fmtRM(s10.delayed_legit_rm))),
        h('div', { class: 'stat-row' }, h('span', {}, 'REVIEW hours'), h('strong', {}, fmtRM(s10.review_hours_rm))),
        h('div', { class: 'stat-row total' }, h('span', {}, 'Total loss — synthetic FPR'), h('strong', {}, fmtRM(s10.total_loss_rm))),
        h('div', { class: 'stat-row' }, h('span', {}, 'Total loss — target FPR 2% (comparison)'), h('strong', {}, fmtRM(s02.total_loss_rm)))),
    ];
    if (detail) detail.replaceChildren(...content);
    else curveOut.appendChild(h('div', { class: 'curve-detail' }, ...content));
  };
  const rateInput = h('input', { class: 'range', id: 'block-rate', type: 'range', min: '0', max: '1', step: '0.05', value: '0', 'aria-label': 'Block rate' });
  rateInput.addEventListener('input', () => { blockRate = Number(rateInput.value); renderCurvePoint(); });
  renderCurvePoint();

  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'curve-title' },
    h('div', { class: 'section-head' },
      h('h2', { id: 'curve-title' }, 'Where protection pays off — and where it costs more than it saves'),
      h('p', { class: 'muted small' }, `Scale: per 1,000 MAU monthly at ${fmtPct(Math.max(...Object.keys(stress.levels).map(Number)), 0)} malicious traffic. Synthetic stress test, not field performance.`)),
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad' }, curveOut,
        h('div', { class: 'field' },
          h('label', { for: 'block-rate' }, 'Move the block-rate slider through artifacts/stress_test.block_rate_curve'),
          rateInput)),
      h('div', { class: 'card card-pad' },
        h('div', { class: 'callout callout-warn', role: 'note' },
          icon('alert', 'status-icon'),
          h('div', {},
            h('strong', {}, `Honest crossover: protection pays off at or above ${fmtPct(stress.protection_pays_off_at_or_above_malicious_share, 0)} malicious share.`),
            h('p', { class: 'small' }, stress.crossover_note))),
        h('h3', {}, 'Before vs after Motor C'),
        table(['Malicious share', 'Before', 'After (synthetic FPR)', 'After (target FPR)'], Object.entries(stress.levels).map(([share, lv]) => [
          fmtPct(Number(share), 0),
          fmtRM(lv.before_motor_c.total_loss_rm),
          fmtRM(lv.after_motor_c_synthetic_fpr.total_loss_rm),
          fmtRM(lv.after_motor_c_target_fpr.total_loss_rm),
        ])),
        h('p', { class: 'small muted' }, stress.warning),
        h('p', { class: 'small muted' }, `Attacker break-even block rate: ${fmtPct(stress.levels && vm.attackerEconomics.break_even_block_rate['match_0.5'], 2)} at a 0.5 sponsor match, ${fmtPct(vm.attackerEconomics.break_even_block_rate['match_1'], 2)} at 1.0.`),
        detailsSummary('Show synthetic suite numbers from metrics.json', table(['Metric', 'Value'], [
          ['n_total', String(metrics.m4.synthetic_suite.n_total)],
          ['n_attacks', String(metrics.m4.synthetic_suite.n_attacks)],
          ['n_legit', String(metrics.m4.synthetic_suite.n_legit)],
          ['tpr_not_ALLOW', String(metrics.m4.synthetic_suite.tpr_not_ALLOW)],
          ['fpr_not_ALLOW', String(metrics.m4.synthetic_suite.fpr_not_ALLOW)],
          ['roc_auc_risk_score', fmtNum(metrics.m4.synthetic_suite.roc_auc_risk_score, 3)],
          ['recall_at_fpr_1pct_risk_score', fmtNum(metrics.m4.synthetic_suite.recall_at_fpr_1pct_risk_score, 3)],
        ]), false)))));
  return el;
}
