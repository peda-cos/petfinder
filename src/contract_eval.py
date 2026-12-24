#!/usr/bin/env python3
"""Stdlib-only contract feature extraction + JSON-GBDT evaluator.

Shared by src/features.py, src/export_model.py and src/verify_parity.py so the
parity gate can run under the system python3 (no numpy/jsonschema needed).
"""
import hashlib
import json
import math
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONTRACT_PATH = os.path.join(ROOT, 'schemas', 'examples', 'feature_contract.valid.json')
PARITY_VECTOR_PATH = os.path.join(ROOT, 'schemas', 'parity_vector.json')


def canonical_contract_hash(doc):
    canon = json.dumps(
        {k: doc[k] for k in ('feature_contract_version', 'preprocessing', 'features')},
        sort_keys=True, separators=(',', ':')).encode()
    return 'sha256:' + hashlib.sha256(canon).hexdigest()


def load_contract(path=None):
    with open(path or CONTRACT_PATH, encoding='utf-8') as fh:
        doc = json.load(fh)
    actual = canonical_contract_hash(doc)
    if doc.get('content_hash') != actual:
        raise ValueError(f'feature contract content_hash mismatch: {doc.get("content_hash")} != {actual}')
    return doc


def _is_missing(v):
    if v is None:
        return True
    if isinstance(v, float) and math.isnan(v):
        return True
    if isinstance(v, str) and v.strip() == '':
        return True
    return False


def _clean_value(value, defn):
    """Return (clean_value, status) where status is ok|missing|out_of_range|invalid."""
    if _is_missing(value):
        return None, 'missing'
    typ = defn['type']
    if typ == 'string-enum':
        if not isinstance(value, str):
            return None, 'invalid'
        v = value.strip().lower()
        if v not in defn['enum_map']:
            return None, 'invalid'
        return v, 'ok'
    if isinstance(value, bool):
        value = int(value)
    try:
        num = float(value)
    except (TypeError, ValueError, OverflowError):
        return None, 'invalid'
    if not math.isfinite(num):
        return None, 'invalid'
    if typ == 'integer':
        if not num.is_integer():
            return None, 'invalid'
        num = int(num)
    rng = defn.get('range')
    if rng is not None and (num < rng['min'] or num > rng['max']):
        return None, 'out_of_range'
    return num, 'ok'


def clean_inputs(raw, contract):
    cleaned = {}
    status = {}
    for defn in contract['input_fields']:
        name = defn['name']
        val, st = _clean_value(raw.get(name), defn)
        cleaned[name] = val
        status[name] = st
    return cleaned, status


def extract_features(raw, contract=None):
    """Raw input dict -> 24 float64 features (plain Python floats) in contract order."""
    contract = contract or load_contract()
    cleaned, _ = clean_inputs(raw, contract)
    by_input = {d['name']: d for d in contract['input_fields']}
    out = []
    for feat in contract['features']:
        src = feat['source']
        val = cleaned.get(src)
        tf = feat['transform']
        if val is None:
            x = float(feat['missing_fill'])
        elif tf == 'label_map':
            x = float(by_input[src]['enum_map'][val])
        elif tf == 'identity':
            x = float(val)
        elif tf == 'eq_zero':
            x = 1.0 if float(val) == 0.0 else 0.0
        elif tf == 'neq_zero':
            x = 1.0 if float(val) != 0.0 else 0.0
        elif tf == 'gt_zero':
            x = 1.0 if float(val) > 0.0 else 0.0
        elif tf == 'computed':
            raise ValueError(f'unsupported computed transform for {feat["name"]}')
        else:
            raise ValueError(f'unknown transform {tf}')
        out.append(float(x))
    return out


def eval_tree(tree, x):
    f, t, l, r, v = tree
    i = 0
    while l[i] >= 0:
        i = l[i] if x[f[i]] <= t[i] else r[i]
    return v[i]


def predict_m1(model, x):
    """Python twin of src/pawpilot_eval.js; x is the 24-feature float64 list."""
    x = [float(v) for v in x]
    ord_cfg = model['ordinal']
    temp = float(ord_cfg.get('temperature', 1.0)) or 1.0
    raw = []
    for trees in ord_cfg['trees']:
        s = 0.0
        for tr in trees:
            s += eval_tree(tr, x)
        raw.append(s / temp)
    m = max(raw)
    exps = [math.exp(v - m) for v in raw]
    z = sum(exps)
    probs = [v / z for v in exps]
    ls = model['long_stay']
    raw_ls = 0.0
    for tr in ls['trees']:
        raw_ls += eval_tree(tr, x)
    zls = float(ls['platt_a']) * raw_ls + float(ls['platt_b'])
    if zls >= 0:
        p_long = 1.0 / (1.0 + math.exp(-zls))
    else:
        ez = math.exp(zls)
        p_long = ez / (1.0 + ez)
    days = model['days']
    daily = float(model['daily_cost_rm'])
    qty = x[int(model['quantity_feature_index'])]
    if not math.isfinite(qty) or qty <= 0:
        qty = 1.0
    expected_days = sum(p * d for p, d in zip(probs, days))
    cum = 0.0
    p10 = days[-1]
    p90 = days[-1]
    got10 = got90 = False
    for p, d in zip(probs, days):
        cum += p
        if not got10 and cum >= 0.10:
            p10 = d
            got10 = True
        if not got90 and cum >= 0.90:
            p90 = d
            got90 = True
    return {
        'expected_care_cost_rm': expected_days * daily * qty,
        'band_p10_rm': float(p10) * daily * qty,
        'band_p90_rm': float(p90) * daily * qty,
        'long_stay_probability': p_long,
        'ordinal_probs': [float(p) for p in probs],
    }


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()
