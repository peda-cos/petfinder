#!/usr/bin/env python3
"""Delivery-gate battery: contract, splits leakage, 100% economics split and CLI gates."""
import csv
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'src')
if SRC not in sys.path:
    sys.path.insert(0, SRC)

import features as ft  # noqa: E402


def run(cmd, cwd=ROOT):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)


class DeliveryGateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.contract = ft.load_contract()
        with open(os.path.join(ROOT, 'schemas', 'parity_vector.json'), encoding='utf-8') as fh:
            cls.parity = json.load(fh)

    def test_feature_contract_and_parity_features(self):
        x = ft.extract_features(self.parity['raw_input'], self.contract)
        self.assertEqual(len(x), 24)
        self.assertEqual(list(x), [float(v) for v in self.parity['expected_features']['values']])
        self.assertEqual(self.parity['expected_features']['order'],
                         [f['name'] for f in self.contract['features']])
        self.assertEqual(self.parity['model_hash_status'], 'PINNED')

    def test_splits_have_no_group_leakage(self):
        with tempfile.TemporaryDirectory() as td:
            for script in ('data_audit.py', 'splits.py'):
                proc = run([sys.executable, '-W', 'error',
                            os.path.join(ROOT, 'scripts', script),
                            '--fixture', '--seed', '42', '--out', td])
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            for fname, group_col in (('folds_adoption.csv', 'RescuerID'),
                                     ('folds_pawpularity.csv', 'cluster')):
                path = os.path.join(td, fname)
                with open(path, newline='', encoding='utf-8') as fh:
                    rows = list(csv.DictReader(fh))
                self.assertTrue(rows, fname)
                groups = {}
                for r in rows:
                    groups.setdefault(r[group_col], set()).add(r['fold'])
                spanning = {g: f for g, f in groups.items() if len(f) > 1}
                self.assertEqual(spanning, {}, f'{fname} groups span folds')
                self.assertEqual(len({r['fold'] for r in rows}), 5, fname)
                self.assertTrue(all(r['fold'] in {'0', '1', '2', '3', '4'} for r in rows))
                with open(path, 'rb') as fh:
                    digest = hashlib.sha256(fh.read()).hexdigest()
                if fname == 'folds_adoption.csv':
                    self.assertEqual(digest, '7f9036f90d0ee31c6142f754835448b222b09d99e4935c0e4ddb9458107f511b')
                else:
                    self.assertEqual(digest, '6cb00edf3fae324c5e622d0ba73c9b1024fa5caecbb150f3e48c998175f76ba6')

    def test_economics_split_sums_to_100pct(self):
        with open(os.path.join(ROOT, 'artifacts', 'unit_economics.json'), encoding='utf-8') as fh:
            doc = json.load(fh)
        for scenario, block in doc['split_gross'].items():
            with self.subTest(scenario=scenario):
                self.assertTrue(block['closes_100pct'])
                self.assertAlmostEqual(block['gross_pct_sum'], 100.0, places=6)
                self.assertAlmostEqual(block['recipient_pct_sum'], 100.0, places=6)
                parts = [block[k] for k in ('psp_fee_rm', 'reserve_rm', 'review_rm',
                                            'shelter_rm', 'individual_rescuer_rm', 'petfinder_rm')]
                self.assertAlmostEqual(sum(parts), block['gross_rm'], places=6)
                self.assertAlmostEqual(sum(block['pct_of_gross'].values()), 100.0, places=6)

    def test_check_schemas_gate(self):
        proc = run([sys.executable, '-W', 'error',
                    os.path.join(ROOT, 'scripts', 'check_schemas.py')])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('schema check OK: 6 schemas, 16 checks', proc.stdout)

    def test_check_audit_gate(self):
        proc = run([sys.executable, '-W', 'error',
                    os.path.join(ROOT, 'scripts', 'check_audit.py')])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('AUDIT GATE OK', proc.stdout)
        self.assertIn('RescuerID overlap=0', proc.stdout)
        self.assertIn('cluster overlap=0', proc.stdout)
        self.assertIn('git: no CSV/JPG/PNG/ZIP tracked or visible', proc.stdout)

    def test_verify_parity_gate(self):
        proc = run([sys.executable, '-W', 'error',
                    os.path.join(ROOT, 'src', 'verify_parity.py')])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('parity OK', proc.stdout)
        self.assertIn('<= 0.0001', proc.stdout)

    def test_economics_sim_check_economics_gate(self):
        proc = run([sys.executable, '-W', 'error',
                    os.path.join(ROOT, 'src', 'economics_sim.py'), '--check-economics'])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('matches', proc.stdout.lower())
        self.assertIn('OK', proc.stdout)

    def test_money_ledger_check_adr_gate(self):
        proc = run([sys.executable, '-W', 'error',
                    os.path.join(ROOT, 'scripts', 'money_ledger.py'), '--check-adr'])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('ADR cost tables match scripts/money_ledger.py --json: OK', proc.stdout)

    def test_readme_metrics_match_artifacts(self):
        with open(os.path.join(ROOT, 'artifacts', 'metrics.json'), encoding='utf-8') as fh:
            metrics = json.load(fh)
        with open(os.path.join(ROOT, 'README.md'), encoding='utf-8') as fh:
            readme = fh.read()
        m1 = metrics['m1']['metrics']
        checks = [
            ('FIXTURE_SYNTHETIC', 'FIXTURE_SYNTHETIC'),
            (f"RM{m1['mae_rm']:.2f}", 'RM549.55'),
            (f"{m1['qwk_in_fold_thresholds']:.4f}", '0.0122'),
            (f"{m1['roc_auc_long_stay']:.4f}", '0.4411'),
            (f"{metrics['parity']['max_abs_diff']:.3e}", '1.819e-12'),
            ('17,991', '17,991'),
        ]
        for needle, label in checks:
            self.assertIn(needle, readme, f'README missing {label} from artifacts/metrics.json')
        self.assertIn('## AI-assistance disclosure', readme)
        self.assertIn('MIT', readme)
        self.assertIn('CC BY 4.0', readme)
        with open(os.path.join(ROOT, 'wrangler.toml'), encoding='utf-8') as fh:
            project = re.search(r'^name\s*=\s*"([^"]+)"', fh.read(), re.M).group(1)
        self.assertNotIn('Not deployed yet', readme)
        self.assertIn(f'https://{project}.pages.dev', readme)
        for bad in ('/ho' + 'me/', '/Us' + 'ers/'):
            self.assertNotIn(bad, readme)

    def test_security_hygiene_gate(self):
        if not os.path.isdir(os.path.join(ROOT, 'dist')):
            proc = run(['node', os.path.join(ROOT, 'app', 'scripts', 'build.mjs')])
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        proc = run([sys.executable, '-W', 'error',
                    os.path.join(ROOT, 'scripts', 'security_audit.py')])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('SECURITY HYGIENE OK', proc.stdout)


if __name__ == '__main__':
    unittest.main(verbosity=2)
