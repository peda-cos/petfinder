#!/usr/bin/env python3
"""Unit-economics and trust/safety tests (Task 6)."""
import copy
import hashlib
import math
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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
        sys.path.insert(0, os.path.join(ROOT, 'scripts'))
        import money_ledger as ml
        q, _ = ml.load_quotes()
        ec_q, uc_q = q['economics'], q['unit_economics']
        fpr_mid = 0.5 * (uc_q['review']['fpr_not_allow']['low'] + uc_q['review']['fpr_not_allow']['high'])
        cases = [
            ({}, False), ({'careDayCost': 10}, False), ({'fpr': 0.1}, False),
            ({'conversion': 0.02, 'matchRatio': 0.7}, False), ({'ticket': 12}, False),
            ({}, True), ({'ticket': 12}, True), ({'careDayCost': 10, 'fpr': 0.08}, True),
        ]
        stress_params = {
            'legit': 1234.5, 'blockRate': 0.35, 'fpr': 0.04, 'maliciousShare': 0.6,
            'matchRatio': 0.8, 'sponsorCap': 40, 'reviewHourly': 30,
            'reviewMinutes': 12, 'reviewAttackShare': 0.7, 'careDay': 8,
        }
        econ_uri = Path(os.path.join(ROOT, 'app', 'core', 'economics.js')).as_uri()
        unit_path = ARTIFACT
        js = (
            "import fs from 'node:fs';\n"
            "import { computeSplitScenario, stressCase, stressDefaults } from " + json.dumps(econ_uri) + ";\n"
            "const unit = JSON.parse(fs.readFileSync(" + json.dumps(unit_path) + ", 'utf8'));\n"
            "const cases = " + json.dumps(cases) + ";\n"
            "const stressParams = " + json.dumps(stress_params) + ";\n"
            "const out = { splits: cases.map(([ov, live]) => computeSplitScenario(unit, ov, live)), "
            "stress: stressCase(unit, { ...stressDefaults(unit), ...stressParams }), "
            "nonDyadic: computeSplitScenario(unit, { careSplit: 0.37, shelterShare: 0.33 }, false), "
            "zeroGross: computeSplitScenario(unit, { conversion: 0 }, false) };\n"
            "process.stdout.write(JSON.stringify(out));\n"
        )
        proc = subprocess.run(['node', '--input-type=module', '-e', js], cwd=ROOT,
                              capture_output=True, text=True, check=True)
        js_out = json.loads(proc.stdout)
        money_keys = ('gross_rm', 'psp_fee_rm', 'reserve_rm', 'review_rm', 'care_pool_rm',
                      'shelter_rm', 'individual_rescuer_rm', 'petfinder_rm', 'net_distributable_rm')
        for (ov, live), sc in zip(cases, js_out['splits']):
            a = {
                'conversion': ec_q['conversion_planning'], 'ticket': ec_q['ticket_rm'],
                'fpr': fpr_mid, 'matchRatio': uc_q['sponsor']['match_ratio']['p50'],
                'sponsorCap': uc_q['sponsor']['cap_rm_per_1000_mau']['p50'],
                'maliciousShare': uc_q['baseline_malicious_share'],
                'careDayCost': ec_q['care_day_cost_rm'],
            }
            a.update(ov)
            f = es.money_flow(q, a['conversion'], a['ticket'], a['fpr'], a['matchRatio'],
                              a['sponsorCap'], a['maliciousShare'], a['careDayCost'], live=live)
            gross_c = round(f['gross_rm'] * 100)
            psp_c = round(f['psp_fee_rm'] * 100)
            res_c = round(f['reserve_rm'] * 100)
            rev_c = round(f['review_rm'] * 100)
            net_c = gross_c - psp_c - res_c - rev_c
            care_c = round(net_c * ec_q['care_split'])
            plat_c = net_c - care_c
            shel_c = round(care_c * uc_q['shelter_share_of_care_pool'])
            ref = {
                'gross_rm': gross_c / 100.0, 'psp_fee_rm': psp_c / 100.0,
                'reserve_rm': res_c / 100.0, 'review_rm': rev_c / 100.0,
                'care_pool_rm': care_c / 100.0, 'shelter_rm': shel_c / 100.0,
                'individual_rescuer_rm': (care_c - shel_c) / 100.0,
                'petfinder_rm': plat_c / 100.0, 'net_distributable_rm': net_c / 100.0,
            }
            for k in money_keys:
                self.assertAlmostEqual(sc[k], ref[k], places=9, msg=f'{k} ov={ov} live={live}')
            self.assertTrue(sc['closes_100pct'])
        py_st = es.stress_case(1234.5, 0.6, 0.35, 0.04, 8, 0.8, 40, 30, 12, 0.7)
        for k, v in py_st.items():
            if k != 'note':
                self.assertAlmostEqual(js_out['stress'][k], v, places=2)
        for k in ('care_pool_rm', 'shelter_rm', 'individual_rescuer_rm', 'petfinder_rm'):
            v = js_out['nonDyadic'][k]
            self.assertLess(abs(v * 100 - round(v * 100)), 1e-6)
        for d in (js_out['zeroGross']['pct_of_gross'], js_out['zeroGross']['pct_of_net_distributable']):
            for v in d.values():
                self.assertTrue(math.isfinite(v))
                self.assertEqual(v, 0)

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
