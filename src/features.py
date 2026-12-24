#!/usr/bin/env python3
"""Contract-driven feature extraction and deterministic image features (Task 5).

The 24 features and their order/transforms live in the feature contract
instance (schemas/examples/feature_contract.valid.json, pinned by
schemas/feature_contract.json). Python and the browser JS evaluator both read
the same contract; missing/out-of-range/null inputs fall back to missing_fill.
"""
import hashlib
import json
import math
import os
import sys

import numpy as np
import pandas as pd
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(ROOT, 'scripts')
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from data_audit import locate_datasets, resolve_ci  # noqa: E402

SRC_DIR = os.path.dirname(os.path.abspath(__file__))
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)
from contract_eval import (PARITY_VECTOR_PATH, canonical_contract_hash,  # noqa: E402,F401
                           clean_inputs, load_contract)
from contract_eval import extract_features as _extract_features_py  # noqa: E402

CONTRACT_PATH = os.path.join(ROOT, 'schemas', 'examples', 'feature_contract.valid.json')
CONTRACT_SCHEMA_PATH = os.path.join(ROOT, 'schemas', 'feature_contract.json')

SPECIES_BY_TYPE = {1: 'dog', 2: 'cat'}
GENDER_BY_CODE = {1: 'male', 2: 'female', 3: 'mixed'}
MATURITY_BY_CODE = {1: 'small', 2: 'medium', 3: 'large', 4: 'extra_large'}
FUR_BY_CODE = {1: 'short', 2: 'medium', 3: 'long'}
YESNO_BY_CODE = {1: 'yes', 2: 'no', 3: 'not_sure'}
HEALTH_BY_CODE = {0: 'healthy', 1: 'minor_injury', 2: 'serious_injury', 3: 'unknown'}

IMAGE_FEATURE_NAMES = [
    'width', 'height', 'aspect_ratio', 'brightness_mean', 'brightness_std',
    'contrast_p95_p5', 'sharpness', 'dark_fraction', 'bright_fraction',
    'center_brightness', 'edge_brightness', 'center_edge_ratio',
    'saturation_mean', 'colorfulness', 'dhash_popcount',
]
DARK_LUMA_THRESHOLD = 60.0      # 0..255 mean luma; deterministic photo coach rule
BLURRY_SHARPNESS_THRESHOLD = 10.0  # mean |gradient| of luma; deterministic rule
MAX_EDGE_PX = 256


def extract_features(raw, contract=None):
    """Raw input dict -> 24 float64 features in contract order."""
    return np.asarray(_extract_features_py(raw, contract or load_contract()), dtype=np.float64)


def extract_matrix(raws, contract=None):
    contract = contract or load_contract()
    X = np.empty((len(raws), len(contract['features'])), dtype=np.float64)
    diag = {'missing': {}, 'out_of_range': {}, 'invalid': {}, 'rows_with_any_invalid': 0}
    for i, raw in enumerate(raws):
        X[i, :] = np.asarray(_extract_features_py(raw, contract), dtype=np.float64)
        _, status = clean_inputs(raw, contract)
        any_bad = False
        for name, st in status.items():
            if st == 'ok':
                continue
            any_bad = True
            diag[st][name] = diag[st].get(name, 0) + 1
        if any_bad:
            diag['rows_with_any_invalid'] += 1
    return X, diag


def _num_or_none(v):
    if v is None or pd.isna(v):
        return None
    return v


def adoption_row_to_raw(row):
    """Map an Adoption Prediction CSV row to the contract input field names."""
    desc = row.get('Description')
    if desc is None or (isinstance(desc, float) and math.isnan(desc)) or pd.isna(desc):
        desc_len = None
    else:
        desc_len = len(str(desc).strip())
    return {
        'species': SPECIES_BY_TYPE.get(_num_or_none(row.get('Type'))),
        'age_months': _num_or_none(row.get('Age')),
        'breed_1_id': _num_or_none(row.get('Breed1')),
        'breed_2_id': _num_or_none(row.get('Breed2')),
        'gender': GENDER_BY_CODE.get(_num_or_none(row.get('Gender'))),
        'color_1_id': _num_or_none(row.get('Color1')),
        'color_2_id': _num_or_none(row.get('Color2')),
        'color_3_id': _num_or_none(row.get('Color3')),
        'maturity_size': MATURITY_BY_CODE.get(_num_or_none(row.get('MaturitySize'))),
        'fur_length': FUR_BY_CODE.get(_num_or_none(row.get('FurLength'))),
        'vaccinated': YESNO_BY_CODE.get(_num_or_none(row.get('Vaccinated'))),
        'dewormed': YESNO_BY_CODE.get(_num_or_none(row.get('Dewormed'))),
        'sterilised': YESNO_BY_CODE.get(_num_or_none(row.get('Sterilized'))),
        'health': HEALTH_BY_CODE.get(_num_or_none(row.get('Health'))),
        'quantity': _num_or_none(row.get('Quantity')),
        'fee_rm': _num_or_none(row.get('Fee')),
        'state_id': _num_or_none(row.get('State')),
        'photo_amt': _num_or_none(row.get('PhotoAmt')),
        'video_amt': _num_or_none(row.get('VideoAmt')),
        'description_len': desc_len,
    }


def resolve_dataset_roots(dataset_root, fixture, out_dir):
    if fixture:
        audit_path = os.path.join(out_dir, 'data_audit_summary.json')
        with open(audit_path, encoding='utf-8') as fh:
            audit = json.load(fh)
        root = os.path.join(out_dir, audit['meta']['fixture_dataset_dir'])
    else:
        root = os.path.abspath(dataset_root)
    roots = locate_datasets(root)
    if not roots.get('adoption') or not roots.get('pawpularity'):
        raise SystemExit(f'could not locate both datasets under {root}')
    return roots


def load_adoption(dataset_root, fixture, out_dir, contract=None):
    contract = contract or load_contract()
    roots = resolve_dataset_roots(dataset_root, fixture, out_dir)
    train_csv, _ = resolve_ci(roots['adoption'], ['train.csv'])
    test_csv, _ = resolve_ci(roots['adoption'], ['test.csv'])
    if not train_csv:
        raise SystemExit('adoption train.csv not found')
    train = pd.read_csv(train_csv)
    test = pd.read_csv(test_csv) if test_csv else pd.DataFrame()
    folds_path = os.path.join(out_dir, 'folds_adoption.csv')
    folds = pd.read_csv(folds_path, dtype={'PetID': str, 'RescuerID': str})
    train['PetID'] = train['PetID'].astype(str)
    merged = train.merge(folds[['PetID', 'fold', 'fold_stratified']], on='PetID', how='left', validate='one_to_one')
    if merged[['fold', 'fold_stratified']].isna().any().any():
        raise SystemExit('adoption folds missing for some train PetIDs')
    merged['fold'] = merged['fold'].astype(int)
    merged['fold_stratified'] = merged['fold_stratified'].astype(int)
    raws = [adoption_row_to_raw(r) for r in merged.to_dict('records')]
    X, diag = extract_matrix(raws, contract)
    return {
        'train': merged, 'test': test, 'raws': raws, 'X': X, 'diag': diag,
        'train_csv': train_csv, 'test_csv': test_csv, 'folds_path': folds_path,
        'roots': roots,
    }


def load_pawpularity(dataset_root, fixture, out_dir, contract=None):
    contract = contract or load_contract()
    roots = resolve_dataset_roots(dataset_root, fixture, out_dir)
    train_csv, _ = resolve_ci(roots['pawpularity'], ['train.csv'])
    if not train_csv:
        raise SystemExit('pawpularity train.csv not found')
    train = pd.read_csv(train_csv, dtype={'Id': str})
    folds_path = os.path.join(out_dir, 'folds_pawpularity.csv')
    folds = pd.read_csv(folds_path, dtype={'Id': str, 'cluster': str})
    merged = train.merge(folds[['Id', 'cluster', 'fold', 'fold_stratified']], on='Id',
                         how='left', validate='one_to_one')
    if merged[['fold', 'fold_stratified']].isna().any().any():
        raise SystemExit('pawpularity folds missing for some train Ids')
    merged['fold'] = merged['fold'].astype(int)
    merged['fold_stratified'] = merged['fold_stratified'].astype(int)
    image_dir = os.path.join(roots['pawpularity'], 'train')
    clusters_csv = os.path.join(out_dir, 'dhash_clusters.csv')
    return {
        'train': merged, 'train_csv': train_csv, 'folds_path': folds_path,
        'image_dir': image_dir, 'clusters_csv': clusters_csv, 'roots': roots,
    }


def _dhash_from_rgb(im):
    """Exact contract formula: 9x8 bilinear, sRGB luma 601, left<right, 64 bits."""
    rgb = im.convert('RGB').resize((9, 8), Image.Resampling.BILINEAR)
    arr = np.asarray(rgb, dtype=np.float64)
    luma = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
    bits = luma[:, 1:] > luma[:, :-1]
    val = 0
    for b in bits.reshape(64):
        val = (val << 1) | (1 if b else 0)
    return val


def image_canvas_features(path):
    """Deterministic, JS-reproducible canvas/photo diagnostics for one image."""
    with Image.open(path) as im:
        rgb = im.convert('RGB')
        width, height = rgb.size
        work = rgb.copy()
        work.thumbnail((MAX_EDGE_PX, MAX_EDGE_PX), Image.Resampling.BILINEAR)
        arr = np.asarray(work, dtype=np.float64)
        dhash = _dhash_from_rgb(rgb)
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    luma = 0.299 * r + 0.587 * g + 0.114 * b
    h, w = luma.shape
    gx = np.abs(np.diff(luma, axis=1)).mean() if w > 1 else 0.0
    gy = np.abs(np.diff(luma, axis=0)).mean() if h > 1 else 0.0
    sharpness = 0.5 * (gx + gy)
    p95, p5 = np.percentile(luma, [95, 5])
    cy0, cy1 = h // 4, max(h // 4 + 1, h - h // 4)
    cx0, cx1 = w // 4, max(w // 4 + 1, w - w // 4)
    center = float(luma[cy0:cy1, cx0:cx1].mean())
    mask = np.ones((h, w), dtype=bool)
    mask[cy0:cy1, cx0:cx1] = False
    edge = float(luma[mask].mean()) if mask.any() else float(luma.mean())
    sat = (np.max(arr, axis=-1) - np.min(arr, axis=-1)) / 255.0
    rg = r - g
    yb = 0.5 * (r + g) - b
    colorfulness = float(np.sqrt(np.var(rg) + np.var(yb)))
    feats = {
        'width': float(width),
        'height': float(height),
        'aspect_ratio': float(width) / float(height) if height else 0.0,
        'brightness_mean': float(luma.mean()),
        'brightness_std': float(luma.std()),
        'contrast_p95_p5': float(p95 - p5),
        'sharpness': float(sharpness),
        'dark_fraction': float((luma < DARK_LUMA_THRESHOLD).mean()),
        'bright_fraction': float((luma > 205.0).mean()),
        'center_brightness': center,
        'edge_brightness': edge,
        'center_edge_ratio': center / (edge + 1e-9),
        'saturation_mean': float(sat.mean()),
        'colorfulness': colorfulness,
        'dhash_popcount': float(bin(dhash).count('1')) / 64.0,
    }
    return feats, dhash


def extract_image_table(paths):
    """Return feature arrays, dhash uint64 array, canvas dict and unreadable list."""
    rows = []
    hashes = []
    records = []
    bad = []
    for p in paths:
        try:
            feats, h = image_canvas_features(p)
        except Exception as exc:  # unreadable image is data, not a crash
            bad.append({'path': os.path.basename(p), 'error': type(exc).__name__})
            feats = {k: 0.0 for k in IMAGE_FEATURE_NAMES}
            h = 0
        rows.append([feats[k] for k in IMAGE_FEATURE_NAMES])
        hashes.append(h)
        records.append({'path': p, 'dhash': h, **feats,
                        'is_dark': bool(feats['brightness_mean'] < DARK_LUMA_THRESHOLD),
                        'is_blurry': bool(feats['sharpness'] < BLURRY_SHARPNESS_THRESHOLD)})
    X = np.asarray(rows, dtype=np.float64) if rows else np.zeros((0, len(IMAGE_FEATURE_NAMES)))
    return X, np.asarray(hashes, dtype=np.uint64), records, bad


def list_images(directory):
    if not os.path.isdir(directory):
        return []
    out = []
    for name in sorted(os.listdir(directory)):
        if name.lower().endswith(('.jpg', '.jpeg')):
            out.append(os.path.join(directory, name))
    return out


def adoption_images(dataset_root, fixture, out_dir):
    roots = resolve_dataset_roots(dataset_root, fixture, out_dir)
    img_dir = os.path.join(roots['adoption'], 'train_images')
    paths = list_images(img_dir)
    X, hashes, records, bad = extract_image_table(paths)
    for rec in records:
        base = os.path.basename(rec['path'])
        rec['pet_id'] = base.rsplit('-', 1)[0] if '-' in base else base[:-4]
    return records, X, hashes, bad


def hash_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()

