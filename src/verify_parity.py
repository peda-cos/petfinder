#!/usr/bin/env python3
"""Python vs Node/JS parity gate (Task 5) — stdlib-only on the Python side.

Runs the Python feature extractor + JSON-GBDT evaluator against the browser
evaluator (src/pawpilot_eval.js) on schemas/parity_vector.json plus >100
deterministic edge-case inputs (nulls, empty text, out-of-range, boundaries,
dark/blur photo counts), requiring max_abs_diff <= 1e-4.

Works with system python3 (no numpy/jsonschema needed); requires Node.
"""
import argparse
import copy
import json
import math
import os
import random
import subprocess
import sys
import tempfile
import time

SRC_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SRC_DIR)
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)

from contract_eval import (PARITY_VECTOR_PATH, extract_features, load_contract,  # noqa: E402
                           predict_m1, sha256_file)

DEFAULT_MODEL = os.path.join(ROOT, 'artifacts', 'models', 'pawpilot-care-cost-m1.json')
CONTRACT_PATH = os.path.join(ROOT, 'schemas', 'examples', 'feature_contract.valid.json')
JS_EVAL = os.path.join(SRC_DIR, 'pawpilot_eval.js')
TOLERANCE = 1e-4


def make_samples(contract, parity_raw, seed=42, n_random=60):
    inputs = contract['input_fields']
    rng = random.Random(seed)
    samples = [copy.deepcopy(parity_raw)]
    samples.append({d['name']: None for d in inputs})
    samples.append({d['name']: '' for d in inputs})
    samples.append({})
    for d in inputs:
        s = copy.deepcopy(parity_raw)
        s.pop(d['name'], None)
        samples.append(s)
        for bad in (None, ''):
            s = copy.deepcopy(parity_raw)
            s[d['name']] = bad
            samples.append(s)
        if d['type'] == 'string-enum':
            s = copy.deepcopy(parity_raw)
            s[d['name']] = 'not_a_label'
            samples.append(s)
            for label in sorted(d['enum_map']):
                s = copy.deepcopy(parity_raw)
                s[d['name']] = label
                samples.append(s)
            s = copy.deepcopy(parity_raw)
            s[d['name']] = ' ' + sorted(d['enum_map'])[0].upper() + ' '
            samples.append(s)
        else:
            r = d['range']
            for bad in (r['min'] - 1, r['max'] + 1):
                s = copy.deepcopy(parity_raw)
                s[d['name']] = bad
                samples.append(s)
            for boundary in (r['min'], r['max']):
                s = copy.deepcopy(parity_raw)
                s[d['name']] = boundary
                samples.append(s)
            if d['type'] == 'integer':
                s = copy.deepcopy(parity_raw)
                s[d['name']] = r['min'] + 0.5
                samples.append(s)
    s = copy.deepcopy(parity_raw)
    s.update({'photo_amt': 0, 'video_amt': 0, 'description_len': 0})
    samples.append(s)
    for _ in range(n_random):
        s = {}
        for d in inputs:
            if rng.random() < 0.12:
                s[d['name']] = None
            elif d['type'] == 'string-enum':
                keys = sorted(d['enum_map'])
                s[d['name']] = keys[rng.randrange(len(keys))]
            elif d['type'] == 'integer':
                lo, hi = int(d['range']['min']), int(d['range']['max'])
                hi_eff = min(hi, lo + 500)
                s[d['name']] = rng.randint(lo, hi_eff)
            else:
                lo, hi = float(d['range']['min']), float(d['range']['max'])
                s[d['name']] = round(rng.uniform(lo, min(hi, 500.0)), 2)
        samples.append(s)
    return samples


def _max_diff(a, b):
    if isinstance(a, dict) and isinstance(b, dict):
        m = 0.0
        for k in a:
            if k not in b:
                raise AssertionError(f'missing key in JS output: {k}')
            m = max(m, _max_diff(a[k], b[k]))
        return m
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            raise AssertionError(f'list length mismatch: {len(a)} != {len(b)}')
        return max([_max_diff(x, y) for x, y in zip(a, b)] or [0.0])
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if not (math.isfinite(float(a)) and math.isfinite(float(b))):
            raise AssertionError(f'non-finite prediction: {a} vs {b}')
        return abs(float(a) - float(b))
    raise AssertionError(f'type mismatch: {type(a)} vs {type(b)}')


def run_js(model_path, contract_path, samples, iters=20):
    with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False, encoding='utf-8') as fh:
        json.dump(samples, fh)
        inp_path = fh.name
    try:
        cmd = ['node', JS_EVAL, '--model', model_path, '--contract', contract_path,
               '--inputs', inp_path, '--iters', str(iters)]
        proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f'node evaluator failed: {proc.stderr}')
        return json.loads(proc.stdout)
    finally:
        os.unlink(inp_path)


def run_parity(model_path=None, update=False, seed=42, n_random=60, write_out=None):
    model_path = os.path.abspath(model_path or DEFAULT_MODEL)
    contract = load_contract()
    with open(PARITY_VECTOR_PATH, encoding='utf-8') as fh:
        pv = json.load(fh)
    with open(model_path, encoding='utf-8') as fh:
        model = json.load(fh)
    if model['feature_contract_hash'] != contract['content_hash']:
        raise AssertionError('model feature_contract_hash != contract content_hash')
    if model['feature_order'] != [f['name'] for f in contract['features']]:
        raise AssertionError('model feature_order != contract feature order')
    golden_features = extract_features(pv['raw_input'], contract)
    expected = [float(v) for v in pv['expected_features']['values']]
    if golden_features != expected:
        raise AssertionError('Python feature extraction differs from parity_vector expected_features')
    if pv['expected_features']['order'] != [f['name'] for f in contract['features']]:
        raise AssertionError('parity_vector order != contract order')

    samples = make_samples(contract, pv['raw_input'], seed=seed, n_random=n_random)
    py_results = []
    t0 = time.perf_counter()
    for _ in range(10):
        py_results = []
        for raw in samples:
            x = extract_features(raw, contract)
            py_results.append({'features': x, 'prediction': predict_m1(model, x)})
    py_latency_ms = (time.perf_counter() - t0) * 1000.0 / (10 * len(samples))

    js_out = run_js(model_path, CONTRACT_PATH, samples)
    js_results = js_out['results']
    if len(js_results) != len(py_results):
        raise AssertionError('JS result count != Python result count')
    max_feat_diff = 0.0
    max_pred_diff = 0.0
    for py, js in zip(py_results, js_results):
        max_feat_diff = max(max_feat_diff, _max_diff(py['features'], js['features']))
        max_pred_diff = max(max_pred_diff, _max_diff(py['prediction'], js['prediction']))
    for r in py_results:
        p = r['prediction']
        probs = p['ordinal_probs']
        assert len(probs) == 5
        assert all(0.0 <= v <= 1.0 for v in probs)
        assert abs(sum(probs) - 1.0) <= 1e-9
        assert 0.0 <= p['long_stay_probability'] <= 1.0
        assert p['expected_care_cost_rm'] >= 0.0
        assert p['band_p10_rm'] <= p['band_p90_rm']
    if max_feat_diff > 0.0:
        raise AssertionError(f'feature parity mismatch: {max_feat_diff}')
    if max_pred_diff > TOLERANCE:
        raise AssertionError(f'prediction parity mismatch: {max_pred_diff} > {TOLERANCE}')

    py_golden = py_results[0]['prediction']
    js_golden = js_results[0]['prediction']
    node_version = subprocess.run(['node', '--version'], capture_output=True, text=True, check=True).stdout.strip()
    model_hash = 'sha256:' + sha256_file(model_path)
    summary = {
        'status': 'PINNED',
        'samples': len(samples),
        'max_abs_diff': max_pred_diff,
        'feature_max_abs_diff': max_feat_diff,
        'tolerance': TOLERANCE,
        'python_eval_mean_ms': round(py_latency_ms, 6),
        'node_eval_mean_ms': round(float(js_out['mean_eval_ms']), 6),
        'node_version': node_version,
        'model_path': os.path.relpath(model_path, ROOT),
        'model_hash': model_hash,
        'command': 'python3 src/verify_parity.py',
    }
    if update:
        pv['model_hash'] = model_hash
        pv['model_hash_status'] = 'PINNED'
        pv['expected_output']['python'] = {'status': 'PINNED', 'value': py_golden}
        pv['expected_output']['js'] = {'status': 'PINNED', 'value': js_golden}
        pv['parity_check'] = {k: v for k, v in summary.items()
                              if k not in ('python_eval_mean_ms', 'node_eval_mean_ms')}
        with open(PARITY_VECTOR_PATH, 'w', encoding='utf-8', newline='\n') as fh:
            json.dump(pv, fh, indent=2, ensure_ascii=False, allow_nan=False)
            fh.write('\n')
    else:
        if pv.get('model_hash_status') != 'PINNED' or pv.get('model_hash') != model_hash:
            raise AssertionError('parity_vector model_hash not pinned to current model; run with --update')
        if pv['expected_output']['python']['status'] != 'PINNED' or pv['expected_output']['js']['status'] != 'PINNED':
            raise AssertionError('parity_vector outputs not PINNED')
        stored_diff = max(
            _max_diff(pv['expected_output']['python']['value'], py_golden),
            _max_diff(pv['expected_output']['js']['value'], js_golden),
        )
        if stored_diff > 1e-9:
            raise AssertionError(f'stored parity vector differs by {stored_diff}')
        summary['stored_parity_diff'] = stored_diff
    if write_out:
        with open(write_out, 'w', encoding='utf-8', newline='\n') as fh:
            json.dump(summary, fh, indent=2, sort_keys=True)
            fh.write('\n')
    return summary, py_golden, js_golden


def main():
    ap = argparse.ArgumentParser(description='Python vs JS parity gate.')
    ap.add_argument('--model', default=DEFAULT_MODEL)
    ap.add_argument('--update', action='store_true', help='pin schemas/parity_vector.json to this model')
    ap.add_argument('--seed', type=int, default=42)
    ap.add_argument('--out', default=None, help='optional JSON result path')
    args = ap.parse_args()
    summary, _, _ = run_parity(args.model, update=args.update, seed=args.seed, write_out=args.out)
    print(f"parity OK: samples={summary['samples']} "
          f"max_abs_diff={summary['max_abs_diff']:.3e} "
          f"feature_max_abs_diff={summary['feature_max_abs_diff']:.3e} "
          f"<= {TOLERANCE}")
    print(f"  python_eval_mean_ms={summary['python_eval_mean_ms']} "
          f"node_eval_mean_ms={summary['node_eval_mean_ms']} "
          f"node={summary['node_version']} model_hash={summary['model_hash']}")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
