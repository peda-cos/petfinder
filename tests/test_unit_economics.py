#!/usr/bin/env python3
"""Unit-economics and trust/safety tests (Task 6)."""
import copy
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'src')
if SRC not in sys.path:
    sys.path.insert(0, SRC)

import economics_sim as es  # noqa: E402

ARTIFACT = os.path.join(ROOT, 'artifacts', 'unit_economics.json')

REAL_BRANDS = [
    'Royal Canin', 'Probalance', 'ProDiet', 'Purina', 'Nestle', 'Nestlé',
    'Pedigree', 'Whiskas', 'Petronas', 'Maybank', 'Grab', 'Shopee',
    'AirAsia', "McDonald's", 'Coca-Cola', 'Toyota', 'Samsung', 'Apple',
]


class UnitEconomicsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(ARTIFACT, encoding='utf-8') as fh:
            cls.doc = json.load(fh)
        with open(os.path.join(ROOT, 'artifacts', 'metrics.json'), encoding='utf-8') as fh:
            cls.metrics = json.load(fh)

    def test_split_closes_100pct_of_gross_and_net(self):
        for scen, block in self.doc['split_gross'].items():
            with self.subTest(scenario=scen):
                lines = [block[k] for k in ('psp_fee_rm', 'reserve_rm', 'review_rm',
                                            'shelter_rm', 'individual_rescuer_rm', 'petfinder_rm')]
                self.assertAlmostEqual(sum(lines), block['gross_rm'], places=6)
                self.assertAlmostEqual(sum(block['pct_of_gross'].values()), 100.0, places=6)
                self.assertTrue(block['closes_100pct'])
                self.assertEqual(block['gross_pct_sum'], 100.0)
                self.assertEqual(block['recipient_pct_sum'], 100.0)
                recipients = [block[k] for k in ('shelter_rm', 'individual_rescuer_rm', 'petfinder_rm')]
                self.assertAlmostEqual(sum(recipients), block['net_distributable_rm'], places=6)
                self.assertAlmostEqual(
                    sum(block['pct_of_net_distributable'].values()), 100.0, places=6)
                self.assertAlmostEqual(block['care_pool_rm'],
                                       block['shelter_rm'] + block['individual_rescuer_rm'], places=6)
                self.assertAlmostEqual(block['care_pool_rm'], block['petfinder_rm'], delta=0.011)
                self.assertAlmostEqual(block['pct_of_net_distributable']['petfinder_rm'], 50.0, delta=0.01)

    def test_artifact_matches_ledger_and_metrics(self):
        errs = es.check_economics()
        self.assertEqual(errs, [])
        sb = self.doc['source_bindings']
        self.assertTrue(sb['model_sha256'].startswith('sha256:569e77ed'))
        self.assertEqual(sb['bundle_gzip9_bytes'], 17991)
        self.assertEqual(sb['m1_compressed_bytes'] + sb['m3_compressed_bytes'], 17991)
        self.assertEqual(sb['m3_status'], 'INSUFFICIENT_POSITIVES_FIXTURE_DESCRIPTIVE_ONLY')
        self.assertEqual(sb['m3_n_pos'], 5)
        self.assertEqual(sb['m4_provenance'], 'SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE')
        self.assertEqual(sb['m4_synthetic_suite']['n_attacks'], 700)
        self.assertEqual(sb['m4_synthetic_suite']['n_legit'], 300)
        self.assertEqual(sb['m4_synthetic_suite']['tpr_not_ALLOW'], 1.0)
        self.assertEqual(sb['m4_synthetic_suite']['fpr_not_ALLOW'], 0.10)
        self.assertAlmostEqual(sb['m4_synthetic_suite']['recall_at_fpr_1pct_risk_score'], 0.9186, places=4)
        self.assertEqual(sb['m4_false_positive_cost_illustration']['potential_delayed_release_rm'], 6000.0)
        # mutation must be detected: model sha, bundle bytes, daily-cost binding, split
        tampered = copy.deepcopy(self.doc)
        tampered['source_bindings']['model_sha256'] = 'sha256:' + '0' * 64
        tampered['source_bindings']['bundle_gzip9_bytes'] = 17992
        tampered['split_gross']['v1_simulated']['closes_100pct'] = False
        tampered['per_1000_mau']['gross_rm']['p50'] += 1.0
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, 'unit_economics.json')
            with open(path, 'w', encoding='utf-8') as fh:
                json.dump(tampered, fh)
            errs = es.check_economics(path)
        self.assertTrue(any('model_sha256' in e for e in errs), errs)
        self.assertTrue(any('bundle' in e for e in errs), errs)
        self.assertTrue(any('closes_100pct' in e for e in errs), errs)
        self.assertTrue(any('diverges' in e for e in errs), errs)

    def test_no_real_brand_as_sponsor(self):
        sponsor = self.doc['inputs']['sponsor']
        self.assertTrue(sponsor['mock'])
        self.assertTrue(sponsor['name'].startswith('Mock Sponsor'))
        texts = [json.dumps(self.doc, ensure_ascii=False)]
        for text in texts:
            for brand in REAL_BRANDS:
                self.assertNotIn(brand.lower(), text.lower(),
                                 f'real brand {brand!r} found in unit-economics artifact')
        # no live keys anywhere in the new artifact
        for text in texts:
            for bad in ('sk_live_', 'pk_live_'):
                self.assertNotIn(bad, text)

    def test_same_seed_same_hash_and_seed_43_differs(self):
        with tempfile.TemporaryDirectory() as td:
            hashes = {}
            for seed in (42, 42, 43):
                out = os.path.join(td, f'ue_{seed}_{len(hashes)}.json')
                proc = subprocess.run(
                    [sys.executable, '-W', 'error', os.path.join(ROOT, 'src', 'economics_sim.py'),
                     '--seed', str(seed), '--no-figures', '--out', out],
                    cwd=ROOT, capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                with open(out, 'rb') as fh:
                    hashes[(seed, len(hashes))] = hashlib.sha256(fh.read()).hexdigest()
            vals = list(hashes.values())
            self.assertEqual(vals[0], vals[1], 'same seed must produce identical bytes')
            self.assertNotEqual(vals[0], vals[2], 'seed 43 must change the artifact hash')
            self.assertNotEqual(vals[1], vals[2])

    def test_kill_case_and_stress_provenance(self):
        kill = self.doc['kill_case']
        self.assertTrue(kill['economy_survives_below_kill_threshold'])
        self.assertTrue(kill['product_killed_by_prd_at_14_purchases'])
        self.assertEqual(kill['min_purchases_to_avoid_kill'], 15)
        self.assertGreater(kill['scenarios']['14']['net_delivered_rm'], 0)
        self.assertGreater(kill['scenarios']['14']['roi_operational'], 1.0)
        self.assertEqual(self.doc['stress_test']['provenance'],
                         'SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE')
        ill = self.doc['stress_test']['m4_illustration_10000_checkins']
        self.assertEqual(ill['legit_checkins'], 10000)
        self.assertAlmostEqual(ill['delayed_legit_rm'], 6000.0, places=2)
        self.assertTrue(ill['matches_metrics_json_potential_delayed_release_rm'])
        self.assertEqual(self.doc['pending_dataset_keys'],
                         ['rescuer_unique_combined', 'rescuer_listing_count_quantiles',
                          'fee_distribution_bands', 'quantity_distribution',
                          'state_care_cost_splits', 'breed_care_cost_splits'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
