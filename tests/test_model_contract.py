#!/usr/bin/env python3
"""Contract, artifact, parity and M4-rule tests for Task 5 (stdlib unittest)."""
import json
import os
import subprocess
import sys
import unittest

from jsonschema import Draft202012Validator, FormatChecker

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'src')
if SRC not in sys.path:
    sys.path.insert(0, SRC)

import evaluate as ev  # noqa: E402
import export_model as ex  # noqa: E402
import features as ft  # noqa: E402


class ModelContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.contract = ft.load_contract()
        with open(ft.PARITY_VECTOR_PATH, encoding='utf-8') as fh:
            cls.pv = json.load(fh)
        with open(os.path.join(ROOT, 'artifacts', 'metrics.json'), encoding='utf-8') as fh:
            cls.metrics = json.load(fh)
        with open(os.path.join(ROOT, 'artifacts', 'model_metadata.json'),
                  encoding='utf-8') as fh:
            cls.meta = json.load(fh)

    def test_contract_content_hash_and_schema(self):
        with open(os.path.join(ROOT, 'schemas', 'feature_contract.json'),
                  encoding='utf-8') as fh:
            schema = json.load(fh)
        Draft202012Validator(schema, format_checker=FormatChecker()).validate(self.contract)
        self.assertEqual(self.contract['content_hash'], ft.canonical_contract_hash(self.contract))
        self.assertEqual(len(self.contract['features']), 24)

    def test_parity_vector_features_match_python(self):
        x = ft.extract_features(self.pv['raw_input'], self.contract)
        self.assertEqual(list(x), [float(v) for v in self.pv['expected_features']['values']])
        self.assertEqual(self.pv['expected_features']['order'],
                         [f['name'] for f in self.contract['features']])
        self.assertEqual(self.pv['model_hash_status'], 'PINNED')
        self.assertNotIn(self.pv['model_hash'], (None, ''))
        self.assertEqual(self.pv['expected_output']['python']['status'], 'PINNED')
        self.assertEqual(self.pv['expected_output']['js']['status'], 'PINNED')

    def test_model_metadata_schema_and_hash(self):
        with open(os.path.join(ROOT, 'schemas', 'model_metadata.json'),
                  encoding='utf-8') as fh:
            schema = json.load(fh)
        Draft202012Validator(schema, format_checker=FormatChecker()).validate(self.meta)
        artifact = os.path.join(ROOT, self.meta['artifact']['path'])
        self.assertTrue(os.path.exists(artifact))
        sha = 'sha256:' + ex.sha256_file(artifact)
        self.assertEqual(self.meta['model_hash'], sha)
        self.assertEqual(self.meta['artifact']['sha256'], sha)
        self.assertEqual(self.meta['artifact']['compressed_bytes'], ex.gzip9_bytes(artifact))
        self.assertEqual(self.meta['feature_contract_version'],
                         self.contract['feature_contract_version'])
        self.assertEqual(self.meta['feature_contract_hash'], self.contract['content_hash'])
        for name in ('model_metadata_m3.json',):
            p = os.path.join(ROOT, 'artifacts', name)
            if os.path.exists(p):
                with open(p, encoding='utf-8') as fh:
                    Draft202012Validator(schema, format_checker=FormatChecker()).validate(json.load(fh))

    def test_byte_budgets(self):
        m1 = os.path.join(ROOT, self.meta['artifact']['path'])
        m3 = os.path.join(ROOT, 'artifacts', 'models', 'pawpilot-same-pet-verifier.json')
        self.assertLessEqual(ex.gzip9_bytes(m1), 180000)
        self.assertLessEqual(ex.gzip9_bytes(m3), 8000)
        total = ex.gzip9_bytes(m1) + ex.gzip9_bytes(m3)
        m2 = os.path.join(ROOT, 'artifacts', 'models', 'pawpilot-photo-ranker.json')
        if os.path.exists(m2):
            total += ex.gzip9_bytes(m2)
        self.assertLessEqual(total, 256000)

    def test_python_node_parity(self):
        proc = subprocess.run(
            [sys.executable, os.path.join(ROOT, 'src', 'verify_parity.py')],
            cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('parity OK', proc.stdout)
        self.assertIn('<= 0.0001', proc.stdout)

    def test_export_check_cli(self):
        proc = subprocess.run(
            [sys.executable, os.path.join(ROOT, 'src', 'export_model.py'), '--check'],
            cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('TOTAL gzip-9 bundle', proc.stdout)

    def test_frozen_folds_unchanged(self):
        import csv
        import tempfile
        with open(os.path.join(ROOT, 'artifacts', 'folds_manifest.json'),
                  encoding='utf-8') as fh:
            manifest = json.load(fh)
        expected = {
            'adoption': '7f9036f90d0ee31c6142f754835448b222b09d99e4935c0e4ddb9458107f511b',
            'pawpularity': '6cb00edf3fae324c5e622d0ba73c9b1024fa5caecbb150f3e48c998175f76ba6',
        }
        # The fold CSVs are generated fixtures and intentionally gitignored;
        # regenerate them in a temp dir when validating a clean clone.
        with tempfile.TemporaryDirectory() as td:
            base = os.path.join(ROOT, 'artifacts')
            if not all(os.path.exists(os.path.join(base, f)) for f in
                       ('folds_adoption.csv', 'folds_pawpularity.csv')):
                for cmd in ([sys.executable, '-W', 'error',
                             os.path.join(ROOT, 'scripts', 'data_audit.py'),
                             '--fixture', '--seed', '42', '--out', td],
                            [sys.executable, '-W', 'error',
                             os.path.join(ROOT, 'scripts', 'splits.py'),
                             '--fixture', '--seed', '42', '--out', td]):
                    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
                    self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                base = td
            for key, fname in (('adoption', 'folds_adoption.csv'),
                               ('pawpularity', 'folds_pawpularity.csv')):
                path = os.path.join(base, fname)
                actual = ft.hash_file(path)
                self.assertEqual(actual, manifest['files'][key]['sha256'])
                self.assertEqual(actual, expected[key])
                with open(path, newline='', encoding='utf-8') as fh:
                    rows = list(csv.DictReader(fh))
                self.assertTrue(rows)

    def test_metrics_provenance_and_commands(self):
        self.assertEqual(self.metrics['provenance'], 'FIXTURE_SYNTHETIC')
        self.assertEqual(self.metrics['real_dataset_status'], 'PENDING_DATASET')
        cmds = self.metrics['commands_for_real_dataset']
        self.assertTrue(any('scripts/data_audit.py --dataset-root datasets' in c for c in cmds))
        self.assertTrue(any('scripts/splits.py --dataset-root datasets' in c for c in cmds))
        self.assertTrue(any('src/train.py --dataset-root datasets' in c for c in cmds))
        self.assertIn('m1', self.metrics)
        self.assertIn('m2', self.metrics)
        self.assertIn('m3', self.metrics)
        self.assertIn('m4', self.metrics)

    def test_m4_rules_contract_and_telemetry_schema(self):
        base = {
            'photo_dhash': '0f1e2d3c4b5a6978',
            'dhash_hamming_to_ref': 20,
            'same_pet_score': 0.9,
            'nonce_reused': False,
            'dwell_ms_bucket': 'gt_30s',
            'tap_count_bucket': '4_10',
            'pointer_entropy': 'medium',
            'claim_velocity_24h_bucket': '0_1',
            'session_rate_bucket': 'normal',
        }
        verdict, hits = ev.evaluate_abuse_rules(base)
        self.assertEqual(verdict, 'ALLOW')
        self.assertEqual(hits, [])
        replay = dict(base, nonce_reused=True)
        verdict, hits = ev.evaluate_abuse_rules(replay)
        self.assertEqual(verdict, 'BLOCK')
        self.assertIn('nonce_reused', hits)
        recycled = dict(base, dhash_hamming_to_ref=6)
        verdict, hits = ev.evaluate_abuse_rules(recycled)
        self.assertEqual(verdict, 'BLOCK')
        self.assertIn('dhash_near_duplicate', hits)
        with open(os.path.join(ROOT, 'schemas', 'antibot_telemetry.json'),
                  encoding='utf-8') as fh:
            schema = json.load(fh)
        validator = Draft202012Validator(schema, format_checker=FormatChecker())
        tele = ev.build_telemetry(base, index=0)
        validator.validate(tele)
        for hit in ('nonce_reused', 'dhash_near_duplicate', 'same_pet_below_threshold',
                    'rate_limit_exceeded', 'dwell_too_short', 'claim_velocity'):
            self.assertIn(hit, ev.RULE_HIT_ORDER)
        # stress test is labelled synthetic, never field performance
        self.assertEqual(self.metrics['m4']['provenance'],
                         'SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE')
        self.assertEqual(self.metrics['m4']['schema_validation']['failed'], 0)
        self.assertGreater(self.metrics['m4']['schema_validation']['checked'], 0)

    def test_metadata_metrics_match_fixture_run(self):
        # metadata carries real fixture-run OOF numbers, consistent with metrics.json
        self.assertEqual(self.meta['training_data']['source'], 'synthetic')
        self.assertAlmostEqual(self.meta['metrics']['mae_rm'],
                               self.metrics['m1']['metrics']['mae_rm'], places=9)
        self.assertAlmostEqual(self.meta['metrics']['qwk'],
                               self.metrics['m1']['metrics']['qwk_in_fold_thresholds'], places=9)
        self.assertAlmostEqual(self.meta['metrics']['roc_auc'],
                               self.metrics['m1']['metrics']['roc_auc_long_stay'], places=9)


if __name__ == '__main__':
    unittest.main(verbosity=2)
