// Pure view-model builders over artifact JSON objects. The browser runtime
// fetches artifacts; tests pass the same JSON loaded from disk. No numbers are
// duplicated here — every value is read from the artifacts.

/**
 * @param {{ metrics: object, metadata: object, unitEconomics: object }} args
 * @returns {object}
 */
export function buildTrustViewModel({ metrics, metadata, unitEconomics }) {
  const m1 = metrics.m1;
  const m2 = metrics.m2;
  const m3 = metrics.m3;
  const m4 = metrics.m4;
  return {
    provenance: metrics.provenance,
    realDatasetStatus: metrics.real_dataset_status,
    m1: {
      metrics: m1.metrics,
      gate: m1.gate,
    },
    m2: {
      gate: m2.gate,
      exported: m2.exported,
    },
    m3: {
      status: m3.status,
      n_pos: m3.n_pos,
      n_neg: m3.n_neg,
      n_pets: m3.n_pets,
      n_images: m3.n_images,
      threshold_point: m3.threshold_point,
      dhash_hamming_rule_le6: m3.dhash_hamming_rule_le6,
      artifact: m3.artifact,
      pair_features: m3.pair_features,
    },
    m4: {
      synthetic_suite: m4.synthetic_suite,
      header_spoofing: m4.header_spoofing,
      false_positive_cost_illustration: m4.false_positive_cost_illustration,
      schema_validation: m4.schema_validation,
      legit_mix_note: m4.legit_mix_note,
    },
    ablation: metrics.ablation,
    leakageGap: metrics.leakage_gap,
    datasetAudit: metrics.dataset_audit,
    limitations: metrics.limitations,
    metadata,
    unitLimitations: unitEconomics?.limitations || [],
  };
}

/**
 * @param {object} unit
 * @returns {object}
 */
export function buildTransparencyViewModel(unit) {
  return {
    provenance: unit.provenance,
    splitGross: unit.split_gross,
    stressTest: unit.stress_test,
    attackerEconomics: unit.attacker_economics,
    per1000Mau: unit.per_1000_mau,
    killCase: unit.kill_case,
    limitations: unit.limitations,
  };
}

/**
 * @param {object} metadata
 * @param {object} contract
 * @param {object} parity
 * @returns {object}
 */
export function modelIdentity(metadata, contract, parity) {
  return {
    modelId: metadata.model_id,
    modelHash: metadata.model_hash,
    contractVersion: metadata.feature_contract_version,
    rawBytes: metadata.artifact.uncompressed_bytes,
    gzip9Bytes: metadata.artifact.compressed_bytes,
    runtime: metadata.runtime,
    license: metadata.license,
    parityStatus: parity.parity_check.status,
    paritySamples: parity.parity_check.samples,
    parityMaxAbsDiff: parity.parity_check.max_abs_diff,
    parityFeatureMaxAbsDiff: parity.parity_check.feature_max_abs_diff,
    parityTolerance: parity.parity_check.tolerance,
    contractFeatureCount: contract.features.length,
  };
}
