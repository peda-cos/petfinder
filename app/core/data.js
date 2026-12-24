// Pure view-model builders over artifact JSON objects. The browser runtime
// fetches artifacts; tests pass the same JSON loaded from disk. No numbers are
// duplicated here — every value is read from the artifacts.

export function buildTrustViewModel({ metrics, metadata, metadataM3, parity, unitEconomics }) {
  const m1 = metrics.m1;
  const m2 = metrics.m2;
  const m3 = metrics.m3;
  const m4 = metrics.m4;
  return {
    provenance: metrics.provenance,
    realDatasetStatus: metrics.real_dataset_status,
    syntheticNotice: unitEconomics?.synthetic_notice || null,
    seed: metrics.seed,
    contract: metrics.feature_contract,
    m1: {
      metrics: m1.metrics,
      gate: m1.gate,
      baselines: m1.baselines,
      target: m1.target,
      conformal: m1.metrics.conformal,
      bootstrap: m1.metrics.bootstrap_ci95_grouped,
    },
    m2: {
      gate: m2.gate,
      metrics: m2.metrics,
      exported: m2.exported,
      primaryCandidate: m2.primary_candidate,
      provenance: m2.provenance,
      split: m2.split,
      target: m2.target,
    },
    m3: {
      status: m3.status,
      n_pos: m3.n_pos,
      n_neg: m3.n_neg,
      n_pets: m3.n_pets,
      n_images: m3.n_images,
      note: m3.note,
      threshold_point: m3.threshold_point,
      dhash_hamming_rule_le6: m3.dhash_hamming_rule_le6,
      artifact: m3.artifact,
      pair_features: m3.pair_features,
    },
    m4: {
      provenance: m4.provenance,
      weight_free: m4.weight_free,
      thresholds: m4.thresholds,
      synthetic_suite: m4.synthetic_suite,
      profiles: m4.profiles,
      header_spoofing: m4.header_spoofing,
      false_positive_cost_illustration: m4.false_positive_cost_illustration,
      schema_validation: m4.schema_validation,
      legit_mix_note: m4.legit_mix_note,
    },
    ablation: metrics.ablation,
    leakageGap: metrics.leakage_gap,
    errorAnalysis: metrics.error_analysis,
    datasetAudit: metrics.dataset_audit,
    negativeControl: metrics.negative_control,
    parity: metrics.parity,
    limitations: metrics.limitations,
    metadata,
    metadataM3,
    parityVector: parity,
    unitLimitations: unitEconomics?.limitations || [],
  };
}

export function buildTransparencyViewModel(unit) {
  return {
    provenance: unit.provenance,
    syntheticNotice: unit.synthetic_notice,
    splitGross: unit.split_gross,
    stressTest: unit.stress_test,
    attackerEconomics: unit.attacker_economics,
    per1000Mau: unit.per_1000_mau,
    dailyCostSensitivity: unit.daily_cost_sensitivity,
    killCase: unit.kill_case,
    inputs: unit.inputs,
    sourceBindings: unit.source_bindings,
    limitations: unit.limitations,
    tiers: unit.tiers,
    varianceAttribution: unit.variance_attribution,
  };
}

export function modelIdentity(metadata, contract, parity) {
  return {
    modelId: metadata.model_id,
    modelHash: metadata.model_hash,
    contractVersion: metadata.feature_contract_version,
    contractHash: metadata.feature_contract_hash,
    artifactPath: metadata.artifact.path,
    rawBytes: metadata.artifact.uncompressed_bytes,
    gzip9Bytes: metadata.artifact.compressed_bytes,
    runtime: metadata.runtime,
    license: metadata.license,
    trainingSource: metadata.training_data.source,
    parityStatus: parity.parity_check.status,
    paritySamples: parity.parity_check.samples,
    parityMaxAbsDiff: parity.parity_check.max_abs_diff,
    parityFeatureMaxAbsDiff: parity.parity_check.feature_max_abs_diff,
    parityTolerance: parity.parity_check.tolerance,
    contractFeatureCount: contract.features.length,
  };
}
