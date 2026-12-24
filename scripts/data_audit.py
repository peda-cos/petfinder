#!/usr/bin/env python3
"""Raw-data audit for PetFinder.my - AI Fur Good (Task 4).

Modes
-----
Fixture (no real dataset needed):
    python scripts/data_audit.py --fixture --seed 42 --out artifacts

Real datasets (three starter files per dataset, unzipped from Kaggle):
    python scripts/data_audit.py --dataset-root datasets --seed 42 --out artifacts

Nothing is estimated from memory: every number in artifacts/data_audit_summary.json is
computed from the CSVs/JPGs/JSONs on disk. In fixture mode every metric carries
provenance FIXTURE_SYNTHETIC and no metric is labelled REAL.

The six PENDING_DATASET fields use the names/definitions exported by
scripts/money_ledger.py (PENDING_DATASET_FIELDS) so the two scripts cannot drift.
"""
import argparse
import csv
import hashlib
import json
import math
import os
import re
import shutil
import sys
import time

import numpy as np
import pandas as pd
from PIL import Image

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SCRIPT_DIR)
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from money_ledger import PENDING_DATASET_FIELDS, dataset_stats  # noqa: E402

# Reference dataset inventory claims from the public competition data page.
CLAIMS = {
    'adoption_files': 163869,
    'pawpularity_files': 9923,
    'parent_files': 173794,
    'parent_file_sum': 173792,
    'adoption_train_rows': 14993,
    'adoption_test_rows': 3972,
    'adoption_rescuers_train': 5595,
    'adoption_dogs': 8132,
    'adoption_cats': 6861,
    'adoption_missing_names': 1265,
    'adoption_missing_descriptions': 13,
    'adoption_duplicate_petids': 0,
    'adoption_test_rescuers_in_train_pct': 0.0,
    'sentiment_jsons_found': 14442,
    'pawpularity_rows': 9912,
    'pawpularity_photos': 9912,
    'pawpularity_near_dup_pairs_le6': 82,
    'pawpularity_near_dup_images': 111,
}

ADOPTION_TRAIN_COLS = [
    'PetID', 'Type', 'Name', 'Age', 'Breed1', 'Breed2', 'Gender', 'Color1',
    'Color2', 'Color3', 'MaturitySize', 'FurLength', 'Vaccinated', 'Dewormed',
    'Sterilized', 'Health', 'Quantity', 'Fee', 'State', 'RescuerID', 'VideoAmt',
    'PhotoAmt', 'Description', 'AdoptionSpeed',
]
ADOPTION_TEST_COLS = [c for c in ADOPTION_TRAIN_COLS if c != 'AdoptionSpeed']
PAW_FLAGS = [
    'Subject Focus', 'Eyes', 'Face', 'Near', 'Action', 'Accessory', 'Group',
    'Collage', 'Human', 'Occlusion', 'Info', 'Blur',
]
PAW_TRAIN_COLS = ['Id'] + PAW_FLAGS + ['Pawpularity']
PAW_TEST_COLS = ['Id'] + PAW_FLAGS

# Contract ranges (schemas/examples/feature_contract.valid.json input_fields).
ADOPTION_RANGES = {
    'Age': (0, 255), 'Breed1': (0, 307), 'Breed2': (0, 307),
    'Gender': (1, 3), 'Color1': (0, 7), 'Color2': (0, 7), 'Color3': (0, 7),
    'MaturitySize': (0, 4), 'FurLength': (0, 3), 'Vaccinated': (1, 3),
    'Dewormed': (1, 3), 'Sterilized': (1, 3), 'Health': (0, 3),
    'Quantity': (1, 20), 'Fee': (0, 9999), 'State': (0, 14),
    'PhotoAmt': (0, 30), 'VideoAmt': (0, 10), 'AdoptionSpeed': (0, 4),
}
ADOPTION_INT_COLS = [
    'Type', 'Age', 'Breed1', 'Breed2', 'Gender', 'Color1', 'Color2', 'Color3',
    'MaturitySize', 'FurLength', 'Vaccinated', 'Dewormed', 'Sterilized',
    'Health', 'Quantity', 'Fee', 'State', 'VideoAmt', 'PhotoAmt', 'AdoptionSpeed',
]
PAW_FLAG_RANGE = (0, 1)
PAW_TARGET_RANGE = (1, 100)
DHASH_THRESHOLD = 6


# ----------------------------------------------------------------- helpers
def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def to_builtin(obj):
    if isinstance(obj, dict):
        return {str(k): to_builtin(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [to_builtin(v) for v in obj]
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating,)):
        return float(obj)
    if isinstance(obj, (np.bool_,)):
        return bool(obj)
    if isinstance(obj, float) and (math.isnan(obj) or math.isinf(obj)):
        return None
    return obj


def q_index(sorted_vals, p):
    """Same nearest-rank definition as money_ledger.dataset_stats."""
    if not sorted_vals:
        return None
    i = min(len(sorted_vals) - 1, int(p * (len(sorted_vals) - 1)))
    return sorted_vals[i]


def listdir_ci(directory):
    try:
        return sorted(os.listdir(directory))
    except OSError:
        return []


def resolve_ci(directory, target_names):
    """Case-insensitive file/dir resolution; returns all variants + chosen path."""
    entries = listdir_ci(directory)
    by_lower = {}
    for e in entries:
        by_lower.setdefault(e.casefold(), []).append(e)
    variants = []
    for t in target_names:
        variants.extend(by_lower.get(t.casefold(), []))
    if not variants:
        return None, []
    chosen = None
    for e in variants:
        if e == target_names[0]:
            chosen = os.path.join(directory, e)
            break
    if chosen is None:
        chosen = os.path.join(directory, sorted(variants)[0])
    return chosen, sorted(set(variants))


def sniff_csv_kind(path):
    try:
        with open(path, newline='', encoding='utf-8') as fh:
            header = next(csv.reader(fh))
    except Exception:
        return None
    if 'RescuerID' in header or 'PetID' in header:
        return 'adoption'
    if 'Pawpularity' in header or 'Id' in header:
        return 'pawpularity'
    return None


def locate_datasets(dataset_root):
    """Find the two dataset roots case-insensitively (sniffs train.csv headers)."""
    found = {'adoption': None, 'pawpularity': None}
    candidates = [dataset_root]
    if os.path.isdir(dataset_root):
        candidates += [os.path.join(dataset_root, e) for e in listdir_ci(dataset_root)
                       if os.path.isdir(os.path.join(dataset_root, e))]
    for cand in candidates:
        if not os.path.isdir(cand):
            continue
        train_csv, _ = resolve_ci(cand, ['train.csv'])
        if not train_csv:
            continue
        kind = sniff_csv_kind(train_csv)
        if kind and found[kind] is None:
            found[kind] = os.path.abspath(cand)
    return found


def read_raw_table(path):
    return pd.read_csv(path, dtype=str, keep_default_na=False)


def count_files_recursive(root):
    n = 0
    for _, dirs, files in os.walk(root):
        n += len(files)
    return n


def parse_float(v):
    try:
        s = str(v).strip()
        if s == '':
            return None
        return float(s)
    except (TypeError, ValueError):
        return None


def parse_int(v):
    x = parse_float(v)
    if x is None or x != int(x):
        return None
    return int(x)


# ----------------------------------------------------------- fixture data
def _pattern_image(pattern, scale=8):
    arr = np.kron(pattern, np.ones((scale, scale), dtype=np.float64))
    arr = np.clip(arr, 0, 255).astype(np.uint8)
    return np.stack([arr, arr, arr], axis=-1)


def _noise_image(rng, h=36, w=48):
    return rng.randint(0, 256, size=(h, w, 3), dtype=np.uint8)


def _save_jpg(path, arr):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.fromarray(arr).save(path, format='JPEG', quality=95)


def build_fixture(root, seed):
    """Write a minimal synthetic copy of both datasets (all expected columns)."""
    root = os.path.abspath(root)
    if os.path.isdir(root):
        shutil.rmtree(root)
    rng = np.random.RandomState(seed)
    adopt_dir = os.path.join(root, 'petfinder-adoption-prediction')
    paw_dir = os.path.join(root, 'petfinder-pawpularity-score')
    for d in (adopt_dir, paw_dir):
        os.makedirs(d, exist_ok=True)

    # ---- adoption: 400 train rows, 60 rescuers (mildly heavy-tailed), 100 test rows
    n_train, n_test, n_rescuers = 400, 100, 60
    rescuer_counts = [25, 18, 12, 10, 8] + [6] * 52 + [5] * 3  # sums to 400
    assert sum(rescuer_counts) == n_train and len(rescuer_counts) == n_rescuers
    # deliberate anomaly row indices (kept relative to n_train)
    zero_photo_idx = {n_train - 10, n_train -9}
    mismatch_idx = n_train - 8
    photo_outlier_idx = n_train - 7
    missing_vision_idx = n_train - 6
    invalid_vision_idx = n_train - 5
    missing_sent_start = n_train - 20
    missing_sent_end = n_train - 12
    invalid_sent_idx = n_train - 12
    rescuer_ids = [hashlib.md5(f'rescuer-{i}'.encode()).hexdigest()
                   for i in range(n_rescuers)]
    row_rescuers = []
    for rid, c in zip(rescuer_ids[:len(rescuer_counts)], rescuer_counts):
        row_rescuers.extend([rid] * c)
    rng.shuffle(row_rescuers)

    # AdoptionSpeed counts [20, 60, 90, 100, 130]; mild long-stay bias to heavy
    # rescuers so the leakage diagnostic has signal without breaking fold balance.
    score = rng.normal(0, 1, size=n_train)
    heavy = {r for r, c in zip(rescuer_ids, rescuer_counts) if c >= 10}
    for i, rid in enumerate(row_rescuers):
        if rid in heavy:
            score[i] += 0.6
    order = np.argsort(score)
    speeds = np.empty(n_train, dtype=int)
    start = 0
    for spd, cnt in ((0, 20), (1, 60), (2, 90), (3, 100), (4, 130)):
        speeds[order[start:start + cnt]] = spd
        start += cnt

    pet_ids = [hashlib.md5(f'pet-{i}'.encode()).hexdigest() for i in range(n_train + n_test)]
    train_pet_ids = pet_ids[:n_train]
    test_pet_ids = pet_ids[n_train:]

    fee_choices = [0, 0, 0, 0, 0, 50, 100, 150, 200]
    qty_choices = [1, 1, 1, 1, 2, 2, 3, 4]

    def adoption_row(i, pet_id, rid, with_target=True):
        row = {
            'PetID': pet_id,
            'Type': 1 if i % 2 == 0 else 2,
            'Name': '' if i in (18, 19, 20, 21, 22, 23, 24, 25) else f'Pet{i}',
            'Age': int(rng.randint(1, 121)),
            'Breed1': int(rng.randint(1, 11)),
            'Breed2': int(rng.choice([0, 0, 0, 2, 5, 7])),
            'Gender': int(rng.randint(1, 4)),
            'Color1': int(rng.randint(1, 6)),
            'Color2': int(rng.randint(0, 6)),
            'Color3': int(rng.randint(0, 6)),
            'MaturitySize': int(rng.randint(1, 5)),
            'FurLength': int(rng.randint(1, 4)),
            'Vaccinated': int(rng.randint(1, 4)),
            'Dewormed': int(rng.randint(1, 4)),
            'Sterilized': int(rng.randint(1, 4)),
            'Health': int(rng.randint(0, 4)),
            'Quantity': int(rng.choice(qty_choices)),
            'Fee': int(rng.choice(fee_choices)),
            'State': int(rng.randint(1, 6)),
            'RescuerID': rid,
            'VideoAmt': int(rng.randint(0, 3)),
            'Description': ('Friendly pet looking for a home. ' * (1 + i % 4)).strip(),
            'AdoptionSpeed': int(speeds[i]) if with_target else '',
        }
        return row

    train_rows = []
    for i in range(n_train):
        row = adoption_row(i, train_pet_ids[i], row_rescuers[i], True)
        # deliberate impossible outliers (schema check must flag all four)
        if i == 5:
            row['Age'] = 999
        if i == 6:
            row['Quantity'] = 0
        if i == 7:
            row['Fee'] = -50
        if i == photo_outlier_idx:
            row['PhotoAmt'] = 99
        # all normal rows start with PhotoAmt matching files; overrides below
        planned = 2 if i < 5 else 1
        if i in zero_photo_idx:
            planned = 0
        if i == mismatch_idx:
            planned = 1  # PhotoAmt is recorded as 2 -> mismatch
        if i == photo_outlier_idx:
            planned = 1
        row.setdefault('PhotoAmt', planned)
        if i not in (zero_photo_idx | {mismatch_idx, photo_outlier_idx}):
            row['PhotoAmt'] = planned
        if i == mismatch_idx:
            row['PhotoAmt'] = 2  # one image missing on disk
        if i == 1:
            row['Description'] = ''  # missing description
        train_rows.append(row)

    # deliberate litter: same rescuer + identical name/description for 2 pets
    train_rows[101]['RescuerID'] = train_rows[100]['RescuerID']
    train_rows[100]['Name'] = train_rows[101]['Name'] = 'LitterA'
    train_rows[100]['Description'] = train_rows[101]['Description'] = 'Same litter description.'

    # test rows: mostly new rescuers, one rescuer reused from train (overlap=1)
    test_rescuers = [rescuer_ids[25]]
    for j in range(40):
        test_rescuers.append(hashlib.md5(f'test-rescuer-{j}'.encode()).hexdigest())
    test_row_rescuers = [rescuer_ids[25]] * 3 + [test_rescuers[1 + (k % 40)] for k in range(n_test - 3)]
    test_rows = []
    for j in range(n_test):
        row = adoption_row(n_train + j, test_pet_ids[j], test_row_rescuers[j], False)
        row.pop('AdoptionSpeed')
        row['PhotoAmt'] = 1
        row['Name'] = '' if j < 3 else row['Name']
        test_rows.append(row)

    train_cols = ADOPTION_TRAIN_COLS
    test_cols = ADOPTION_TEST_COLS
    train_csv = os.path.join(adopt_dir, 'train.csv')
    test_csv = os.path.join(adopt_dir, 'test.csv')
    with open(train_csv, 'w', newline='', encoding='utf-8') as fh:
        w = csv.DictWriter(fh, fieldnames=train_cols, lineterminator='\n')
        w.writeheader()
        for r in train_rows:
            w.writerow({c: r[c] for c in train_cols})
    with open(test_csv, 'w', newline='', encoding='utf-8') as fh:
        w = csv.DictWriter(fh, fieldnames=test_cols, lineterminator='\n')
        w.writeheader()
        for r in test_rows:
            w.writerow({c: r[c] for c in test_cols})
    with open(os.path.join(adopt_dir, 'sample_submission.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.writer(fh, lineterminator='\n')
        w.writerow(['PetID', 'AdoptionSpeed'])
        for pid in test_pet_ids:
            w.writerow([pid, 2])

    # mixed case label files to exercise case-insensitive resolution
    with open(os.path.join(adopt_dir, 'BreedLabels.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.writer(fh, lineterminator='\n')
        w.writerow(['BreedID', 'BreedName', 'Type'])
        for b in range(1, 11):
            w.writerow([b, f'Breed{b}', 1 if b <= 5 else 2])
    with open(os.path.join(adopt_dir, 'color_labels.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.writer(fh, lineterminator='\n')
        w.writerow(['ColorID', 'ColorName'])
        for c in range(1, 6):
            w.writerow([c, f'Color{c}'])
    with open(os.path.join(adopt_dir, 'StateLabels.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.writer(fh, lineterminator='\n')
        w.writerow(['StateID', 'StateName'])
        for s in range(1, 6):
            w.writerow([s, f'State{s}'])

    def write_adoption_media(split, rows):
        img_dir = os.path.join(adopt_dir, f'{split}_images')
        meta_dir = os.path.join(adopt_dir, f'{split}_metadata')
        sent_dir = os.path.join(adopt_dir, f'{split}_sentiment')
        for d in (img_dir, meta_dir, sent_dir):
            os.makedirs(d, exist_ok=True)
        # map PetID -> number of images to create from CSV PhotoAmt exception rules
        n_photos = {}
        for idx, r in enumerate(rows):
            if split == 'train':
                if idx in zero_photo_idx:
                    n = 0
                elif idx in (mismatch_idx, photo_outlier_idx):
                    n = 1
                else:
                    n = 2 if idx < 5 else 1
            else:
                n = 1
            n_photos[r['PetID']] = n
            for k in range(1, n + 1):
                arr = _noise_image(rng)
                img_path = os.path.join(img_dir, f"{r['PetID']}-{k}.jpg")
                _save_jpg(img_path, arr)
                skip_meta = (split == 'train' and idx == missing_vision_idx and k == 1)
                if not skip_meta:
                    meta_path = os.path.join(meta_dir, f"{r['PetID']}-{k}.json")
                    if split == 'train' and idx == invalid_vision_idx and k == 1:
                        with open(meta_path, 'w', encoding='utf-8') as fh:
                            fh.write('{not valid json')
                    else:
                        with open(meta_path, 'w', encoding='utf-8') as fh:
                            json.dump({'labelAnnotations': [
                                {'description': 'Dog' if r['Type'] == '1' else 'Cat',
                                 'score': 0.95}]}, fh)
            # sentiment JSON: missing for a block, one unreadable
            if split == 'train' and missing_sent_start <= idx < missing_sent_end:
                continue
            if split == 'test' and idx < 2:
                continue
            sp = os.path.join(sent_dir, f"{r['PetID']}.json")
            if split == 'train' and idx == invalid_sent_idx:
                with open(sp, 'w', encoding='utf-8') as fh:
                    fh.write('{broken')
            else:
                with open(sp, 'w', encoding='utf-8') as fh:
                    json.dump({'documentSentiment': {'score': 0.4, 'magnitude': 1.2},
                               'sentences': [{'text': {'content': 'cute'}}]}, fh)
        if split == 'train':
            # one orphan metadata JSON (no matching image)
            with open(os.path.join(meta_dir, 'orphan-1.json'), 'w', encoding='utf-8') as fh:
                json.dump({'labelAnnotations': []}, fh)
        return n_photos

    write_adoption_media('train', train_rows)
    write_adoption_media('test', test_rows)

    # ---- pawpularity: 80 train photos + 10 example test photos
    n_paw_train, n_paw_test = 80, 10
    paw_ids_train = [hashlib.md5(f'paw-{i}'.encode()).hexdigest() for i in range(n_paw_train)]
    paw_ids_test = [hashlib.md5(f'paw-test-{i}'.encode()).hexdigest() for i in range(n_paw_test)]
    paw_train_dir = os.path.join(paw_dir, 'train')
    paw_test_dir = os.path.join(paw_dir, 'test')
    os.makedirs(paw_train_dir, exist_ok=True)
    os.makedirs(paw_test_dir, exist_ok=True)

    paw_values = np.linspace(5, 99, n_paw_train).round().astype(int)
    rng.shuffle(paw_values)
    paw_values[:8] = [20, 85, 50, 58, 40, 40, 95, 30]

    patterns = [rng.randint(25, 230, size=(8, 9)) for _ in range(n_paw_train)]
    # exact duplicate pair idx 0/1 (also label noise: 20 vs 85)
    patterns[1] = patterns[0].copy()
    # near pair idx 2/3: modify one cell to flip 1-2 dHash bits
    patterns[3] = patterns[2].copy()
    # trio idx 4/5/6
    patterns[5] = patterns[4].copy()
    patterns[6] = patterns[4].copy()
    for i in range(n_paw_train):
        if i == 7:
            continue  # cross-dataset copy filled below
        _save_jpg(os.path.join(paw_train_dir, f'{paw_ids_train[i]}.jpg'),
                  _pattern_image(patterns[i]))

    def _single_dhash(path):
        hashes, _, bad = dhash_extract([path])
        return int(hashes[0]) if len(hashes) else None, bad

    # guarantee near pair 2/3 has 1 <= Hamming <= 6
    p2_path = os.path.join(paw_train_dir, f'{paw_ids_train[2]}.jpg')
    p3_path = os.path.join(paw_train_dir, f'{paw_ids_train[3]}.jpg')
    h2, _ = _single_dhash(p2_path)
    h3, _ = _single_dhash(p3_path)
    if h2 is not None and h3 is not None:
        dist = bin(h2 ^ h3).count('1')
        if not (1 <= dist <= DHASH_THRESHOLD):
            for r in range(8):
                for c in range(9):
                    trial = patterns[3].copy()
                    trial[r, c] = 245 if trial[r, c] < 128 else 15
                    _save_jpg(p3_path, _pattern_image(trial))
                    h3t, _ = _single_dhash(p3_path)
                    if h3t is None:
                        continue
                    d = bin(h2 ^ h3t).count('1')
                    if 1 <= d <= DHASH_THRESHOLD:
                        h3 = h3t
                        break
                else:
                    continue
                break
    # cross-dataset exact copy: adoption train pet 0 image 1 -> paw idx 7
    adopt0 = os.path.join(adopt_dir, 'train_images', f'{train_pet_ids[0]}-1.jpg')
    shutil.copyfile(adopt0, os.path.join(paw_train_dir, f'{paw_ids_train[7]}.jpg'))

    for i in range(n_paw_test):
        pat = rng.randint(25, 230, size=(8, 9))
        _save_jpg(os.path.join(paw_test_dir, f'{paw_ids_test[i]}.jpg'), _pattern_image(pat))

    def paw_flags():
        return {c: int(rng.randint(0, 2)) for c in PAW_FLAGS}

    with open(os.path.join(paw_dir, 'train.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.DictWriter(fh, fieldnames=PAW_TRAIN_COLS, lineterminator='\n')
        w.writeheader()
        for i in range(n_paw_train):
            row = {'Id': paw_ids_train[i], 'Pawpularity': int(paw_values[i])}
            row.update(paw_flags())
            w.writerow(row)
    with open(os.path.join(paw_dir, 'test.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.DictWriter(fh, fieldnames=PAW_TEST_COLS, lineterminator='\n')
        w.writeheader()
        for i in range(n_paw_test):
            row = {'Id': paw_ids_test[i]}
            row.update(paw_flags())
            w.writerow(row)
    with open(os.path.join(paw_dir, 'sample_submission.csv'), 'w', newline='', encoding='utf-8') as fh:
        w = csv.writer(fh, lineterminator='\n')
        w.writerow(['Id', 'Pawpularity'])
        for pid in paw_ids_test:
            w.writerow([pid, 50.0])
    return root


# -------------------------------------------------------------- validation
def validate_table(df, name, expected_cols, int_cols, ranges, id_col):
    """Column-by-column schema/type/null/outlier audit."""
    cols = list(df.columns)
    missing_cols = [c for c in expected_cols if c not in cols]
    extra_cols = [c for c in cols if c not in expected_cols]
    missing_counts = {}
    for c in cols:
        s = df[c].astype(str)
        missing_counts[c] = int((s.str.strip() == '').sum())
    type_errors = {}
    for c in int_cols:
        if c not in df.columns:
            continue
        bad = []
        for pid, v in zip(df[id_col] if id_col in df.columns else df.index,
                          df[c].astype(str)):
            sv = v.strip()
            if sv == '':
                continue
            if not re.fullmatch(r'-?\d+(\.0+)?', sv):
                bad.append((str(pid), v))
        if bad:
            type_errors[c] = {'n': len(bad), 'sample': bad[:5]}
    outliers = {}
    for c, (lo, hi) in ranges.items():
        if c not in df.columns:
            continue
        bad = []
        for pid, v in zip(df[id_col] if id_col in df.columns else df.index,
                          df[c].astype(str)):
            x = parse_float(v)
            if x is None:
                continue
            if x < lo or x > hi:
                bad.append((str(pid), v))
        if bad:
            outliers[c] = {'n': len(bad), 'min_allowed': lo, 'max_allowed': hi,
                           'sample': bad[:5]}
    return {
        'name': name,
        'rows': int(len(df)),
        'columns_found': cols,
        'columns_expected': expected_cols,
        'missing_columns': missing_cols,
        'extra_columns': extra_cols,
        'null_counts': {k: v for k, v in missing_counts.items() if v > 0},
        'null_counts_all': missing_counts,
        'type_errors': type_errors,
        'outliers_impossible': outliers,
        'cardinality': {c: int(df[c].nunique()) for c in cols if c in expected_cols},
    }


def validate_paw_table(df, name, expected_cols):
    cols = list(df.columns)
    missing_cols = [c for c in expected_cols if c not in cols]
    extra_cols = [c for c in cols if c not in expected_cols]
    null_counts = {c: int((df[c].astype(str).str.strip() == '').sum()) for c in cols}
    outliers = {}
    for c in PAW_FLAGS:
        if c not in df.columns:
            continue
        bad = []
        for pid, v in zip(df['Id'] if 'Id' in df.columns else df.index, df[c].astype(str)):
            sv = v.strip()
            if sv == '':
                continue
            x = parse_float(sv)
            if x is None or x not in (0.0, 1.0):
                bad.append((str(pid), v))
        if bad:
            outliers[c] = {'n': len(bad), 'min_allowed': 0, 'max_allowed': 1, 'sample': bad[:5]}
    if 'Pawpularity' in df.columns:
        bad = []
        for pid, v in zip(df['Id'], df['Pawpularity'].astype(str)):
            x = parse_float(v)
            if x is not None and (x < PAW_TARGET_RANGE[0] or x > PAW_TARGET_RANGE[1]):
                bad.append((str(pid), v))
        if bad:
            outliers['Pawpularity'] = {'n': len(bad), 'min_allowed': 1, 'max_allowed': 100,
                                       'sample': bad[:5]}
    return {
        'name': name,
        'rows': int(len(df)),
        'columns_found': cols,
        'columns_expected': expected_cols,
        'missing_columns': missing_cols,
        'extra_columns': extra_cols,
        'null_counts': {k: v for k, v in null_counts.items() if v > 0},
        'null_counts_all': null_counts,
        'type_errors': {},
        'outliers_impossible': outliers,
        'cardinality': {c: int(df[c].nunique()) for c in cols if c in expected_cols},
    }


# ------------------------------------------------------------ rescuer audit
def perc_share(counts, frac):
    vals = sorted(counts.values(), reverse=True)
    n = len(vals)
    total = sum(vals)
    if total == 0 or n == 0:
        return {'k': 0, 'listings': 0, 'share_pct': 0.0}
    k = max(1, math.ceil(frac * n))
    top = sum(vals[:k])
    return {'k': k, 'listings': int(top), 'share_pct': round(100.0 * top / total, 2)}


def count_quantiles(counts):
    vals = sorted(counts.values())
    return {'p50': q_index(vals, 0.50), 'p95': q_index(vals, 0.95),
            'p99': q_index(vals, 0.99), 'max': max(vals) if vals else None,
            'method': 'index floor(p*(n-1)) over sorted per-RescuerID counts'}


def rescuer_audit(train_df, test_df):
    out = {}
    tr = train_df['RescuerID'].astype(str).str.strip() if 'RescuerID' in train_df else pd.Series(dtype=str)
    te = test_df['RescuerID'].astype(str).str.strip() if 'RescuerID' in test_df else pd.Series(dtype=str)
    tr_counts = tr[tr != ''].value_counts().to_dict()
    te_counts = te[te != ''].value_counts().to_dict()
    comb = dict(tr_counts)
    for k, v in te_counts.items():
        comb[k] = comb.get(k, 0) + v
    overlap = sorted(set(tr_counts) & set(te_counts))
    out['n_rescuers_train'] = len(tr_counts)
    out['n_rescuers_test'] = len(te_counts)
    out['n_rescuers_combined'] = len(comb)
    out['overlap_train_test_rescuers'] = len(overlap)
    out['overlap_pct_of_test_rescuers'] = (
        round(100.0 * len(overlap) / len(te_counts), 2) if te_counts else 0.0)
    out['overlap_sample'] = overlap[:5]
    for label, counts in (('train', tr_counts), ('combined_train_test', comb)):
        out[label] = {
            'n_listings': int(sum(counts.values())),
            'n_rescuers': len(counts),
            'top_1pct': perc_share(counts, 0.01),
            'top_5pct': perc_share(counts, 0.05),
            'quantiles': count_quantiles(counts),
            'single_listing_rescuers_pct': round(
                100.0 * sum(1 for v in counts.values() if v == 1) / len(counts), 2) if counts else 0.0,
        }
    # litters: same RescuerID + identical (non-empty) Name and Description
    litters = {'n_groups': 0, 'n_pets': 0, 'max_group_size': 0, 'sample': []}
    if all(c in train_df.columns for c in ('RescuerID', 'Name', 'Description', 'PetID')):
        groups = {}
        for row in train_df[['PetID', 'RescuerID', 'Name', 'Description']].itertuples(index=False):
            name = str(row.Name).strip()
            desc = str(row.Description).strip()
            if name == '' or desc == '':
                continue
            key = (str(row.RescuerID).strip(), name, desc)
            groups.setdefault(key, []).append(str(row.PetID))
        infos = []
        for key, pids in groups.items():
            if len(pids) >= 2:
                infos.append((len(pids), key, pids))
        infos.sort(key=lambda x: (-x[0], x[1][0], x[2][0]))
        litters['n_groups'] = len(infos)
        litters['n_pets'] = int(sum(x[0] for x in infos))
        litters['max_group_size'] = int(max([x[0] for x in infos], default=0))
        litters['sample'] = [
            {'rescuer_id': k[0], 'name': k[1][:40], 'group_size': n, 'pet_ids': pids[:5]}
            for n, k, pids in infos[:5]
        ]
    litters['definition'] = ('same non-empty RescuerID + Name + Description with >=2 listings; '
                             'blank names/descriptions excluded to avoid merging unrelated pets')
    out['litters'] = litters
    return out


# ------------------------------------------------------------ file coverage
def file_coverage(adopt_root, paw_root, train_df, test_df, paw_train_df, paw_test_df):
    cov = {'adoption': {}, 'pawpularity': {}}
    dir_names = {
        'train_images': 'train_images', 'test_images': 'test_images',
        'train_metadata': 'train_metadata', 'test_metadata': 'test_metadata',
        'train_sentiment': 'train_sentiment', 'test_sentiment': 'test_sentiment',
    }
    dirs = {}
    missing_dirs = []
    for key, target in dir_names.items():
        path, _ = resolve_ci(adopt_root, [target])
        if path and os.path.isdir(path):
            dirs[key] = path
        else:
            missing_dirs.append(target)
    cov['adoption']['missing_dirs'] = missing_dirs
    if missing_dirs:
        cov['adoption']['status'] = 'PENDING_DATASET'
    for split, df in (('train', train_df), ('test', test_df)):
        entry = {}
        img_dir = dirs.get(f'{split}_images')
        meta_dir = dirs.get(f'{split}_metadata')
        sent_dir = dirs.get(f'{split}_sentiment')
        pet_ids = [str(x) for x in df['PetID']] if 'PetID' in df.columns else []
        if img_dir:
            images = sorted(f for f in os.listdir(img_dir)
                            if f.casefold().endswith(('.jpg', '.jpeg')))
        else:
            images = []
        images_by_pet = {}
        bad_name_images = []
        for fn in images:
            stem = os.path.splitext(fn)[0]
            pet = stem.rsplit('-', 1)[0] if '-' in stem else stem
            images_by_pet.setdefault(pet, []).append(fn)
            if pet not in set(pet_ids):
                bad_name_images.append(fn)
        zero_photo_pets = [p for p in pet_ids if len(images_by_pet.get(p, [])) == 0]
        photoamt_mismatch = []
        photoamt_zero = []
        if 'PhotoAmt' in df.columns:
            for pid, pa in zip(pet_ids, df['PhotoAmt'].astype(str)):
                val = parse_int(pa)
                if val == 0:
                    photoamt_zero.append(pid)
                if val is None or val != len(images_by_pet.get(pid, [])):
                    photoamt_mismatch.append(pid)
        # vision JSONs
        meta_files = sorted(f for f in os.listdir(meta_dir)
                            if f.casefold().endswith('.json')) if meta_dir else []
        meta_stems = {os.path.splitext(f)[0] for f in meta_files}
        img_stems = {os.path.splitext(f)[0] for f in images}
        photo_without_vision = sorted(img_stems - meta_stems)
        unreadable_vision = []
        for f in meta_files:
            if meta_dir:
                try:
                    with open(os.path.join(meta_dir, f), encoding='utf-8') as fh:
                        json.load(fh)
                except Exception:
                    unreadable_vision.append(f)
        orphan_vision = sorted(meta_stems - img_stems)
        # sentiment JSONs
        sent_files = sorted(f for f in os.listdir(sent_dir)
                            if f.casefold().endswith('.json')) if sent_dir else []
        sent_ids = {os.path.splitext(f)[0] for f in sent_files}
        pets_without_sentiment = [p for p in pet_ids if p not in sent_ids]
        unreadable_sentiment = []
        for f in sent_files:
            if sent_dir:
                try:
                    with open(os.path.join(sent_dir, f), encoding='utf-8') as fh:
                        json.load(fh)
                except Exception:
                    unreadable_sentiment.append(f)
        entry.update({
            'pet_rows': len(pet_ids),
            'image_files': len(images),
            'pet_ids_with_photos': len(images_by_pet),
            'pets_with_0_photos_actual': len(zero_photo_pets),
            'pets_with_0_photos_sample': sorted(zero_photo_pets)[:5],
            'photoamt_zero_rows': len(photoamt_zero),
            'photoamt_vs_actual_mismatch': len(photoamt_mismatch),
            'photoamt_mismatch_sample': sorted(photoamt_mismatch)[:5],
            'images_unexpected_name': len(bad_name_images),
            'vision_json_files': len(meta_files),
            'photos_without_vision_json': len(photo_without_vision),
            'photos_without_vision_sample': photo_without_vision[:5],
            'vision_json_unreadable': len(unreadable_vision),
            'vision_unreadable_sample': unreadable_vision[:5],
            'vision_json_orphans': len(orphan_vision),
            'sentiment_json_files': len(sent_files),
            'pets_without_sentiment_json': len(pets_without_sentiment),
            'pets_without_sentiment_sample': sorted(pets_without_sentiment)[:5],
            'sentiment_json_unreadable': len(unreadable_sentiment),
            'sentiment_unreadable_sample': unreadable_sentiment[:5],
        })
        cov['adoption'][split] = entry

    # pawpularity images vs CSV Ids
    for split, df, dir_key in (('train', paw_train_df, 'train'), ('test', paw_test_df, 'test')):
        img_dir, _ = resolve_ci(paw_root, [dir_key])
        entry = {}
        if img_dir and os.path.isdir(img_dir):
            files = sorted(os.listdir(img_dir))
            jpgs = [f for f in files if f.casefold().endswith(('.jpg', '.jpeg'))]
            stems = {os.path.splitext(f)[0] for f in jpgs}
            ids = [str(x) for x in df['Id']] if 'Id' in df.columns else []
            missing_images = [i for i in ids if i not in stems]
            orphans = sorted(stems - set(ids))
            entry.update({
                'rows': len(ids), 'jpg_files': len(jpgs),
                'rows_missing_jpg': len(missing_images),
                'rows_missing_jpg_sample': sorted(missing_images)[:5],
                'jpg_orphans': len(orphans),
                'jpg_orphans_sample': orphans[:5],
                'non_jpg_files': len(files) - len(jpgs),
            })
        else:
            entry.update({'status': 'PENDING_DATASET', 'rows': len(df),
                          'missing_dir': dir_key})
        cov['pawpularity'][split] = entry
    return cov


# ------------------------------------------------------------------- dHash
def dhash_extract(paths):
    """Exact feature_contract.json photo formula (9x8 bilinear, sRGB luma 601, 64 bits).

    bits[row, col] = 1 iff luma[row, col] < luma[row, col+1] (left<right),
    packed row-major MSB-first into a uint64.
    """
    lumas = []
    ok_paths = []
    bad = []
    for p in paths:
        try:
            with Image.open(p) as im:
                rgb = im.convert('RGB').resize((9, 8), Image.Resampling.BILINEAR)
                arr = np.asarray(rgb, dtype=np.float64)
            lumas.append(0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2])
            ok_paths.append(p)
        except Exception as exc:  # unreadable image is data, not a crash
            bad.append({'path': os.path.basename(p), 'error': type(exc).__name__})
    if not lumas:
        return np.zeros(0, dtype=np.uint64), ok_paths, bad
    L = np.stack(lumas, axis=0)                    # (n, 8, 9)
    bits = L[:, :, 1:] > L[:, :, :-1]              # (n, 8, 8) bool, left<right
    packed = np.packbits(bits.reshape(len(lumas), 64), axis=1)  # (n, 8) uint8
    weights = (np.uint64(1) << np.arange(56, -1, -8, dtype=np.uint64))
    u = (packed.astype(np.uint64) * weights).sum(axis=1, dtype=np.uint64)
    return u, ok_paths, bad


def dhash_reference(path):
    """Scalar reference loop for the same formula; used as a self-check."""
    with Image.open(path) as im:
        rgb = im.convert('RGB').resize((9, 8), Image.Resampling.BILINEAR)
        arr = np.asarray(rgb, dtype=np.float64) / 255.0
    luma = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
    bits = 0
    for r in range(8):
        for c in range(8):
            bits = (bits << 1) | (1 if luma[r, c + 1] > luma[r, c] else 0)
    return bits


def popcount_u64(x):
    x = x - ((x >> np.uint64(1)) & np.uint64(0x5555555555555555))
    x = (x & np.uint64(0x3333333333333333)) + ((x >> np.uint64(2)) & np.uint64(0x3333333333333333))
    x = (x + (x >> np.uint64(4))) & np.uint64(0x0F0F0F0F0F0F0F0F)
    return ((x * np.uint64(0x0101010101010101)) >> np.uint64(56)).astype(np.uint8)


def hamming_pairs(hashes, ids, threshold=DHASH_THRESHOLD, block=256, full_hist=True):
    """Blocked vectorized all-pairs Hamming histogram + near pairs (i<j)."""
    hashes = np.asarray(hashes, dtype=np.uint64)
    n = len(hashes)
    hist = np.zeros(65, dtype=np.int64)
    near = []
    if n < 2:
        return hist, near
    cols_all = np.arange(n)[None, :]
    for i0 in range(0, n, block):
        i1 = min(i0 + block, n)
        d = popcount_u64(hashes[i0:i1, None] ^ hashes[None, :])
        rows = np.arange(i0, i1)[:, None]
        upper = cols_all > rows
        if full_hist:
            hist += np.bincount(d[upper], minlength=65)
        else:
            hist[0] += int(np.sum(upper & (d == 0)))
        idx = np.argwhere((d <= threshold) & upper)
        for r, c in idx:
            near.append((i0 + int(r), int(c), int(d[r, c])))
    return hist, near


def union_find_clusters(ids, pairs):
    n = len(ids)
    parent = list(range(n))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b, _ in pairs:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra
    groups = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)
    cluster_of = [None] * n
    for members in groups.values():
        cid = min(str(ids[i]) for i in members)
        for i in members:
            cluster_of[i] = cid
    return cluster_of, groups


def dhash_corpus_audit(paths, ids, targets=None):
    t0 = time.time()
    hashes, ok_paths, bad = dhash_extract(paths)
    id_by_path = dict(zip(paths, ids))
    ok_ids = [id_by_path[p] for p in ok_paths]
    # exact formula self-check on up to 8 decoded images
    ref_checks = []
    for p, h in list(zip(ok_paths, hashes))[:8]:
        ref_checks.append(int(h) == int(dhash_reference(p)))
    hist, near = hamming_pairs(hashes, ok_ids)
    cluster_of, groups = union_find_clusters(ok_ids, near)
    cluster_sizes = sorted((len(v) for v in groups.values()), reverse=True)
    images_in_clusters = int(sum(s for s in cluster_sizes if s >= 2))
    label_noise = None
    if targets is not None:
        tmap = {str(i): t for i, t in zip(ids, targets)}
        diffs = []
        pair_details = []
        for a, b, dist in near:
            ta, tb = tmap.get(ok_ids[a]), tmap.get(ok_ids[b])
            if ta is None or tb is None:
                continue
            diff = abs(ta - tb)
            diffs.append(diff)
            pair_details.append({'a': ok_ids[a], 'b': ok_ids[b], 'hamming': dist,
                                 'paw_a': ta, 'paw_b': tb, 'abs_diff': diff})
        pair_details.sort(key=lambda x: (-x['abs_diff'], x['hamming'], x['a'], x['b']))
        label_noise = {
            'pairs_evaluated': len(diffs),
            'pairs_diff_gt_0': int(sum(1 for d in diffs if d > 0)),
            'pairs_diff_ge_5': int(sum(1 for d in diffs if d >= 5)),
            'pairs_diff_ge_10': int(sum(1 for d in diffs if d >= 10)),
            'pairs_diff_ge_20': int(sum(1 for d in diffs if d >= 20)),
            'max_abs_diff': float(max(diffs)) if diffs else None,
            'largest_examples': pair_details[:5],
        }
    near_sorted = sorted(near, key=lambda x: (x[2], ok_ids[x[0]], ok_ids[x[1]]))
    near_examples = [
        {'a': ok_ids[a], 'b': ok_ids[b], 'hamming': d}
        for a, b, d in near_sorted[:20]
    ]
    return {
        'n_images_input': len(paths),
        'n_images_decoded': len(ok_paths),
        'unreadable_images': len(bad),
        'unreadable_sample': bad[:5],
        'historic_histogram_0_64': [int(x) for x in hist],
        'total_pairs': int(sum(int(x) for x in hist)),
        'near_dup_threshold_hamming_le': DHASH_THRESHOLD,
        'near_dup_pairs': len(near),
        'near_dup_images_involved': images_in_clusters,
        'n_clusters_total': len(groups),
        'n_clusters_size_ge_2': int(sum(1 for s in cluster_sizes if s >= 2)),
        'max_cluster_size': int(max(cluster_sizes)) if cluster_sizes else 0,
        'cluster_size_histogram': {str(s): int(cluster_sizes.count(s)) for s in sorted(set(cluster_sizes))},
        'near_pair_examples': near_examples,
        'label_noise_near_pairs': label_noise,
        'formula_reference_match': bool(all(ref_checks)) if ref_checks else None,
        'formula_reference_checked_images': len(ref_checks),
        'runtime_seconds': round(time.time() - t0, 3),
        'cluster_ids': cluster_of,
        'ids': ok_ids,
        'hashes': hashes,
        'ok_paths': ok_paths,
    }


def cross_dataset_overlap(adopt_hashes, adopt_ids, paw_hashes, paw_ids):
    """dHash overlap between adoption images and Pawpularity photos (no PetID assumption)."""
    out = {'adoption_images_hashed': len(adopt_hashes), 'pawpularity_images_hashed': len(paw_hashes)}
    if len(adopt_hashes) == 0 or len(paw_hashes) == 0:
        out.update({'status': 'PENDING_DATASET', 'exact_hash_matches': 0,
                    'near_le6_hash_pairs': 0})
        return out
    paw_map = {}
    for h, pid in zip(paw_hashes, paw_ids):
        paw_map.setdefault(int(h), []).append(pid)
    adopt_map = {}
    for h, pid in zip(adopt_hashes, adopt_ids):
        adopt_map.setdefault(int(h), []).append(pid)
    exact_hash = sorted(set(paw_map) & set(adopt_map))
    exact_image_pairs = sum(len(paw_map[h]) * len(adopt_map[h]) for h in exact_hash)
    samples = []
    same_id = 0
    diff_id = 0
    for h in exact_hash:
        for a in adopt_map[h]:
            for p in paw_map[h]:
                if a == p:
                    same_id += 1
                else:
                    diff_id += 1
                if len(samples) < 10:
                    samples.append({'adoption_id': a, 'pawpularity_id': p,
                                    'dhash_hex': f'{h:016x}', 'hamming': 0})
    # near cross pairs on unique hashes (1..threshold)
    au = np.array(sorted(adopt_map), dtype=np.uint64)
    pu = np.array(sorted(paw_map), dtype=np.uint64)
    near_unique = []
    block = 256
    for i0 in range(0, len(au), block):
        i1 = min(i0 + block, len(au))
        d = popcount_u64(au[i0:i1, None] ^ pu[None, :])
        idx = np.argwhere((d >= 1) & (d <= DHASH_THRESHOLD))
        for r, c in idx:
            near_unique.append((int(au[i0 + int(r)]), int(pu[int(c)]), int(d[r, c])))
    near_unique.sort(key=lambda x: (x[2], x[0], x[1]))
    near_expanded = sum(len(adopt_map[a]) * len(paw_map[p]) for a, p, _ in near_unique)
    near_samples = []
    for a, p, dist in near_unique[:10]:
        near_samples.append({
            'adoption_id': adopt_map[a][0], 'pawpularity_id': paw_map[p][0],
            'dhash_hex_adoption': f'{a:016x}', 'dhash_hex_pawpularity': f'{p:016x}',
            'hamming': dist,
        })
    out.update({
        'exact_hash_matches_unique': len(exact_hash),
        'exact_hash_matches_image_pairs': int(exact_image_pairs),
        'exact_matches_same_id': same_id,
        'exact_matches_different_id': diff_id,
        'exact_match_examples': samples,
        'near_hamming_1_to_6_unique_hash_pairs': len(near_unique),
        'near_hamming_1_to_6_image_pairs': int(near_expanded),
        'near_examples': near_samples,
        'note': 'matched by 64-bit dHash, not by PetID == Id',
    })
    return out


# ------------------------------------------------------------------- bands
def fee_bands(df):
    fees = [parse_float(x) for x in df['Fee'].astype(str)] if 'Fee' in df.columns else []
    vals = [x for x in fees if x is not None]
    labels = [
        ('free_0', lambda x: x == 0),
        ('gt0_le50', lambda x: 0 < x <= 50),
        ('gt50_le100', lambda x: 50 < x <= 100),
        ('gt100_le200', lambda x: 100 < x <= 200),
        ('gt200_le500', lambda x: 200 < x <= 500),
        ('gt500', lambda x: x > 500),
    ]
    total = len(vals)
    bands = {}
    for name, fn in labels:
        n = sum(1 for x in vals if fn(x))
        bands[name] = {'n': n, 'pct': round(100.0 * n / total, 2) if total else 0.0}
    paid = sorted(x for x in vals if x > 0)
    return {
        'total_rows': total,
        'bands': bands,
        'unique_fee_values': len(set(vals)),
        'median_paid_rm': paid[len(paid) // 2] if paid else None,
        'min': min(vals) if vals else None,
        'max': max(vals) if vals else None,
    }


def quantity_distribution(df):
    qs = [parse_int(x) for x in df['Quantity'].astype(str)] if 'Quantity' in df.columns else []
    vals = [x for x in qs if x is not None]
    total = len(vals)
    counts = {}
    for x in sorted(set(vals)):
        counts[str(x)] = {'n': vals.count(x),
                          'pct': round(100.0 * vals.count(x) / total, 2) if total else 0.0}
    gt1 = sum(1 for x in vals if x > 1)
    return {'total_rows': total, 'counts': counts,
            'gt1_pct': round(100.0 * gt1 / total, 2) if total else 0.0}


DAYS_BY_SPEED = {0: 0.5, 1: 4.0, 2: 19.0, 3: 60.0, 4: 150.0}


def care_cost_splits(df, group_col):
    """Per-state / per-breed care-cost splits at RM6/day (monya1 cost model)."""
    if group_col not in df.columns or 'AdoptionSpeed' not in df.columns:
        return {'status': 'PENDING_DATASET'}
    out = {}
    groups = {}
    for row in df[[group_col, 'AdoptionSpeed', 'Quantity']].itertuples(index=False):
        g = str(row[0]).strip()
        spd = parse_int(row[1])
        qty = parse_int(row[2])
        if spd is None or qty is None or g == '':
            continue
        cost = DAYS_BY_SPEED.get(spd, 0.0) * 6.0 * qty
        rec = groups.setdefault(g, {'n': 0, 'long_stay': 0, 'costs': [], 'speeds': []})
        rec['n'] += 1
        rec['speeds'].append(spd)
        if spd == 4:
            rec['long_stay'] += 1
        rec['costs'].append(cost)
    for g, rec in groups.items():
        cs = sorted(rec['costs'])
        out[g] = {
            'n': rec['n'],
            'long_stay_pct': round(100.0 * rec['long_stay'] / rec['n'], 2),
            'mean_adoption_speed': round(sum(rec['speeds']) / rec['n'], 3),
            'total_obs_rm_6day': round(sum(cs), 2),
            'median_obs_rm_6day': round(cs[len(cs) // 2], 2),
            'max_obs_rm_6day': round(cs[-1], 2),
        }
    return {'daily_cost_rm': 6.0,
            'days_map': {str(k): v for k, v in DAYS_BY_SPEED.items()},
            'groups': {k: out[k] for k in sorted(out)}}


# ----------------------------------------------------------- notebook claims
def notebook_claims(mode, train_df, test_df, rescuer, coverage, dhash_paw, paw_train_df):
    fixture = mode == 'fixture'
    status = 'FIXTURE_SYNTHETIC_NOT_COMPARABLE' if fixture else 'REAL_CHECK'
    def val(fn):
        try:
            return fn()
        except Exception:
            return None
    computed = {
        'adoption_train_rows': int(len(train_df)),
        'adoption_test_rows': int(len(test_df)),
        'adoption_rescuers_train': rescuer.get('n_rescuers_train'),
        'adoption_missing_names': val(lambda: int((train_df['Name'].astype(str).str.strip() == '').sum())),
        'adoption_missing_descriptions': val(lambda: int((train_df['Description'].astype(str).str.strip() == '').sum())),
        'adoption_duplicate_petids': val(lambda: int(train_df['PetID'].duplicated().sum() + test_df['PetID'].duplicated().sum())),
        'adoption_dogs': val(lambda: int((train_df['Type'].astype(str).str.strip() == '1').sum())),
        'adoption_cats': val(lambda: int((train_df['Type'].astype(str).str.strip() == '2').sum())),
        'adoption_test_rescuers_in_train_pct': rescuer.get('overlap_pct_of_test_rescuers'),
        'sentiment_jsons_found': val(lambda: coverage['adoption']['train']['sentiment_json_files'] + coverage['adoption']['test']['sentiment_json_files']),
        'pawpularity_rows': int(len(paw_train_df)),
        'pawpularity_photos': val(lambda: coverage['pawpularity']['train'].get('jpg_files')),
        'pawpularity_near_dup_pairs_le6': dhash_paw.get('near_dup_pairs'),
        'pawpularity_near_dup_images': dhash_paw.get('near_dup_images_involved'),
    }
    claim_map = {
        'adoption_train_rows': 'adoption_train_rows',
        'adoption_test_rows': 'adoption_test_rows',
        'adoption_rescuers_train': 'adoption_rescuers_train',
        'adoption_dogs': 'adoption_dogs',
        'adoption_cats': 'adoption_cats',
        'adoption_missing_names': 'adoption_missing_names',
        'adoption_missing_descriptions': 'adoption_missing_descriptions',
        'adoption_duplicate_petids': 'adoption_duplicate_petids',
        'adoption_test_rescuers_in_train_pct': 'adoption_test_rescuers_in_train_pct',
        'sentiment_jsons_found': 'sentiment_jsons_found',
        'pawpularity_rows': 'pawpularity_rows',
        'pawpularity_photos': 'pawpularity_photos',
        'pawpularity_near_dup_pairs_le6': 'pawpularity_near_dup_pairs_le6',
        'pawpularity_near_dup_images': 'pawpularity_near_dup_images',
    }
    checks = {}
    for k, ck in claim_map.items():
        got = computed.get(k)
        expected = CLAIMS[ck]
        equal = None
        if not fixture and got is not None:
            equal = abs(float(got) - float(expected)) < 1e-9
        checks[k] = {'claimed': expected, 'computed': got,
                     'match': equal if not fixture else None,
                     'verdict': ('FIXTURE_SYNTHETIC — real claim not compared' if fixture
                                 else ('MATCH' if equal else 'MISMATCH'))}
    # sentiment delta explanation (arithmetic on the captured counts; real check in real mode)
    pets_total = computed['adoption_train_rows'] + computed['adoption_test_rows']
    checks['sentiment_delta_explanation'] = {
        'claimed_sentiment_jsons': CLAIMS['sentiment_jsons_found'],
        'captured_train_plus_test_pets': (CLAIMS['adoption_train_rows'] + CLAIMS['adoption_test_rows']),
        'captured_delta_pets_without_sentiment': (
            CLAIMS['adoption_train_rows'] + CLAIMS['adoption_test_rows']) - CLAIMS['sentiment_jsons_found'],
        'note': ('14,442 < 18,965 total pets => at most 14,442 of 18,965 pets have a sentiment JSON; '
                 'the exact split (train vs test) is PENDING_DATASET until CSVs are downloaded'),
    }
    return {'status': status, 'checks': checks}


# ------------------------------------------------------------------ figures
def tufte_axes(ax):
    ax.set_facecolor('#FFFFF8')
    for spine in ('top', 'right'):
        ax.spines[spine].set_visible(False)
    for spine in ('left', 'bottom'):
        ax.spines[spine].set_color('#777777')
        ax.spines[spine].set_linewidth(0.8)
    ax.tick_params(colors='#555555', labelsize=8, length=2, width=0.6)
    ax.grid(False)


def save_figure(fig, path, fixture):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if fixture:
        fig.text(0.995, 0.005, 'FIXTURE SYNTHETIC — not real data',
                 ha='right', va='bottom', fontsize=7, color='#9E1B1B')
    fig.savefig(path, dpi=150, facecolor=fig.get_facecolor(), bbox_inches='tight')


def make_figures(out_dir, mode, train_df, test_df, rescuer, fee, quantity, dhash_paw,
                 coverage, paw_train_df, seed):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    fixture = mode == 'fixture'
    fig_dir = os.path.join(out_dir, 'figures')
    os.makedirs(fig_dir, exist_ok=True)
    paper, ink, muted, crimson, blue = '#FFFFF8', '#111111', '#555555', '#9E1B1B', '#2B5D8A'
    plt.rcParams.update({
        'figure.facecolor': paper, 'axes.facecolor': paper, 'text.color': ink,
        'axes.labelcolor': ink, 'xtick.color': muted, 'ytick.color': muted,
        'axes.edgecolor': '#777777', 'font.family': 'DejaVu Sans', 'font.size': 9,
    })
    written = []

    # 1. AdoptionSpeed distribution
    if 'AdoptionSpeed' in train_df.columns:
        speeds = [parse_int(x) for x in train_df['AdoptionSpeed'].astype(str)]
        vals = [x for x in speeds if x is not None]
        counts = [vals.count(i) for i in range(5)]
        fig, ax = plt.subplots(figsize=(5.2, 2.9))
        tufte_axes(ax)
        bars = ax.bar([str(i) for i in range(5)], counts, color=blue, width=0.62)
        total = sum(counts) or 1
        for b, c in zip(bars, counts):
            ax.text(b.get_x() + b.get_width() / 2, c, f'{100 * c / total:.1f}%',
                    ha='center', va='bottom', fontsize=8, color=ink)
        ax.set_xlabel('AdoptionSpeed (0 = fastest, 4 = not adopted within 100 days)')
        ax.set_ylabel('Listings')
        ax.set_title('AdoptionSpeed distribution', loc='left', fontsize=10, color=ink)
        p = os.path.join(fig_dir, 'eda_adoption_speed.png')
        save_figure(fig, p, fixture)
        plt.close(fig)
        written.append(os.path.basename(p))

    # 2. Rescuer concentration (Lorenz-like cumulative share)
    comb = rescuer.get('combined_train_test', {})
    if comb.get('n_listings'):
        # reconstruct counts from CSV is not needed for Lorenz shape? use train counts directly
        if 'RescuerID' in train_df.columns:
            rc = train_df['RescuerID'].astype(str).str.strip()
            rc = rc[rc != ''].value_counts().tolist()
            rc = sorted(rc, reverse=True)
            if rc:
                cum = np.cumsum(rc) / float(sum(rc))
                x = np.arange(1, len(rc) + 1) / float(len(rc))
                fig, ax = plt.subplots(figsize=(5.2, 3.1))
                tufte_axes(ax)
                ax.plot([0, 1], [0, 1], color='#BBBBBB', lw=0.8, ls='--')
                ax.plot(np.concatenate([[0], x]), np.concatenate([[0], cum]), color=crimson, lw=1.8)
                t1 = rescuer['train']['top_1pct']
                t5 = rescuer['train']['top_5pct']
                ax.scatter([0.01, 0.05], [t1['share_pct'] / 100.0, t5['share_pct'] / 100.0],
                           color=ink, s=16, zorder=3)
                ax.annotate(f"top 1% rescuers -> {t1['share_pct']:.1f}% of listings",
                            xy=(0.01, t1['share_pct'] / 100.0), xytext=(0.20, 0.36),
                            fontsize=8, color=ink,
                            arrowprops=dict(arrowstyle='-', color=muted, lw=0.6))
                ax.annotate(f"top 5% -> {t5['share_pct']:.1f}%",
                            xy=(0.05, t5['share_pct'] / 100.0), xytext=(0.26, 0.12),
                            fontsize=8, color=ink,
                            arrowprops=dict(arrowstyle='-', color=muted, lw=0.6))
                ax.set_xlabel('Share of RescuerIDs (sorted by listing count)')
                ax.set_ylabel('Cumulative share of listings')
                ax.set_title('Rescuer listing concentration', loc='left', fontsize=10)
                p = os.path.join(fig_dir, 'eda_rescuer_concentration.png')
                save_figure(fig, p, fixture)
                plt.close(fig)
                written.append(os.path.basename(p))

    # 3. Fee bands + Quantity
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(7.0, 2.9))
    tufte_axes(ax1); tufte_axes(ax2)
    band_items = list(fee.get('bands', {}).items())
    if band_items:
        labels = [k for k, _ in band_items]
        pcts = [v['pct'] for _, v in band_items]
        ax1.barh(labels[::-1], pcts[::-1], color=blue, height=0.6)
        ax1.set_xlabel('% of listings')
        ax1.set_title('Fee bands (RM)', loc='left', fontsize=10)
        for i, v in enumerate(pcts[::-1]):
            ax1.text(v + 1, i, f'{v:.1f}%', va='center', fontsize=7.5, color=ink)
        ax1.set_xlim(0, max(pcts + [1]) * 1.25)
    q_items = list(quantity.get('counts', {}).items())
    if q_items:
        ql = [k for k, _ in q_items]
        qp = [v['pct'] for _, v in q_items]
        ax2.bar(ql, qp, color=crimson, width=0.6)
        ax2.set_xlabel('Quantity (pets in listing)')
        ax2.set_ylabel('% of listings')
        ax2.set_title('Quantity distribution', loc='left', fontsize=10)
        for i, v in enumerate(qp):
            ax2.text(i, v, f'{v:.1f}%', ha='center', va='bottom', fontsize=7.5, color=ink)
        ax2.set_ylim(0, max(qp + [1]) * 1.22)
    p = os.path.join(fig_dir, 'eda_fee_quantity.png')
    save_figure(fig, p, fixture)
    plt.close(fig)
    written.append(os.path.basename(p))

    # 4. Full Hamming histogram 0..64 (log scale)
    hist = dhash_paw.get('historic_histogram_0_64') or [0] * 65
    fig, ax = plt.subplots(figsize=(5.6, 2.9))
    tufte_axes(ax)
    dist = np.arange(65)
    ax.bar(dist, [max(h, 1) if h > 0 else 0 for h in hist], width=1.0, color='#8A9BA8')
    ax.axvspan(-0.5, DHASH_THRESHOLD + 0.5, color=crimson, alpha=0.12, lw=0)
    ax.axvline(DHASH_THRESHOLD + 0.5, color=crimson, lw=1.0)
    near_n = dhash_paw.get('near_dup_pairs', 0)
    inv_n = dhash_paw.get('near_dup_images_involved', 0)
    ax.text(DHASH_THRESHOLD + 1.5, max(max(hist), 1) * 0.5,
            f"Hamming <= 6: {near_n} pairs\n{inv_n} images",
            fontsize=8, color=crimson, va='top')
    ax.set_yscale('log')
    ax.set_xlabel('Hamming distance between 64-bit dHashes')
    ax.set_ylabel('Unordered pairs (log)')
    ax.set_title('dHash distance histogram (all pairs)', loc='left', fontsize=10)
    p = os.path.join(fig_dir, 'eda_dhash_hamming.png')
    save_figure(fig, p, fixture)
    plt.close(fig)
    written.append(os.path.basename(p))

    # 5. File coverage
    a_tr = coverage.get('adoption', {}).get('train', {})
    a_te = coverage.get('adoption', {}).get('test', {})
    cov_groups = {
        'pets with >=1 photo': [
            a_tr.get('pet_rows', 0) - a_tr.get('pets_with_0_photos_actual', 0),
            a_te.get('pet_rows', 0) - a_te.get('pets_with_0_photos_actual', 0)],
        'photos with Vision JSON': [
            max(a_tr.get('image_files', 0) - a_tr.get('photos_without_vision_json', 0), 0),
            max(a_te.get('image_files', 0) - a_te.get('photos_without_vision_json', 0), 0)],
        'pets with Sentiment JSON': [
            a_tr.get('pet_rows', 0) - a_tr.get('pets_without_sentiment_json', 0),
            a_te.get('pet_rows', 0) - a_te.get('pets_without_sentiment_json', 0)],
    }
    fig, ax = plt.subplots(figsize=(5.6, 2.9))
    tufte_axes(ax)
    y = np.arange(len(cov_groups))
    height = 0.36
    # plot coverage rate relative to respective totals per group
    rates = {}
    for g, arr in cov_groups.items():
        denom = [max(a_tr.get('pet_rows', 0), 1), max(a_te.get('pet_rows', 0), 1)]
        if g == 'photos with Vision JSON':
            denom = [max(a_tr.get('image_files', 0), 1), max(a_te.get('image_files', 0), 1)]
        rates[g] = [100.0 * v / d for v, d in zip(arr, denom)]
    for j, g in enumerate(cov_groups):
        ax.barh(j - height / 2, rates[g][0], height=height, color=blue, label='train' if j == 0 else None)
        ax.barh(j + height / 2, rates[g][1], height=height, color='#8A9BA8', label='test' if j == 0 else None)
        ax.text(rates[g][0] + 1, j - height / 2, f'{rates[g][0]:.1f}%', va='center', fontsize=7.5)
        ax.text(rates[g][1] + 1, j + height / 2, f'{rates[g][1]:.1f}%', va='center', fontsize=7.5)
    ax.set_yticks(list(y))
    ax.set_yticklabels(list(cov_groups))
    ax.set_xlim(0, 118)
    ax.set_xlabel('% coverage')
    ax.set_title('Adoption media/JSON coverage', loc='left', fontsize=10)
    ax.legend(frameon=False, fontsize=7.5, loc='lower right')
    p = os.path.join(fig_dir, 'eda_file_coverage.png')
    save_figure(fig, p, fixture)
    plt.close(fig)
    written.append(os.path.basename(p))

    # 6. Pawpularity target distribution
    if 'Pawpularity' in paw_train_df.columns:
        paw_vals = [parse_float(x) for x in paw_train_df['Pawpularity'].astype(str)]
        paw_vals = [v for v in paw_vals if v is not None]
        fig, ax = plt.subplots(figsize=(5.2, 2.8))
        tufte_axes(ax)
        ax.hist(paw_vals, bins=20, color=blue, edgecolor=paper, linewidth=0.8)
        if paw_vals:
            med = float(np.median(paw_vals))
            ax.axvline(med, color=crimson, lw=1.2)
            ax.text(med, ax.get_ylim()[1] * 0.95, f' median {med:.1f}',
                    color=crimson, fontsize=8, va='top')
        ax.set_xlabel('Pawpularity (1..100)')
        ax.set_ylabel('Photos')
        ax.set_title(f'Pawpularity target (n={len(paw_vals)})', loc='left', fontsize=10)
        p = os.path.join(fig_dir, 'eda_pawpularity.png')
        save_figure(fig, p, fixture)
        plt.close(fig)
        written.append(os.path.basename(p))

    return written


# --------------------------------------------------------------------- main
def pending_six_fields(train_df, test_df, rescuer):
    fee = fee_bands(train_df)
    qty = quantity_distribution(train_df)
    state = care_cost_splits(train_df, 'State')
    breed = care_cost_splits(train_df, 'Breed1')
    return {
        'rescuer_unique_combined': {
            'definition': PENDING_DATASET_FIELDS['rescuer_unique_combined'],
            'value': {
                'train_unique': rescuer['n_rescuers_train'],
                'test_unique': rescuer['n_rescuers_test'],
                'combined_unique': rescuer['n_rescuers_combined'],
                'overlap_train_test': rescuer['overlap_train_test_rescuers'],
                'overlap_pct_of_test_rescuers': rescuer['overlap_pct_of_test_rescuers'],
            },
        },
        'rescuer_listing_count_quantiles': {
            'definition': PENDING_DATASET_FIELDS['rescuer_listing_count_quantiles'],
            'value': {
                'train': rescuer['train']['quantiles'],
                'combined_train_test': rescuer['combined_train_test']['quantiles'],
                'top_1pct': rescuer['train']['top_1pct'],
                'top_5pct': rescuer['train']['top_5pct'],
            },
        },
        'fee_distribution_bands': {
            'definition': PENDING_DATASET_FIELDS['fee_distribution_bands'],
            'value': fee,
        },
        'quantity_distribution': {
            'definition': PENDING_DATASET_FIELDS['quantity_distribution'],
            'value': qty,
        },
        'state_care_cost_splits': {
            'definition': PENDING_DATASET_FIELDS['state_care_cost_splits'],
            'value': state,
        },
        'breed_care_cost_splits': {
            'definition': PENDING_DATASET_FIELDS['breed_care_cost_splits'],
            'value': breed,
        },
    }


def run_audit(seed, dataset_root, fixture, out_dir):
    out_dir = os.path.abspath(out_dir)
    os.makedirs(out_dir, exist_ok=True)
    fixture_root = None
    if fixture:
        fixture_root = build_fixture(os.path.join(out_dir, 'fixture_dataset'), seed)
        roots = locate_datasets(fixture_root)
        mode = 'fixture'
        prov = 'FIXTURE_SYNTHETIC'
    else:
        roots = locate_datasets(os.path.abspath(dataset_root))
        if not roots['adoption'] or not roots['pawpularity']:
            missing = [k for k, v in roots.items() if not v]
            raise SystemExit(
                'REAL DATASET MISSING: ' + ', '.join(missing) +
                f' under {dataset_root!r}. Download/unzip both starter datasets or run --fixture. '
                'Real-data fields remain PENDING_DATASET.')
        mode = 'real'
        prov = 'REAL'
    adopt_root, paw_root = roots['adoption'], roots['pawpularity']

    # CSV resolution (case-insensitive)
    train_csv, train_variants = resolve_ci(adopt_root, ['train.csv'])
    test_csv, _ = resolve_ci(adopt_root, ['test.csv'])
    paw_train_csv, _ = resolve_ci(paw_root, ['train.csv'])
    paw_test_csv, _ = resolve_ci(paw_root, ['test.csv'])
    if not all([train_csv, test_csv, paw_train_csv, paw_test_csv]):
        raise SystemExit('missing train.csv/test.csv in resolved dataset roots')
    train_df = read_raw_table(train_csv)
    test_df = read_raw_table(test_csv)
    paw_train_df = read_raw_table(paw_train_csv)
    paw_test_df = read_raw_table(paw_test_csv)

    schema = {
        'adoption_train': validate_table(train_df, 'adoption_train', ADOPTION_TRAIN_COLS,
                                         ADOPTION_INT_COLS, ADOPTION_RANGES, 'PetID'),
        'adoption_test': validate_table(test_df, 'adoption_test', ADOPTION_TEST_COLS,
                                        [c for c in ADOPTION_INT_COLS if c != 'AdoptionSpeed'],
                                        {k: v for k, v in ADOPTION_RANGES.items() if k != 'AdoptionSpeed'},
                                        'PetID'),
        'pawpularity_train': validate_paw_table(paw_train_df, 'pawpularity_train', PAW_TRAIN_COLS),
        'pawpularity_test': validate_paw_table(paw_test_df, 'pawpularity_test', PAW_TEST_COLS),
    }
    # Duplicate key checks
    dup = {}
    if 'PetID' in train_df.columns:
        dup['adoption_train_duplicate_petids'] = int(train_df['PetID'].duplicated().sum())
    if 'PetID' in test_df.columns:
        dup['adoption_test_duplicate_petids'] = int(test_df['PetID'].duplicated().sum())
    if 'PetID' in train_df.columns and 'PetID' in test_df.columns:
        dup['petid_overlap_train_test'] = int(len(set(train_df['PetID']) & set(test_df['PetID'])))
    if 'Id' in paw_train_df.columns:
        dup['pawpularity_train_duplicate_ids'] = int(paw_train_df['Id'].duplicated().sum())
    schema['duplicate_keys'] = dup

    # Label file variants (case-insensitive)
    label_variants = {}
    for key, names in {
        'breed': ['breed_labels.csv', 'BreedLabels.csv', 'PetFinder-BreedLabels.csv'],
        'color': ['color_labels.csv', 'ColorLabels.csv', 'PetFinder-ColorLabels.csv'],
        'state': ['state_labels.csv', 'StateLabels.csv', 'PetFinder-StateLabels.csv'],
    }.items():
        chosen, variants = resolve_ci(adopt_root, names)
        label_variants[key] = {'chosen': os.path.basename(chosen) if chosen else None,
                               'variants_found': variants}
    schema['label_file_variants'] = label_variants
    schema['label_case_conflict'] = any(len(v['variants_found']) > 1
                                        for v in label_variants.values())

    # Rescuer / litters audit
    rescuer = rescuer_audit(train_df, test_df)

    # File coverage
    coverage = file_coverage(adopt_root, paw_root, train_df, test_df, paw_train_df, paw_test_df)

    # Inventory / file-count discrepancies vs reference inventory claims
    adopt_file_count = count_files_recursive(adopt_root)
    paw_file_count = count_files_recursive(paw_root)
    inventory = {
        'mode': mode,
        'adoption_files_claim': CLAIMS['adoption_files'],
        'adoption_files_found': adopt_file_count,
        'adoption_delta_vs_claim': adopt_file_count - CLAIMS['adoption_files'],
        'pawpularity_files_claim': CLAIMS['pawpularity_files'],
        'pawpularity_files_found': paw_file_count,
        'pawpularity_delta_vs_claim': paw_file_count - CLAIMS['pawpularity_files'],
        'parent_files_claim': CLAIMS['parent_files'],
        'sum_of_starter_claims': CLAIMS['parent_file_sum'],
        'parent_claim_minus_sum': CLAIMS['parent_files'] - CLAIMS['parent_file_sum'],
        'sum_found': adopt_file_count + paw_file_count,
        'verdict': ('FIXTURE_SYNTHETIC — counts are synthetic, not comparable to claims'
                    if fixture else 'REAL_DATASET_COUNTS'),
        'divergence_verdict': (
            'Parent /data claims 173,794 files but starter pages claim 163,869 + 9,923 = 173,792 '
            '(delta +2). Verdict: not resolvable from public listings; treat 173,792 as the sum of '
            'the two auditable dataset listings and 173,794 as an unverified parent counter '
            '(likely counting the two top-level dataset directory nodes or two duplicate label CSVs). '
            'Do not silently pick one: real mode reports both actual counts and deltas.'),
    }

    # dHash: Pawpularity train (9,912 in real data), with target label noise
    paw_train_dir, _ = resolve_ci(paw_root, ['train'])
    paw_paths, paw_ids = [], []
    if paw_train_dir and os.path.isdir(paw_train_dir):
        id_list = [str(x) for x in paw_train_df['Id']] if 'Id' in paw_train_df.columns else []
        for pid in id_list:
            p = os.path.join(paw_train_dir, f'{pid}.jpg')
            if not os.path.exists(p):
                # case-insensitive fallback
                alt = os.path.join(paw_train_dir, f'{pid}.JPG')
                p = alt if os.path.exists(alt) else p
            paw_paths.append(p)
            paw_ids.append(pid)
        # only existing files handed to extractor; missing counted separately
        existing = [(p, i) for p, i in zip(paw_paths, paw_ids) if os.path.exists(p)]
        paw_paths_exist = [p for p, _ in existing]
        paw_ids_exist = [i for _, i in existing]
    else:
        paw_paths_exist, paw_ids_exist = [], []
    targets_map = {}
    if 'Pawpularity' in paw_train_df.columns and 'Id' in paw_train_df.columns:
        for pid, v in zip(paw_train_df['Id'], paw_train_df['Pawpularity']):
            fv = parse_float(v)
            if fv is not None:
                targets_map[str(pid)] = fv
    paw_targets = [targets_map.get(i) for i in paw_ids_exist]
    dhash_paw = dhash_corpus_audit(paw_paths_exist, paw_ids_exist, paw_targets)
    cluster_ids = dhash_paw.pop('cluster_ids', [])
    ok_ids = dhash_paw.pop('ids', [])
    ok_hashes = dhash_paw.pop('hashes', None)
    ok_paths = dhash_paw.pop('ok_paths', [])

    # write dHash clusters CSV (needed by splits.py)
    clusters_csv = os.path.join(out_dir, 'dhash_clusters.csv')
    with open(clusters_csv, 'w', newline='', encoding='utf-8') as fh:
        w = csv.writer(fh, lineterminator='\n')
        w.writerow(['dataset', 'split', 'id', 'dhash_hex', 'cluster'])
        for i, pid in enumerate(ok_ids):
            w.writerow(['pawpularity', 'train', pid, f'{int(ok_hashes[i]):016x}', cluster_ids[i]])

    # Adoption images: dHash for cross-dataset overlap check (all train+test images)
    adopt_hashes_list, adopt_ids_list = [], []
    adopt_bad_images = []
    for split, df in (('train', train_df), ('test', test_df)):
        img_dir, _ = resolve_ci(adopt_root, [f'{split}_images'])
        if not img_dir or not os.path.isdir(img_dir):
            continue
        id_by_stem = {}
        stem_paths = {}
        for fn in sorted(os.listdir(img_dir)):
            if not fn.casefold().endswith(('.jpg', '.jpeg')):
                continue
            stem = os.path.splitext(fn)[0]
            pet = stem.rsplit('-', 1)[0] if '-' in stem else stem
            id_by_stem[stem] = pet
            stem_paths[stem] = os.path.join(img_dir, fn)
        paths = [stem_paths[s] for s in sorted(stem_paths)]
        hashes, ok_paths_a, bad_a = dhash_extract(paths)
        adopt_bad_images.extend(bad_a)
        for p, h in zip(ok_paths_a, hashes):
            stem = os.path.splitext(os.path.basename(p))[0]
            pet = id_by_stem.get(stem, stem.rsplit('-', 1)[0])
            adopt_hashes_list.append(int(h))
            adopt_ids_list.append(pet)
        with open(clusters_csv, 'a', newline='', encoding='utf-8') as fh:
            w = csv.writer(fh, lineterminator='\n')
            # adoption clusters are not computed; cluster = own id (not used for folds)
            for p, h in zip(ok_paths_a, hashes):
                stem = os.path.splitext(os.path.basename(p))[0]
                pet = id_by_stem.get(stem, stem)
                w.writerow(['adoption', split, f'{pet}:{stem}', f'{int(h):016x}', ''])
    adopt_hashes_np = np.array(adopt_hashes_list, dtype=np.uint64)
    cross = cross_dataset_overlap(adopt_hashes_np, adopt_ids_list,
                                  ok_hashes if ok_hashes is not None else np.array([], dtype=np.uint64),
                                  ok_ids)
    cross['adoption_unreadable_images'] = len(adopt_bad_images)

    # Dataset stats block (identical to money_ledger.dataset_stats)
    dataset_block = dataset_stats(train_csv)

    # Notebook claims audit
    claims_audit = notebook_claims(mode, train_df, test_df, rescuer, coverage, dhash_paw, paw_train_df)

    # Fee / quantity / six PENDING fields
    fee = fee_bands(train_df)
    qty = quantity_distribution(train_df)
    pending = pending_six_fields(train_df, test_df, rescuer)
    for k in pending:
        pending[k]['status'] = prov

    # Pawpularity audit summary
    paw_vals = [parse_float(x) for x in paw_train_df['Pawpularity'].astype(str)] if 'Pawpularity' in paw_train_df.columns else []
    paw_vals = [v for v in paw_vals if v is not None]
    flag_corr = {}
    if paw_vals and 'Pawpularity' in paw_train_df.columns:
        targ = np.array([parse_float(x) for x in paw_train_df['Pawpularity'].astype(str)], dtype=np.float64)
        mask = ~np.isnan(targ)
        for c in PAW_FLAGS:
            if c in paw_train_df.columns:
                arr = np.array([parse_float(x) for x in paw_train_df[c].astype(str)], dtype=np.float64)
                m = mask & ~np.isnan(arr)
                if m.sum() > 2 and np.std(arr[m]) > 0 and np.std(targ[m]) > 0:
                    flag_corr[c] = round(float(np.corrcoef(arr[m], targ[m])[0, 1]), 4)
    paw_audit = {
        'status': prov,
        'rows': len(paw_train_df),
        'duplicate_ids': dup.get('pawpularity_train_duplicate_ids', 0),
        'target_min': min(paw_vals) if paw_vals else None,
        'target_max': max(paw_vals) if paw_vals else None,
        'target_mean': round(float(np.mean(paw_vals)), 3) if paw_vals else None,
        'target_median': round(float(np.median(paw_vals)), 3) if paw_vals else None,
        'target_std': round(float(np.std(paw_vals)), 3) if paw_vals else None,
        'flag_target_pearson': flag_corr,
        'max_abs_flag_target_pearson': max((abs(v) for v in flag_corr.values()), default=None),
        'flag_corr_claim_max_abs_lt_0.03': (None if mode == 'fixture'
                                            else (max((abs(v) for v in flag_corr.values()), default=0) < 0.03)),
    }

    # Figures
    figures = make_figures(out_dir, mode, train_df, test_df, rescuer, fee, qty,
                           dhash_paw, coverage, paw_train_df, seed)

    summary = {
        'meta': {
            'generated_by': 'scripts/data_audit.py',
            'seed': seed,
            'mode': mode,
            'fixture': bool(fixture),
            'provenance': prov,
            'real_dataset_status': 'PENDING_DATASET' if fixture else 'LOADED',
            'fixture_dataset_dir': os.path.basename(fixture_root) if fixture_root else None,
            'inputs_sha256': {
                'adoption_train_csv': sha256_file(train_csv),
                'adoption_test_csv': sha256_file(test_csv),
                'pawpularity_train_csv': sha256_file(paw_train_csv),
                'pawpularity_test_csv': sha256_file(paw_test_csv),
            },
            'train_csv_name_variants': train_variants,
            'label_file_variants': label_variants,
            'tool_versions': {
                'python': sys.version.split()[0],
                'numpy': np.__version__,
                'pandas': pd.__version__,
                'Pillow': Image.__version__,
            },
        },
        'schema_validation': schema,
        'dataset': dataset_block,
        'rescuer_audit': rescuer,
        'fee_audit': fee,
        'quantity_audit': qty,
        'file_coverage': coverage,
        'inventory': inventory,
        'dhash': {
            'mode': prov,
            'corpus': 'pawpularity train photos',
            'formula': {
                'resize': '9x8 bilinear',
                'color_space': 'sRGB-luma-601 (0.299R + 0.587G + 0.114B)',
                'bits': 'left<right, 64 bits row-major MSB-first',
                'threshold_hamming_le': DHASH_THRESHOLD,
            },
            'pawpularity_train': dhash_paw,
        },
        'cross_dataset_overlap': cross,
        'pawpularity_audit': paw_audit,
        'notebook_claims': claims_audit,
        'pending_dataset': pending,
        'figures': [f'figures/{f}' for f in figures],
    }
    summary = to_builtin(summary)
    summary_path = os.path.join(out_dir, 'data_audit_summary.json')
    with open(summary_path, 'w', encoding='utf-8') as fh:
        json.dump(summary, fh, indent=1, sort_keys=True, allow_nan=False)
        fh.write('\n')
    return summary_path, summary


# Minimal schema used by check_audit.py (prove the gate rejects malformed summaries)
MINIMAL_REQUIRED = {
    'meta': dict,
    'schema_validation': dict,
    'dataset': dict,
    'rescuer_audit': dict,
    'file_coverage': dict,
    'inventory': dict,
    'dhash': dict,
    'cross_dataset_overlap': dict,
    'notebook_claims': dict,
    'pending_dataset': dict,
}
PENDING_KEYS = tuple(PENDING_DATASET_FIELDS.keys())


def validate_minimal_summary(obj):
    """Return list of schema violations (empty means valid)."""
    errs = []
    if not isinstance(obj, dict):
        return ['root must be an object']
    for k, typ in MINIMAL_REQUIRED.items():
        if k not in obj:
            errs.append(f'missing top-level key: {k}')
        elif not isinstance(obj[k], typ):
            errs.append(f'{k} must be {typ.__name__}')
    meta = obj.get('meta')
    if isinstance(meta, dict):
        for k in ('seed', 'mode', 'fixture', 'provenance'):
            if k not in meta:
                errs.append(f'meta missing key: {k}')
        if meta.get('mode') not in ('fixture', 'real'):
            errs.append('meta.mode must be fixture or real')
        if not isinstance(meta.get('fixture'), bool):
            errs.append('meta.fixture must be bool')
        if meta.get('fixture') is True and meta.get('provenance') != 'FIXTURE_SYNTHETIC':
            errs.append('fixture run must carry provenance FIXTURE_SYNTHETIC')
        if meta.get('fixture') is False and meta.get('provenance') != 'REAL':
            errs.append('real run must carry provenance REAL')
    if isinstance(obj.get('dataset'), dict):
        need = ('n_listings', 'n_rescuers', 'speed_shares_pct', 'free_share_pct',
                'qty_gt1_pct', 'median_paid_fee_rm', 'unique_fee_values',
                'listings_per_rescuer_quantiles')
        for k in need:
            if k not in obj['dataset']:
                errs.append(f'dataset missing key: {k}')
    pd_obj = obj.get('pending_dataset')
    if isinstance(pd_obj, dict):
        missing = [k for k in PENDING_KEYS if k not in pd_obj]
        if missing:
            errs.append(f'pending_dataset missing keys: {missing}')
        for k, v in pd_obj.items():
            if not isinstance(v, dict):
                errs.append(f'pending_dataset.{k} must be an object')
                continue
            for f in ('definition', 'status', 'value'):
                if f not in v:
                    errs.append(f'pending_dataset.{k} missing {f}')
            if v.get('status') not in ('FIXTURE_SYNTHETIC', 'REAL', 'PENDING_DATASET'):
                errs.append(f'pending_dataset.{k}.status invalid: {v.get("status")!r}')
    if isinstance(obj.get('dhash'), dict):
        dp = obj['dhash'].get('pawpularity_train')
        if not isinstance(dp, dict):
            errs.append('dhash.pawpularity_train missing')
        else:
            hist = dp.get('historic_histogram_0_64')
            if not (isinstance(hist, list) and len(hist) == 65):
                errs.append('dhash historic_histogram_0_64 must have 65 bins')
            for k in ('near_dup_pairs', 'near_dup_images_involved', 'formula_reference_match'):
                if k not in dp:
                    errs.append(f'dhash.pawpularity_train missing {k}')
    if isinstance(obj.get('notebook_claims'), dict):
        if 'checks' not in obj['notebook_claims']:
            errs.append('notebook_claims missing checks')
    return errs


def main():
    ap = argparse.ArgumentParser(description='Audit PetFinder starter data (or synthetic fixture).')
    ap.add_argument('--seed', type=int, default=42)
    ap.add_argument('--dataset-root', default='datasets')
    ap.add_argument('--fixture', action='store_true',
                    help='generate and audit minimal synthetic CSV+JPG fixture')
    ap.add_argument('--out', default='artifacts')
    args = ap.parse_args()
    path, summary = run_audit(args.seed, args.dataset_root, args.fixture, args.out)
    mode = summary['meta']['mode']
    print(f'data audit OK ({mode}, provenance={summary["meta"]["provenance"]})')
    print(f'  summary: {os.path.relpath(path, os.getcwd())}')
    print(f'  rows: adoption train={summary["dataset"]["n_listings"]}, '
          f'rescuers={summary["dataset"]["n_rescuers"]}, '
          f'pawpularity train={summary["pawpularity_audit"]["rows"]}')
    dp = summary['dhash']['pawpularity_train']
    print(f'  dHash: images={dp["n_images_decoded"]}, near pairs<=6={dp["near_dup_pairs"]}, '
          f'images involved={dp["near_dup_images_involved"]}')
    print(f'  pending_dataset fields: {", ".join(summary["pending_dataset"].keys())} '
          f'[{summary["meta"]["provenance"]}]')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
