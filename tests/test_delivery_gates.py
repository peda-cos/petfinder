#!/usr/bin/env python3
"""Delivery-gate battery: contract, splits leakage, 100% economics split and CLI gates."""
import csv
import hashlib
import importlib.util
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

from jsonschema import Draft202012Validator, FormatChecker

import features as ft  # noqa: E402


def run(cmd, cwd=ROOT):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)


def read_text(rel_path):
    with open(os.path.join(ROOT, rel_path), encoding='utf-8') as fh:
        return fh.read()


def count_browser_tests():
    text = read_text(os.path.join('app', 'tests', 'browser.test.mjs'))

    def array_len(name):
        m = re.search(rf'const {name} = \[(.*?)\n\];', text, re.S)
        return len(re.findall(r'\{\s*name:', m.group(1)))

    viewports = array_len('VIEWPORTS')
    routes = array_len('ROUTES')
    factors = []
    total = 0
    for line in text.splitlines():
        if line.startswith('for (const vp of VIEWPORTS)'):
            factors.append(viewports)
            continue
        if line.startswith('for (const routeDef of ROUTES)'):
            factors.append(routes)
            continue
        if line == '}':
            if factors:
                factors.pop()
            continue
        if re.match(r'\s*test\(', line):
            factor = 1
            for f in factors:
                factor *= f
            total += factor
    return total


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
        l_schema = json.loads(read_text('schemas/donation_ledger_event.json'))
        l_valid = json.loads(read_text('schemas/examples/donation_ledger_event.valid.json'))
        l_mut = json.loads(json.dumps(l_valid))
        l_mut['event_id'] = 'not-a-uuid'
        self.assertTrue(Draft202012Validator(l_schema).is_valid(l_mut))
        self.assertFalse(Draft202012Validator(l_schema, format_checker=FormatChecker()).is_valid(l_mut))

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

    def test_agents_md_paths_and_gate_outputs(self):
        agents = read_text('AGENTS.md')
        for heading in ('## Dev environment tips', '## Testing instructions', '## PR instructions'):
            self.assertIn(heading, agents)
        ci = read_text(os.path.join('.github', 'workflows', 'ci.yml'))
        for cmd in re.findall(r'^\s+run:\s*(.+)$', ci, re.M):
            self.assertIn(cmd.strip(), agents, f'AGENTS.md missing CI command: {cmd.strip()}')

        tokens = set()
        for span in re.findall(r'`([^`]+)`', agents):
            for raw in re.split(r'\s+', span):
                tok = raw.strip('`"\',;()')
                if not tok or any(c in tok for c in '<>*') or tok.startswith('-') or '://' in tok:
                    continue
                if re.fullmatch(r'\d+/\d+', tok):
                    continue
                if '/' in tok or tok == '.gitignore' or tok.endswith(
                        ('.py', '.mjs', '.js', '.json', '.yml', '.yaml', '.toml', '.md', '.sh', '.txt')):
                    tokens.add(tok)
        for tok in sorted(tokens):
            rel = tok.rstrip('.,;:')
            if os.path.exists(os.path.join(ROOT, rel)):
                continue
            if run(['git', 'check-ignore', '-q', rel]).returncode == 0:
                continue
            self.fail(f'AGENTS.md cites missing path: {rel}')
        for module in set(re.findall(r'\btests\.([a-z_][a-z0-9_]*)', agents)):
            self.assertTrue(os.path.isfile(os.path.join(ROOT, 'tests', module + '.py')),
                            f'AGENTS.md cites missing test module: {module}')

        metrics = json.loads(read_text(os.path.join('artifacts', 'metrics.json')))
        expected_outputs = (
            'parity OK', f"max_abs_diff={metrics['parity']['max_abs_diff']:.3e}", '<= 0.0001',
            'AUDIT GATE OK', 'economics check OK',
            'ADR cost tables match scripts/money_ledger.py --json: OK', 'SECURITY HYGIENE OK',
        )
        for expected in expected_outputs:
            self.assertIn(expected, agents)
        schema_files = [f for f in os.listdir(os.path.join(ROOT, 'schemas'))
                        if f.endswith('.json') and f != 'parity_vector.json']
        self.assertIn(f'schema check OK: {len(schema_files)} schemas, '
                      f'{2 * len(schema_files) + 4} checks', agents)
        contrast = run(['node', os.path.join(ROOT, 'app', 'scripts', 'check_contrast.mjs')])
        self.assertEqual(contrast.returncode, 0, contrast.stdout + contrast.stderr)
        pairs = re.search(r'CONTRAST/A11Y CHECK OK: (\d+) color pairs', contrast.stdout)
        self.assertIsNotNone(pairs, contrast.stdout)
        self.assertIn(f'{pairs.group(1)}/{pairs.group(1)}', agents)

        for name, count in (
            ('core', len(re.findall(
                r'^test\(', read_text(os.path.join('app', 'tests', 'core.test.mjs')), re.M))),
            ('headers', len(re.findall(
                r'^test\(', read_text(os.path.join('app', 'tests', 'headers.test.mjs')), re.M))),
            ('browser', count_browser_tests()),
        ):
            self.assertIn(f'→ {count} testes', agents, f'AGENTS.md {name} count mismatch')
        gates = len(re.findall(r'^\s+- name:', ci, re.M))
        self.assertIn(f'{gates} gates', agents)
        unittest_count = sum(
            len(re.findall(r'^\s+def test_', read_text(os.path.join('tests', f)), re.M))
            for f in os.listdir(os.path.join(ROOT, 'tests'))
            if f.startswith('test_') and f.endswith('.py'))
        self.assertIn(f'→ {unittest_count} testes unittest', agents)
        self.assertNotRegex(agents, r'https?://')

    def test_security_hygiene_gate(self):
        if not os.path.isdir(os.path.join(ROOT, 'dist')):
            proc = run(['node', os.path.join(ROOT, 'app', 'scripts', 'build.mjs')])
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        proc = run([sys.executable, '-W', 'error',
                    os.path.join(ROOT, 'scripts', 'security_audit.py')])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn('SECURITY HYGIENE OK', proc.stdout)
        sa_spec = importlib.util.spec_from_file_location(
            'security_audit_gate', os.path.join(ROOT, 'scripts', 'security_audit.py'))
        sa_mod = importlib.util.module_from_spec(sa_spec)
        sa_spec.loader.exec_module(sa_mod)
        stripe_s = 'sk' + '_live_' + 'A1b2' * 6
        aws_s = 'AK' + 'IA' + 'B' * 16
        pw_json = '{"pass' + 'word": "hunter2secret"}'
        pw_eq = 'pass' + 'word = "hunter2secret"'
        s_hits = []
        sa_mod.scan_text('t', ' '.join([stripe_s, aws_s, pw_json, pw_eq]), s_hits)
        s_pats = {x['pattern'] for x in s_hits}
        for expected_pat in ('stripe_secret_key', 'aws_access_key',
                             'json_secret_assignment', 'password_assignment'):
            self.assertIn(expected_pat, s_pats)
        for h in s_hits:
            self.assertLessEqual(len(h['match']), 13)
        self.assertFalse(any(stripe_s in json.dumps(x) for x in s_hits))
        s_neg = []
        sa_mod.scan_text('t', ' '.join(['x' + stripe_s, 'mypassword = "secret12345"',
                                       'myapi_key = "secret12345"']), s_neg)
        self.assertEqual(s_neg, [])
        with tempfile.TemporaryDirectory() as sa_td:
            sa_json = os.path.join(sa_td, 'nested', 'sec.json')
            sa_proc = run([sys.executable, '-W', 'error', 'scripts/security_audit.py',
                           '--json-out', sa_json])
            self.assertEqual(sa_proc.returncode, 0, sa_proc.stderr)
            with open(sa_json, encoding='utf-8') as sa_fh:
                self.assertIs(json.load(sa_fh)['ok'], True)


if __name__ == '__main__':
    unittest.main(verbosity=2)
