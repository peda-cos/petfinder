import { h, badge, fmtRM, fmtNum, fmtPct, table, detailsSummary, shortHash, publicCopy } from '../dom.js';
import { buildTrustViewModel, modelIdentity } from '../../core/data.js';

export function renderModel(ctx) {
  const { data } = ctx;
  const vm = buildTrustViewModel({
    metrics: data.metrics, metadata: data.metadata, metadataM3: data.metadataM3,
    parity: data.parity, unitEconomics: data.unitEconomics,
  });
  const id = modelIdentity(data.metadata, data.contract, data.parity);
  const m1 = vm.m1.metrics;
  const gate = vm.m1.gate;
  const el = h('div', { class: 'view view-model' });

  el.appendChild(h('header', { class: 'page-head wrap' },
    h('h1', {}, 'Evidence, gates and limits'),
    h('p', { class: 'lede' }, 'This page reads the packaged model artifacts and parity vector at runtime. Every model number below is from the synthetic fixture — not field evidence.'),
    h('div', { class: 'chip-row' },
      badge(vm.provenance, 'warn', 'alert'),
      badge(`Model ${shortHash(id.modelHash, 8, 4)}`, 'neutral', 'info'),
      badge(id.contractVersion, 'neutral', 'info'),
      badge(`Parity: ${id.parityStatus} (max diff ${id.parityMaxAbsDiff.toExponential(2)})`, 'ok', 'check'))));

  const main = h('div', { class: 'wrap stack' });
  el.appendChild(main);

  // Model identity
  main.appendChild(h('section', { class: 'section-tight' },
    h('div', { class: 'grid-3' },
      h('div', { class: 'card card-pad' },
        h('h2', {}, id.modelId),
        h('div', { class: 'stat-list' },
          h('div', { class: 'stat-row' }, h('span', {}, 'model_hash'), h('code', { class: 'hash' }, shortHash(id.modelHash, 16, 8))),
          h('div', { class: 'stat-row' }, h('span', {}, 'feature contract'), h('code', { class: 'hash' }, id.contractVersion)),
          h('div', { class: 'stat-row' }, h('span', {}, 'raw bytes'), h('strong', {}, id.rawBytes.toLocaleString())),
          h('div', { class: 'stat-row' }, h('span', {}, 'gzip-9 bytes'), h('strong', {}, id.gzip9Bytes.toLocaleString())),
          h('div', { class: 'stat-row' }, h('span', {}, 'runtime'), h('strong', {}, id.runtime.execution)),
          h('div', { class: 'stat-row' }, h('span', {}, 'network required'), h('strong', {}, String(id.runtime.network_required))),
          h('div', { class: 'stat-row' }, h('span', {}, 'license'), h('strong', {}, `${id.license.code} code / ${id.license.weights} weights`)))),
      h('div', { class: 'card card-pad' },
        h('h2', {}, 'Python ↔ JS pinned'),
        table(['Check', 'Value'], [
          ['samples', String(id.paritySamples)],
          ['max_abs_diff', String(id.parityMaxAbsDiff)],
          ['feature_max_abs_diff', String(id.parityFeatureMaxAbsDiff)],
          ['tolerance', String(id.parityTolerance)],
          ['contract features', String(id.contractFeatureCount)],
          ['status', id.parityStatus],
        ])),
      h('div', { class: 'card card-pad' },
        h('h2', {}, 'FIXTURE_SYNTHETIC'),
        h('p', { class: 'muted small' }, `Training rows: ${vm.metadata.training_data.rows}. Source: synthetic fixture — not competition data.`),
        h('p', { class: 'small muted' }, 'Real starter-dataset metrics and weights remain PENDING_DATASET. The fixture ships model weights only; no raw dataset rows are included.'),
        h('p', { class: 'small muted' }, `Dataset audit: ${vm.datasetAudit.adoption_rows} adoption rows · ${vm.datasetAudit.adoption_rescuers} rescuers · ${vm.datasetAudit.pawpularity_rows} Pawpularity rows · ${vm.datasetAudit.image_files} image files.`),
        badge(`Real starter dataset: ${vm.realDatasetStatus}`, 'warn', 'alert')))));

  // Gate failures callout
  main.appendChild(h('section', { class: 'section-tight' },
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad callout-danger-border' },
        h('div', { class: 'spread' }, h('h2', {}, 'M1 cost gate: FAILED'), badge('fallback active', 'danger', 'x')),
        h('p', { class: 'muted' }, gate.passed_beats_median_by_20pct
          ? 'The cost model passed its validation gate.'
          : 'The paid personalised report is re-scoped to a photo/card check and care checklist; the cost remains an estimate with a P10–P90 band.'),
        table(['Gate check', 'Value', 'Target'], [
          ['Model MAE', fmtRM(gate.model_mae_rm), '—'],
          ['Median baseline MAE', fmtRM(gate.median_baseline_mae_rm), '—'],
          ['Relative improvement vs median', fmtPct(gate.relative_improvement_vs_median, 2), `≥ ${fmtPct(gate.threshold_relative_improvement, 0)}`],
          ['Holdout error / mean cost', fmtPct(gate.holdout_error_relative_to_mean_cost, 2), '≤ 25% (planning target)'],
          ['Beat median by 20%?', gate.passed_beats_median_by_20pct ? 'yes' : 'no', 'yes'],
          ['Holdout target met?', gate.prd_holdout_error_target_le_25pct ? 'yes' : 'no', 'yes'],
        ]),
        h('p', { class: 'small muted' }, 'Fallback: paid report re-scoped to photo/card + care checklist. Cost stays visible as an estimate with a P10–P90 band, never as validated personalisation.')),
      h('div', { class: 'card card-pad callout-warn-border' },
        h('div', { class: 'spread' }, h('h2', {}, 'M2 photo ranker: FAILED'), badge('diagnostics only', 'warn', 'alert')),
        h('p', { class: 'muted' }, publicCopy(vm.m2.gate.rule).replace(/^holdout /, 'Holdout ').replace(/>=/g, '≥').replace(/ OR /, ' or ').replace(/R2/g, 'R²') + '.'),
        table(['Metric', 'Value'], [
          ['Spearman', fmtNum(vm.m2.gate.spearman, 4)],
          ['R²', fmtNum(vm.m2.gate.r2, 4)],
          ['Exported artifact?', vm.m2.exported ? 'yes' : 'no'],
          ['Decision', 'Diagnostics only'],
        ]),
        h('p', { class: 'small muted' }, 'No M2 ranker artifact exists. The photo coach is deterministic canvas diagnostics, not a “cuteness” oracle.')))));

  // M1 metrics
  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'm1-metrics' },
    h('div', { class: 'section-head' },
      h('h2', { id: 'm1-metrics' }, 'M1 metrics — grouped out-of-fold on synthetic fixture'),
      badge('FIXTURE_SYNTHETIC', 'warn', 'alert')),
    h('div', { class: 'card card-pad' },
      h('div', { class: 'grid-2' },
        table(['Metric', 'Value'], [
          ['n', String(m1.n)],
          ['MAE', fmtRM(m1.mae_rm)],
          ['Spearman (pred cost vs obs)', fmtNum(m1.spearman_pred_cost_vs_obs, 4)],
          ['QWK (in-fold thresholds)', fmtNum(m1.qwk_in_fold_thresholds, 4)],
          ['Log loss (ordinal)', fmtNum(m1.log_loss_ordinal, 4)],
          ['Brier multiclass', fmtNum(m1.brier_multiclass, 4)],
          ['Brier long-stay', fmtNum(m1.brier_long_stay, 4)],
          ['ECE global long-stay', fmtNum(m1.ece_global_long_stay, 4)],
          ['ROC-AUC long-stay', fmtNum(m1.roc_auc_long_stay, 4)],
          ['PR-AUC long-stay', fmtNum(m1.pr_auc_long_stay, 4)]],
        ),
        table(['Metric', 'Value'], [
          ['Long-stay base rate', fmtPct(m1.long_stay_base_rate, 2)],
          ['Mean observed cost', fmtRM(m1.mean_observed_cost_rm)],
          ['Median observed cost', fmtRM(m1.median_observed_cost_rm)],
          ['Mean predicted cost', fmtRM(m1.mean_predicted_cost_rm)],
          ['P10–P90 band coverage', fmtPct(m1.quantile_band_p10_p90_coverage, 2)],
          ['Conformal 80% coverage', fmtPct(m1.conformal['0.8'].empirical_coverage, 2)],
          ['Conformal 80% width', fmtRM(m1.conformal['0.8'].mean_width_rm)],
          ['Conformal 90% coverage', fmtPct(m1.conformal['0.9'].empirical_coverage, 2)],
          ['Conformal 90% width', fmtRM(m1.conformal['0.9'].mean_width_rm)],
          ['Bootstrap groups', `${m1.bootstrap_ci95_grouped.groups} (n=${m1.bootstrap_ci95_grouped.n_groups})`]])))));

  // Ablation & leakage
  const leakTable = table(['Scheme', 'Ablation AUC'], [
    ['grouped', fmtNum(vm.leakageGap.reference_diagnostic_folds_manifest.grouped, 4)],
    ['stratified', fmtNum(vm.leakageGap.reference_diagnostic_folds_manifest.stratified, 4)],
    ['deliberately leaky', fmtNum(vm.leakageGap.reference_diagnostic_folds_manifest.leaky_transform_fit_on_all_rows, 4)],
    ['gap leaky − grouped', fmtNum(vm.leakageGap.reference_diagnostic_folds_manifest.gap_leaky_minus_grouped, 4)],
    ['gap stratified − grouped', fmtNum(vm.leakageGap.reference_diagnostic_folds_manifest.gap_stratified_minus_grouped, 4)],
  ]);
  const sameSchemeTable = table(['Metric', 'Grouped', 'Stratified', 'Δ'],
    Object.entries(vm.leakageGap.same_scheme_grouped_vs_stratified.gap_stratified_minus_grouped).map(([k, delta]) => [
      k,
      fmtNum(vm.leakageGap.same_scheme_grouped_vs_stratified.grouped[k], 4),
      fmtNum(vm.leakageGap.same_scheme_grouped_vs_stratified.stratified_diagnostic[k], 4),
      fmtNum(delta, 4),
    ]));
  const ablationTable = table(['Run', 'Features', 'OOF MAE', 'ROC-AUC long-stay', 'QWK', 'Kind'],
    vm.ablation.map(a => [
      a.name, a.features,
      a.mae_rm != null ? fmtRM(a.mae_rm) : '—',
      a.roc_auc_long_stay != null ? fmtNum(a.roc_auc_long_stay, 4) : '—',
      a.qwk != null ? fmtNum(a.qwk, 4) : '—',
      a.diagnostic ? 'diagnostic only' : 'primary/control',
    ]));
  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'ablation-title' },
    h('div', { class: 'section-head' },
      h('h2', { id: 'ablation-title' }, 'Ablation & leakage diagnostics'),
      h('p', { class: 'muted small' }, 'Diagnostic rows (stratified/leaky) are labelled; the honest primary row is grouped by RescuerID.')),
    h('div', { class: 'card card-pad' },
      ablationTable,
      h('div', { class: 'grid-2 top-gap' },
        h('div', {}, h('h3', {}, 'Leakage reference (splits.py diagnostic)'), leakTable),
        h('div', {}, h('h3', {}, 'Same-scheme leakage gap'), sameSchemeTable)))));

  // M3 & M4
  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'm34-title' },
    h('div', { class: 'section-head' }, h('h2', { id: 'm34-title' }, 'M3 same-pet verifier & M4 stress test')),
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad' },
        h('div', { class: 'spread' }, h('h3', {}, 'M3 — same-pet verifier'), badge('Descriptive only', 'warn', 'alert')),
        h('p', { class: 'muted small' }, `Synthetic fixture has only ${vm.m3.n_pos} positive same-PetID image pairs (${vm.m3.n_pos} pets with 2 photos); ROC-AUC and TPR @ FPR ≤ 2% below are descriptive only (n_pos = ${vm.m3.n_pos}), not a field calibration.`),
        table(['Metric', 'Value'], [
          ['n_pos pairs', String(vm.m3.n_pos)],
          ['n_neg pairs', String(vm.m3.n_neg)],
          ['n_pets / images', `${vm.m3.n_pets} / ${vm.m3.n_images}`],
          ['ROC-AUC (descriptive)', fmtNum(vm.m3.threshold_point.roc_auc, 4)],
          ['TPR @ FPR ≤ 2%', fmtNum(vm.m3.threshold_point.tpr_at_fpr_2pct, 4)],
          ['Hamming ≤ 6 rule FPR/TPR', `${vm.m3.dhash_hamming_rule_le6.fpr} / ${vm.m3.dhash_hamming_rule_le6.tpr}`],
          ['Pair features', vm.m3.pair_features.join(', ')],
          ['Artifact compressed bytes', String(vm.m3.artifact.compressed_bytes)],
        ])),
      h('div', { class: 'card card-pad' },
        h('div', { class: 'spread' }, h('h3', {}, 'M4 — synthetic stress test'), badge('Synthetic stress test only', 'warn', 'alert')),
        h('p', { class: 'muted small' }, 'Synthetic stress test only — do not quote as field TPR/FPR.'),
        table(['Metric', 'Value'], [
          ['n_total / attacks / legit', `${vm.m4.synthetic_suite.n_total} / ${vm.m4.synthetic_suite.n_attacks} / ${vm.m4.synthetic_suite.n_legit}`],
          ['TPR (not ALLOW)', String(vm.m4.synthetic_suite.tpr_not_ALLOW)],
          ['FPR (not ALLOW)', String(vm.m4.synthetic_suite.fpr_not_ALLOW)],
          ['ROC-AUC risk score', fmtNum(vm.m4.synthetic_suite.roc_auc_risk_score, 4)],
          ['Recall @ FPR 1%', fmtNum(vm.m4.synthetic_suite.recall_at_fpr_1pct_risk_score, 4)],
          ['Telemetry schema valid', `${vm.m4.schema_validation.checked - vm.m4.schema_validation.failed}/${vm.m4.schema_validation.checked}`],
          ['Header spoofing rejected', `${vm.m4.header_spoofing.extra_header_field_rejected_by_schema}/${vm.m4.header_spoofing.n}`],
          ['Illustrative FP delayed release', fmtRM(vm.m4.false_positive_cost_illustration.potential_delayed_release_rm)],
        ]),
        h('p', { class: 'small muted' }, publicCopy(vm.m4.legit_mix_note).replace(/legit_human=(\d+)/, '$1 legitimate good-photo profiles').replace(/legit_poor_photo=(\d+)/, '$1 low-score profiles').replace('good-photo profiles +', 'good-photo profiles plus'))),
    )));

  // Limitations, photos, AI disclosure
  main.appendChild(h('section', { class: 'section-tight', 'aria-labelledby': 'limits-title' },
    h('div', { class: 'section-head' }, h('h2', { id: 'limits-title' }, 'Limitations, photo policy and AI disclosure')),
    h('div', { class: 'grid-2' },
      h('div', { class: 'card card-pad' },
        h('h3', {}, 'Limitations'),
        h('ul', { class: 'plain-list' },
          ...vm.limitations.map(x => h('li', {}, publicCopy(x))),
          ...vm.unitLimitations.map(x => h('li', {}, publicCopy(x))))),
      h('div', { class: 'card card-pad' },
        h('h3', {}, 'Photo & data policy'),
        h('ul', { class: 'plain-list' },
          h('li', {}, 'Public build ships synthetic or openly licensed (CC) assets only. The synthetic sample pets are generated on-device; no starter photo is in dist/.'),
          h('li', {}, 'No starter rows, no starter image identifiers and no CSV/JPG dataset files are copied into the public build.'),
          h('li', {}, 'Starter-subset access is judge-gated and attributed; there is no public download endpoint and no bulk copy.'),
          h('li', {}, 'Images are processed locally in your browser — never uploaded. No IP, raw photo or free text is retained in telemetry.'),
          h('li', {}, 'No scraping, crawling or automated requests to PetFinder.my; the embed demo runs on our own page only.')),
        h('h3', { class: 'top-gap' }, 'AI disclosure'),
        h('p', { class: 'small muted' }, 'AI-assisted coding and documentation tools were used to build this demo; this use is disclosed here and in the writeup. The model is a JSON-GBDT with deterministic rules, not an LLM; the synthetic fixture contains no real user data or starter rows. All numbers on this page are FIXTURE_SYNTHETIC.')))));
  return el;
}
