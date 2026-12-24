#!/usr/bin/env python3
"""Export compact JSON-GBDT artifacts, evaluate them in Python, and build
schema-validated model metadata (Task 5, ADR-002).

No ONNX runtime is required: the model is plain JSON evaluated by
src/pawpilot_eval.js (and by the Python evaluator below for OOF metrics).
"""
import argparse
import datetime
import hashlib
import json
import os
import subprocess
import sys

from jsonschema import Draft202012Validator

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC_DIR = os.path.dirname(os.path.abspath(__file__))
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)
from contract_eval import predict_m1, sha256_file  # noqa: E402,F401

SCHEMA_DIR = os.path.join(ROOT, 'schemas')
MODEL_SCHEMA_PATH = os.path.join(SCHEMA_DIR, 'model_metadata.json')
PAYLOAD_BUDGET_BYTES = 256000
PINNED_TIMESTAMP = '2026-12-23T22:40:00Z'


def _round_sig(x):
    y = float(format(float(x), '.9g'))
    return 0.0 if y == 0.0 else y


def convert_tree(tree_structure):
    """LightGBM tree_structure -> [feature, threshold, left, right, leaf] arrays."""
    f, t, l, r, v = [], [], [], [], []

    def walk(node):
        idx = len(f)
        if 'leaf_value' in node:
            f.append(-1)
            t.append(0.0)
            l.append(-1)
            r.append(-1)
            v.append(_round_sig(node['leaf_value']))
            return idx
        f.append(int(node['split_feature']))
        t.append(_round_sig(node['threshold']))
        l.append(-1)
        r.append(-1)
        v.append(0.0)
        l[idx] = walk(node['left_child'])
        r[idx] = walk(node['right_child'])
        return idx

    walk(tree_structure)
    return [f, t, l, r, v]


def booster_to_tree_groups(booster):
    dump = booster.dump_model()
    ncls = int(dump.get('num_tree_per_iteration', 1))
    groups = [[] for _ in range(ncls)]
    for i, info in enumerate(dump['tree_info']):
        groups[i % ncls].append(convert_tree(info['tree_structure']))
    return groups


def build_m1_artifact(ordinal_booster, long_booster, contract, seed, temperature,
                      platt_a, platt_b, conformal, class_thresholds=None,
                      daily_cost_rm=6.0):
    names = [f['name'] for f in contract['features']]
    return {
        'model_id': 'pawpilot-care-cost-m1',
        'format': 'json-gbdt',
        'schema_version': '1.0.0',
        'feature_contract_version': contract['feature_contract_version'],
        'feature_contract_hash': contract['content_hash'],
        'feature_order': names,
        'quantity_feature_index': names.index('quantity'),
        'seed': int(seed),
        'days': [0.5, 4.0, 19.0, 60.0, 150.0],
        'daily_cost_rm': float(daily_cost_rm),
        'ordinal': {
            'n_classes': 5,
            'temperature': _round_sig(temperature),
            'trees': booster_to_tree_groups(ordinal_booster),
        },
        'long_stay': {
            'platt_a': _round_sig(platt_a),
            'platt_b': _round_sig(platt_b),
            'trees': booster_to_tree_groups(long_booster)[0],
        },
        'conformal': {k: _round_sig(v) for k, v in conformal.items()},
        'class_thresholds': [_round_sig(x) for x in (class_thresholds or [0.5, 1.5, 2.5, 3.5])],
    }


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def gzip9_bytes(path):
    proc = subprocess.run(['gzip', '-9', '-c', path], capture_output=True, check=True)
    return len(proc.stdout)


def write_json(path, obj, compact=False, sort_keys=True):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as fh:
        if compact:
            json.dump(obj, fh, separators=(',', ':'), sort_keys=sort_keys, allow_nan=False)
        else:
            json.dump(obj, fh, indent=2, sort_keys=sort_keys, allow_nan=False)
            fh.write('\n')


def pinned_timestamp():
    epoch = os.environ.get('SOURCE_DATE_EPOCH')
    if epoch:
        dt = datetime.datetime.fromtimestamp(int(epoch), datetime.timezone.utc)
        return dt.strftime('%Y-%m-%dT%H:%M:%SZ')
    return PINNED_TIMESTAMP


def validate_metadata(meta):
    with open(MODEL_SCHEMA_PATH, encoding='utf-8') as fh:
        schema = json.load(fh)
    errors = sorted(Draft202012Validator(schema).iter_errors(meta), key=lambda e: list(e.path))
    if errors:
        raise ValueError('model metadata schema errors: ' + '; '.join(e.message for e in errors))
    return meta


def build_metadata(model_id, artifact_path, rel_path, contract, head, target_name, unit,
                   definition, source, rows, dataset_sha256, license_note, metrics,
                   latency_ms, status='trained', execution='browser-js-gbdt',
                   artifact_format='json-gbdt', created_at=None):
    meta = {
        'schema_version': '1.0.0',
        'model_id': model_id,
        'model_hash': 'sha256:' + sha256_file(artifact_path),
        'feature_contract_version': contract['feature_contract_version'],
        'feature_contract_hash': contract['content_hash'],
        'created_at': created_at or pinned_timestamp(),
        'status': status,
        'artifact': {
            'format': artifact_format,
            'path': rel_path,
            'uncompressed_bytes': os.path.getsize(artifact_path),
            'compressed_bytes': gzip9_bytes(artifact_path),
            'compression': 'gzip-9',
            'sha256': 'sha256:' + sha256_file(artifact_path),
        },
        'target': {
            'head': head,
            'name': target_name,
            'unit': unit,
            'definition': definition,
        },
        'training_data': {
            'source': source,
            'rows': rows,
            'contains_raw_rows': False,
            'license_note': license_note,
            'dataset_sha256': dataset_sha256,
        },
        'metrics': metrics,
        'runtime': {
            'execution': execution,
            'network_required': False,
            'measured_latency_ms': latency_ms,
            'payload_budget_bytes': PAYLOAD_BUDGET_BYTES,
        },
        'license': {'code': 'MIT', 'weights': 'MIT'},
    }
    return validate_metadata(meta)



def check_artifacts(out_dir='artifacts'):
    """CLI --check: validate metadata files and byte budgets."""
    models_dir = os.path.join(out_dir, 'models')
    meta_paths = [os.path.join(out_dir, 'model_metadata.json')]
    for name in ('model_metadata_m2.json', 'model_metadata_m3.json'):
        p = os.path.join(out_dir, name)
        if os.path.exists(p):
            meta_paths.append(p)
    total_gz = 0
    ok = True
    for mp in meta_paths:
        if not os.path.exists(mp):
            print(f'MISSING {mp}')
            ok = False
            continue
        with open(mp, encoding='utf-8') as fh:
            meta = json.load(fh)
        validate_metadata(meta)
        ap = os.path.join(ROOT, meta['artifact']['path'])
        actual_gz = gzip9_bytes(ap)
        actual_sha = 'sha256:' + sha256_file(ap)
        assert actual_gz == meta['artifact']['compressed_bytes'], (mp, actual_gz, meta['artifact']['compressed_bytes'])
        assert actual_sha == meta['artifact']['sha256'] == meta['model_hash'], (mp, actual_sha)
        total_gz += actual_gz
        print(f"metadata OK: {meta['model_id']} path={meta['artifact']['path']} "
              f"gz9={actual_gz} B sha256={actual_sha}")
    big = os.path.join(models_dir, 'pawpilot-care-cost-m1.json')
    if os.path.exists(big):
        gz = gzip9_bytes(big)
        assert gz <= 180000, f'M1 artifact {gz} B > 180000 B'
    m3 = os.path.join(models_dir, 'pawpilot-same-pet-verifier.json')
    if os.path.exists(m3):
        assert gzip9_bytes(m3) <= 8000, 'M3 artifact > 8000 B'
    assert total_gz <= PAYLOAD_BUDGET_BYTES, f'total gzip {total_gz} B > {PAYLOAD_BUDGET_BYTES} B'
    print(f'TOTAL gzip-9 bundle: {total_gz} B (budget {PAYLOAD_BUDGET_BYTES} B) OK')
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser(description='Validate/inspect exported model artifacts.')
    ap.add_argument('--check', action='store_true', help='validate metadata and gzip budgets')
    ap.add_argument('--out', default='artifacts')
    args = ap.parse_args()
    if args.check:
        return check_artifacts(args.out)
    ap.print_help()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
