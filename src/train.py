#!/usr/bin/env python3
"""End-to-end Task 5 pipeline: M1 care-cost/risk, M2 photo ranker/diagnostics,
M3 same-pet verifier, M4 deterministic abuse rules, ablation, error analysis,
export, metrics and parity pinning.

Run fixture mode:
    .venv/bin/python src/train.py --fixture --seed 42 --out artifacts
Real dataset (when datasets/ exists):
    .venv/bin/python src/train.py --dataset-root datasets --seed 42 --out artifacts
"""
import argparse
import json
import math
import os
import sys
import time

import lightgbm as lgb
import numpy as np
import pandas as pd
from sklearn.decomposition import TruncatedSVD
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.metrics import roc_auc_score, roc_curve
from sklearn.preprocessing import StandardScaler

SRC_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SRC_DIR)
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)

import evaluate as ev  # noqa: E402
import export_model as ex  # noqa: E402
import features as ft  # noqa: E402
import verify_parity as vp  # noqa: E402

DAYS = np.array([0.5, 4.0, 19.0, 60.0, 150.0], dtype=np.float64)
DAILY_COST_RM = 6.0
N_EST = 40
LEAVES = 7
SEED_BOOTSTRAP = 42
N_BOOTSTRAP = 400


# ---------------------------------------------------------------------------
# LightGBM training helpers (deterministic, single-threaded)
# ---------------------------------------------------------------------------

def _ord_params(seed):
    return {
        'objective': 'multiclass', 'num_class': 5, 'num_leaves': LEAVES,
        'learning_rate': 0.06, 'min_data_in_leaf': 20, 'feature_fraction': 0.85,
        'bagging_fraction': 0.8, 'bagging_freq': 1, 'lambda_l2': 2.0,
        'verbose': -1, 'deterministic': True, 'force_row_wise': True,
        'num_threads': 1, 'seed': int(seed) + 11, 'bagging_seed': int(seed) + 12,
        'feature_fraction_seed': int(seed) + 13, 'data_random_seed': int(seed) + 14,
    }


def _bin_params(seed):
    return {
        'objective': 'binary', 'num_leaves': LEAVES, 'learning_rate': 0.06,
        'min_data_in_leaf': 20, 'feature_fraction': 0.85, 'bagging_fraction': 0.8,
        'bagging_freq': 1, 'lambda_l2': 2.0, 'verbose': -1, 'deterministic': True,
        'force_row_wise': True, 'num_threads': 1, 'seed': int(seed) + 21,
        'bagging_seed': int(seed) + 22, 'feature_fraction_seed': int(seed) + 23,
        'data_random_seed': int(seed) + 24,
    }


def _fit_ord(X, y, seed):
    ds = lgb.Dataset(X, label=y, free_raw_data=True)
    return lgb.train(_ord_params(seed), ds, num_boost_round=N_EST)


def _fit_bin(X, y, seed):
    if len(np.unique(y)) < 2:
        return None, float(np.mean(y))
    ds = lgb.Dataset(X, label=y, free_raw_data=True)
    return lgb.train(_bin_params(seed), ds, num_boost_round=N_EST), float(np.mean(y))


def _constant_artifact(contract, seed, y_speed, quantity_col, constant_cost=True):
    """Fallback tiny artifact if a degradation guard is needed (not used on fixture)."""
    return {
        'model_id': 'pawpilot-care-cost-m1', 'format': 'json-gbdt',
        'schema_version': '1.0.0', 'feature_contract_version': contract['feature_contract_version'],
        'feature_contract_hash': contract['content_hash'],
        'feature_order': [f['name'] for f in contract['features']],
        'quantity_feature_index': quantity_col, 'seed': int(seed),
        'days': DAYS.tolist(), 'daily_cost_rm': DAILY_COST_RM,
        'ordinal': {'n_classes': 5, 'temperature': 1.0,
                    'trees': [[[[-1], [0.0], [-1], [-1], [0.0]]] for _ in range(5)]},
        'long_stay': {'platt_a': 1.0, 'platt_b': 0.0,
                      'trees': [[-1], [0.0], [-1], [-1], [0.0]]},
        'conformal': {'q80': 0.0, 'q90': 0.0},
        'class_thresholds': [0.5, 1.5, 2.5, 3.5],
    }


def _softmax(logits, temp=1.0):
    temp = float(temp) or 1.0
    z = np.asarray(logits, dtype=np.float64) / temp
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def fit_temperature(raw_logits, y):
    """Single-parameter temperature scaling fitted on inner OOF logits."""
    raw = np.asarray(raw_logits, dtype=np.float64)
    y = np.asarray(y, dtype=int)
    best_t, best_ll = 1.0, np.inf
    for t in np.linspace(0.30, 3.0, 109):
        probs = np.clip(_softmax(raw, t), 1e-12, 1.0)
        ll = -np.mean(np.log(probs[np.arange(len(y)), y]))
        if ll < best_ll - 1e-12:
            best_ll, best_t = ll, float(t)
    return best_t


def fit_platt(raw_score, y):
    raw = np.asarray(raw_score, dtype=np.float64).reshape(-1, 1)
    y = np.asarray(y, dtype=int)
    if len(np.unique(y)) < 2 or np.allclose(raw, raw[0]):
        p = float(np.clip(y.mean(), 1e-6, 1 - 1e-6))
        return 1.0, float(math.log(p / (1 - p)))
    clf = LogisticRegression(alpha=1e-6, solver='lbfgs', max_iter=1000, random_state=0)
    clf.fit(raw, y)
    return float(clf.coef_[0][0]), float(clf.intercept_[0])


def _bin_raw(booster, prior, X):
    if booster is None:
        p = float(np.clip(prior, 1e-6, 1 - 1e-6))
        return np.full(len(X), math.log(p / (1 - p)))
    return np.asarray(booster.predict(X, raw_score=True), dtype=np.float64)


# ---------------------------------------------------------------------------
# Nested-CV M1 runner (all transforms/calibration/thresholds in-fold)
# ---------------------------------------------------------------------------

def _inner_calibration(X, y_speed, folds, tr_idx, seed, extra_builder):
    """Inner OOF (outer folds inside tr_idx) -> temperature, Platt, QWK thresholds."""
    inner_folds = sorted(set(int(v) for v in folds[tr_idx]))
    raw_ord = np.zeros((len(tr_idx), 5), dtype=np.float64)
    raw_ls = np.zeros(len(tr_idx), dtype=np.float64)
    for g in inner_folds:
        itr = tr_idx[folds[tr_idx] != g]
        iva = tr_idx[folds[tr_idx] == g]
        if len(itr) == 0 or len(iva) == 0:
            continue
        if extra_builder is None:
            Xtr, Xva = X[itr], X[iva]
        else:
            Xtr, Xva = extra_builder(itr, iva)
        ord_b = _fit_ord(Xtr, y_speed[itr], seed)
        raw_ord[folds[tr_idx] == g] = ord_b.predict(Xva, raw_score=True)
        yl = (y_speed[itr] == 4).astype(int)
        bin_b, prior = _fit_bin(Xtr, yl, seed)
        raw_ls[folds[tr_idx] == g] = _bin_raw(bin_b, prior, Xva)
    y_long = (y_speed[tr_idx] == 4).astype(int)
    temp = fit_temperature(raw_ord, y_speed[tr_idx])
    probs = _softmax(raw_ord, temp)
    score = probs @ np.arange(5)
    thresholds, inner_qwk = ev.fit_qwk_thresholds(y_speed[tr_idx], score)
    platt_a, platt_b = fit_platt(raw_ls, y_long)
    return {
        'temperature': temp, 'platt_a': platt_a, 'platt_b': platt_b,
        'thresholds': thresholds, 'inner_qwk': inner_qwk,
    }


def _fold_model(Xtr, y_speed_tr, contract, seed, cal):
    ord_b = _fit_ord(Xtr, y_speed_tr, seed)
    bin_b, prior = _fit_bin(Xtr, (y_speed_tr == 4).astype(int), seed)
    if bin_b is None:
        artifact = ex.build_m1_artifact(ord_b, _DummyBinaryBooster(prior), contract, seed,
                                        cal['temperature'], 1.0, math.log(
                                            max(prior, 1e-6) / max(1 - prior, 1e-6)),
                                        {}, cal['thresholds'])
    else:
        artifact = ex.build_m1_artifact(ord_b, bin_b, contract, seed, cal['temperature'],
                                        cal['platt_a'], cal['platt_b'], {}, cal['thresholds'])
    return artifact


class _DummyBinaryBooster:
    """Minimal booster-like wrapper so build_m1_artifact can export a constant tree."""
    def __init__(self, prior, contract=None):
        self.prior = float(np.clip(prior, 1e-6, 1 - 1e-6))

    def dump_model(self):
        val = math.log(self.prior / (1 - self.prior))
        return {'num_tree_per_iteration': 1,
                'tree_info': [{'tree_structure': {'leaf_value': val}}]}


def run_m1_cv(X, y_speed, cost_obs, folds, contract, seed, extra_builder=None,
              bootstrap=False):
    n = len(y_speed)
    oof_cost = np.full(n, np.nan)
    oof_probs = np.zeros((n, 5), dtype=np.float64)
    oof_long = np.full(n, np.nan)
    oof_class = np.zeros(n, dtype=int)
    oof_p10 = np.full(n, np.nan)
    oof_p90 = np.full(n, np.nan)
    fold_thresholds = {}
    for f in sorted(set(int(v) for v in folds)):
        tr_idx = np.flatnonzero(folds != f)
        va_idx = np.flatnonzero(folds == f)
        if len(tr_idx) == 0 or len(va_idx) == 0:
            continue
        cal = _inner_calibration(X, y_speed, folds, tr_idx, seed, extra_builder)
        if extra_builder is None:
            Xtr, Xva = X[tr_idx], X[va_idx]
        else:
            Xtr, Xva = extra_builder(tr_idx, va_idx)
        artifact = _fold_model(Xtr, y_speed[tr_idx], contract, seed, cal)
        for k, idx in enumerate(va_idx):
            pred = ex.predict_m1(artifact, Xva[k])
            oof_cost[idx] = pred['expected_care_cost_rm']
            oof_probs[idx] = pred['ordinal_probs']
            oof_long[idx] = pred['long_stay_probability']
            oof_p10[idx] = pred['band_p10_rm']
            oof_p90[idx] = pred['band_p90_rm']
            score = float(np.dot(pred['ordinal_probs'], np.arange(5)))
            oof_class[idx] = int(np.clip(np.digitize(score, np.sort(cal['thresholds'])), 0, 4))
        fold_thresholds[str(f)] = [float(x) for x in cal['thresholds']]
    return {
        'oof_cost': oof_cost, 'oof_probs': oof_probs, 'oof_long': oof_long,
        'oof_class': oof_class, 'oof_p10': oof_p10, 'oof_p90': oof_p90,
        'fold_thresholds': fold_thresholds,
    }


def run_median_baseline(y_speed, cost_obs, folds):
    n = len(y_speed)
    pred = np.empty(n)
    probs = np.zeros((n, 5))
    long_p = np.empty(n)
    cls = np.empty(n, dtype=int)
    for f in sorted(set(int(v) for v in folds)):
        tr = folds != f
        va = folds == f
        pred[va] = float(np.median(cost_obs[tr]))
        prior = np.bincount(y_speed[tr], minlength=5).astype(float) / tr.sum()
        probs[va] = prior
        long_p[va] = prior[4]
        cls[va] = int(np.argmax(prior))
    return {'pred_cost': pred, 'probs': probs, 'long_prob': long_p, 'class_pred': cls}


def run_age_species_lookup(X, cost_obs, folds):
    n = len(cost_obs)
    species = X[:, 0]
    age = X[:, 1]
    age_unknown = X[:, 2]

    def band(i):
        if age_unknown[i] == 1.0 or age[i] <= 0:
            return 'unknown'
        a = age[i]
        if a <= 6:
            return '0_6'
        if a <= 12:
            return '7_12'
        if a <= 24:
            return '13_24'
        if a <= 60:
            return '25_60'
        return '61_plus'

    bands = [band(i) for i in range(n)]
    pred = np.empty(n)
    for f in sorted(set(int(v) for v in folds)):
        tr = np.flatnonzero(folds != f)
        va = np.flatnonzero(folds == f)
        global_med = float(np.median(cost_obs[tr]))
        group_med = {}
        for sp in (1.0, 2.0):
            for b in ['unknown', '0_6', '7_12', '13_24', '25_60', '61_plus']:
                vals = [cost_obs[i] for i in tr if species[i] == sp and bands[i] == b]
                if vals:
                    group_med[(sp, b)] = float(np.median(vals))
        for i in va:
            pred[i] = group_med.get((species[i], bands[i]), global_med)
    return pred


def run_linear_cv(X, y_speed, cost_obs, folds, seed):
    n = len(y_speed)
    y_long = (y_speed == 4).astype(int)
    oof_cost = np.empty(n)
    oof_probs = np.zeros((n, 5))
    oof_long = np.empty(n)
    oof_class = np.empty(n, dtype=int)
    for f in sorted(set(int(v) for v in folds)):
        tr = folds != f
        va = folds == f
        scaler = StandardScaler().fit(X[tr])
        Xtr, Xva = scaler.transform(X[tr]), scaler.transform(X[va])
        ridge = Ridge(alpha=1.0).fit(Xtr, cost_obs[tr])
        oof_cost[va] = np.clip(ridge.predict(Xva), 0.0, None)
        clf = LogisticRegression(max_iter=2000, alpha=1.0, random_state=seed).fit(Xtr, y_speed[tr])
        p_tr = np.zeros((tr.sum(), 5))
        p_va = np.zeros((va.sum(), 5))
        c = clf.classes_
        p_tr[:, c] = clf.predict_proba(Xtr)
        p_va[:, c] = clf.predict_proba(Xva)
        p_va = p_va / np.clip(p_va.sum(axis=1, keepdims=True), 1e-12, None)
        oof_probs[va] = p_va
        thresholds, _ = ev.fit_qwk_thresholds(y_speed[tr], p_tr @ np.arange(5))
        oof_class[va] = np.clip(np.digitize(p_va @ np.arange(5), np.sort(thresholds)), 0, 4)
        bclf = LogisticRegression(max_iter=2000, alpha=1.0, random_state=seed).fit(Xtr, y_long[tr])
        oof_long[va] = bclf.predict_proba(Xva)[:, 1]
    return {'oof_cost': oof_cost, 'oof_probs': oof_probs, 'oof_long': oof_long,
            'oof_class': oof_class}


def quick_metrics(y_speed, y_cost, pred_cost, probs=None, long_prob=None, class_pred=None):
    out = {
        'mae_rm': float(np.mean(np.abs(pred_cost - y_cost))),
        'spearman': ev.safe_spearman(pred_cost, y_cost),
    }
    if probs is not None:
        y_long = (y_speed == 4).astype(int)
        out['qwk'] = float(ev.cohen_kappa_score(y_speed, class_pred, labels=[0, 1, 2, 3, 4], weights='quadratic'))
        out['log_loss_ordinal'] = ev.log_loss_safe(y_speed, probs)
        out['brier_multiclass'] = ev.brier_multiclass(y_speed, probs)
        out['brier_long_stay'] = ev.brier_binary(y_long, long_prob)
        out['ece_global_long_stay'] = ev.ece_binary(y_long, long_prob)
        out['roc_auc_long_stay'] = ev.safe_auc(y_long, long_prob)
        out['pr_auc_long_stay'] = (float(ev.average_precision_score(y_long, long_prob))
                                   if len(np.unique(y_long)) == 2 else None)
    return ev._jsonable(out)


# ---------------------------------------------------------------------------
# M4 extra features for ablation: TF-IDF/SVD + canvas + RescuerID target encoding
# ---------------------------------------------------------------------------

def make_extra_builder(df, X_base, image_records, y_speed_full, seed):
    # first image per PetID canvas features
    first = {}
    for rec in image_records or []:
        pid = rec.get('pet_id')
        if pid and pid not in first:
            first[pid] = rec
    pet_ids = df['PetID'].astype(str).to_numpy()
    photo = np.zeros((len(df), len(ft.IMAGE_FEATURE_NAMES) + 1), dtype=np.float64)
    for i, pid in enumerate(pet_ids):
        rec = first.get(pid)
        if rec is not None:
            photo[i, :-1] = [rec.get(k, 0.0) for k in ft.IMAGE_FEATURE_NAMES]
            photo[i, -1] = 1.0
    descriptions = df['Description'].fillna('').astype(str).str.strip().tolist()
    rescuers = df['RescuerID'].astype(str).to_numpy()
    y_long_full = (y_speed_full == 4).astype(float)

    def build(tr_idx, apply_idx):
        # text TF-IDF -> SVD, fit on tr_idx only
        try:
            vec = TfidfVectorizer(min_df=1, max_features=40, ngram_range=(1, 2),
                                  lowercase=True, token_pattern=r'(?u)\b\w\w+\b')
            Mtr = vec.fit_transform([descriptions[i] for i in tr_idx])
            Map = vec.transform([descriptions[i] for i in apply_idx])
            n_comp = min(4, Mtr.shape[1] - 1, Mtr.shape[0] - 1)
            if n_comp >= 1:
                svd = TruncatedSVD(n_components=n_comp, random_state=seed)
                Ttr = svd.fit_transform(Mtr)
                Tap = svd.transform(Map)
            else:
                Ttr = np.zeros((len(tr_idx), 0))
                Tap = np.zeros((len(apply_idx), 0))
        except (ValueError, np.linalg.LinAlgError):
            Ttr = np.zeros((len(tr_idx), 0))
            Tap = np.zeros((len(apply_idx), 0))
        # RescuerID target encoding (long-stay), smoothing m=10, fit on tr_idx only
        prior = float(np.mean(y_long_full[tr_idx])) if len(tr_idx) else 0.5
        sums, counts = {}, {}
        for i in tr_idx:
            r = rescuers[i]
            sums[r] = sums.get(r, 0.0) + y_long_full[i]
            counts[r] = counts.get(r, 0) + 1
        te_tr = np.array([(sums.get(rescuers[i], 0.0) + 10.0 * prior) /
                          (counts.get(rescuers[i], 0) + 10.0) for i in tr_idx], dtype=np.float64)
        te_ap = np.array([(sums.get(rescuers[i], 0.0) + 10.0 * prior) /
                          (counts.get(rescuers[i], 0) + 10.0) for i in apply_idx], dtype=np.float64)
        Xtr = np.column_stack([X_base[tr_idx], Ttr, photo[tr_idx], te_tr])
        Xap = np.column_stack([X_base[apply_idx], Tap, photo[apply_idx], te_ap])
        return Xtr.astype(np.float64), Xap.astype(np.float64)

    return build


# ---------------------------------------------------------------------------
# M2 photo ranker / diagnostics
# ---------------------------------------------------------------------------

PAW_FLAGS = ['Subject Focus', 'Eyes', 'Face', 'Near', 'Action', 'Accessory',
             'Group', 'Collage', 'Human', 'Occlusion', 'Info', 'Blur']


def _reg_metrics(y, p):
    y = np.asarray(y, dtype=float)
    p = np.asarray(p, dtype=float)
    ss_res = float(np.sum((y - p) ** 2))
    ss_tot = float(np.sum((y - y.mean()) ** 2))
    return {
        'spearman': ev.safe_spearman(p, y),
        'r2': float(1.0 - ss_res / ss_tot) if ss_tot > 0 else None,
        'mae': float(np.mean(np.abs(y - p))),
    }


def train_m2(paw, seed, out_dir, contract, fixture, provenance, dataset_sha):
    df = paw['train']
    paths = ft.list_images(paw['image_dir'])
    Xc_raw, hashes, records, bad = ft.extract_image_table(paths)
    by_id = {}
    for pth, rec in zip(paths, records):
        stem = os.path.splitext(os.path.basename(pth))[0]
        by_id[stem] = rec
    canvas_mat = np.zeros((len(df), len(ft.IMAGE_FEATURE_NAMES) + 1), dtype=np.float64)
    for i, img_id in enumerate(df['Id'].astype(str)):
        rec = by_id.get(img_id)
        if rec is not None:
            canvas_mat[i, :-1] = [rec.get(k, 0.0) for k in ft.IMAGE_FEATURE_NAMES]
            canvas_mat[i, -1] = 1.0
    flags = df[PAW_FLAGS].apply(pd.to_numeric, errors='coerce').fillna(0.0).to_numpy(dtype=np.float64)
    y = df['Pawpularity'].to_numpy(dtype=np.float64)
    folds = df['fold'].to_numpy(dtype=int)
    clusters = df['cluster'].astype(str).to_numpy()
    n = len(df)

    def oof_mean():
        pred = np.empty(n)
        for f in sorted(set(folds)):
            tr = folds != f
            pred[folds == f] = float(y[tr].mean())
        return pred

    def oof_ridge(Xmat, alpha=10.0):
        pred = np.empty(n)
        for f in sorted(set(folds)):
            tr = folds != f
            va = folds == f
            sc = StandardScaler().fit(Xmat[tr])
            m = Ridge(alpha=alpha).fit(sc.transform(Xmat[tr]), y[tr])
            pred[va] = np.clip(m.predict(sc.transform(Xmat[va])), 0.0, 100.0)
        return pred

    def oof_lgbm(Xmat):
        pred = np.empty(n)
        for f in sorted(set(folds)):
            tr = folds != f
            va = folds == f
            params = {
                'objective': 'regression', 'num_leaves': 7, 'learning_rate': 0.05,
                'min_data_in_leaf': 10, 'n_estimators': 25, 'verbose': -1,
                'deterministic': True, 'force_row_wise': True, 'num_threads': 1,
                'seed': int(seed) + 31, 'feature_fraction': 0.8, 'bagging_fraction': 0.8,
                'bagging_freq': 1, 'lambda_l2': 2.0,
            }
            model = lgb.LGBMRegressor(**params)
            model.fit(Xmat[tr], y[tr])
            pred[va] = np.clip(model.predict(Xmat[va]), 0.0, 100.0)
        return pred

    preds = {
        'mean_baseline': oof_mean(),
        'flags_only_ridge': oof_ridge(flags),
        'canvas_only_ridge': oof_ridge(canvas_mat),
        'flags_plus_canvas_ridge': oof_ridge(np.column_stack([flags, canvas_mat])),
        'flags_plus_canvas_lgbm': oof_lgbm(np.column_stack([flags, canvas_mat])),
    }
    ablation = []
    for name, pred in preds.items():
        m = _reg_metrics(y, pred)
        ablation.append({'name': name, **m})
    primary = 'flags_plus_canvas_ridge'
    primary_pred = preds[primary]
    primary_metrics = _reg_metrics(y, primary_pred)

    def _sp(idx):
        if len(np.unique(clusters[idx])) < 2:
            return None
        return ev.safe_spearman(primary_pred[idx], y[idx])

    boot = ev.bootstrap_grouped_ci(y, _sp, clusters, n_boot=N_BOOTSTRAP, seed=seed)
    gate_passed = bool((primary_metrics['spearman'] >= 0.15) or
                       (primary_metrics['r2'] is not None and primary_metrics['r2'] >= 0.03))
    result = {
        'provenance': provenance,
        'target': 'Pawpularity score 0-100 (photo appeal proxy, not adoption)',
        'split': 'artifacts/folds_pawpularity.csv fold (dHash cluster group); n=%d clusters=%d' % (
            n, len(set(clusters))),
        'features': {
            'flags': PAW_FLAGS,
            'canvas': ft.IMAGE_FEATURE_NAMES + ['has_image'],
            'canvas_formula': 'PIL/canvas RGB -> luma 601; thumbnail max edge 256 bilinear; mean/std/percentiles/gradients/center-vs-edge/saturation/colorfulness/dHash popcount',
        },
        'ablation': ablation,
        'primary_candidate': primary,
        'metrics': {'spearman': primary_metrics['spearman'], 'r2': primary_metrics['r2'],
                    'mae': primary_metrics['mae'],
                    'spearman_bootstrap_ci95_grouped_by_cluster': boot},
        'gate': {
            'rule': 'holdout Spearman >= 0.15 OR R2 >= 0.03 (PRD M2)',
            'spearman': primary_metrics['spearman'], 'r2': primary_metrics['r2'],
            'passed': gate_passed,
            'decision': 'export_ranker' if gate_passed else 'diagnostics_only',
        },
        'heavy_features_offline': {
            'status': 'PENDING_DATASET',
            'note': 'Pawpularity fixture has no Vision/Sentiment JSON or embedding model offline; flags-only is metadata unavailable at owner upload; no unmeasured gain claimed',
        },
        'exported': False,
        'y_true': [float(v) for v in y],
        'y_pred': [float(v) for v in primary_pred],
    }
    rel_path = None
    if gate_passed:
        # fit primary candidate on all rows and export compact linear artifact
        Xall = np.column_stack([flags, canvas_mat])
        sc = StandardScaler().fit(Xall)
        reg = Ridge(alpha=10.0).fit(sc.transform(Xall), y)
        artifact = {
            'model_id': 'pawpilot-photo-ranker',
            'format': 'json-linear',
            'schema_version': '1.0.0',
            'feature_contract_version': contract['feature_contract_version'],
            'feature_contract_hash': contract['content_hash'],
            'feature_order': PAW_FLAGS + ft.IMAGE_FEATURE_NAMES + ['has_image'],
            'mean': [float(v) for v in sc.mean_],
            'scale': [float(v) for v in sc.scale_],
            'coef': [float(v) for v in reg.coef_],
            'intercept': float(reg.intercept_),
            'clip': [0.0, 100.0],
            'seed': int(seed),
            'gate_metrics': {'spearman': primary_metrics['spearman'], 'r2': primary_metrics['r2']},
        }
        ap = os.path.join(out_dir, 'models', 'pawpilot-photo-ranker.json')
        rel_path = os.path.relpath(ap, ROOT).replace(os.sep, '/')
        ex.write_json(ap, artifact, compact=True, sort_keys=True)
        t0 = time.perf_counter()
        z = sc.transform(Xall[:1])
        for _ in range(2000):
            float(np.clip((z @ reg.coef_ + reg.intercept_)[0], 0.0, 100.0))
        lat = (time.perf_counter() - t0) * 1000.0 / 2000
        meta = ex.build_metadata(
            model_id='pawpilot-photo-ranker', artifact_path=ap, rel_path=rel_path,
            contract=contract, head='photo_ranker', target_name='Pawpularity photo score',
            unit='score_0_100',
            definition='linear ranker on deterministic canvas diagnoses + 12 photo flags; gated by cluster holdout Spearman/R2',
            source='synthetic' if fixture else 'starter-pawpularity', rows=int(n),
            dataset_sha256=dataset_sha,
            license_note=('FIXTURE_SYNTHETIC only; '
                          + ('real starter Pawpularity metrics PENDING_DATASET'
                             if fixture else 'competition data, weights only')),
            metrics={'mae_rm': None, 'qwk': None, 'roc_auc': None,
                     'spearman': primary_metrics['spearman'], 'calibration_ece': None},
            latency_ms=round(lat, 6), status='validated' if gate_passed else 'planned',
            execution='browser-js-linear', artifact_format='json-linear')
        ex.write_json(os.path.join(out_dir, 'model_metadata_m2.json'), meta)
        result['exported'] = True
        result['artifact'] = {
            'path': rel_path, 'sha256': 'sha256:' + ex.sha256_file(ap),
            'uncompressed_bytes': os.path.getsize(ap), 'compressed_bytes': ex.gzip9_bytes(ap),
            'latency_ms': round(lat, 6),
        }
    return result


# ---------------------------------------------------------------------------
# M3 same-pet verifier evaluation
# ---------------------------------------------------------------------------

PAIR_FEATURES = ['hamming', 'brightness_diff', 'contrast_diff', 'sharpness_diff',
                 'saturation_diff', 'colorfulness_diff', 'center_edge_ratio_diff',
                 'aspect_ratio_diff', 'popcount_diff', 'width_diff', 'height_diff']


def _popcount_u64(arr):
    x = np.asarray(arr, dtype=np.uint64)
    x = x - ((x >> np.uint64(1)) & np.uint64(0x5555555555555555))
    x = (x & np.uint64(0x3333333333333333)) + ((x >> np.uint64(2)) & np.uint64(0x3333333333333333))
    x = (x + (x >> np.uint64(4))) & np.uint64(0x0F0F0F0F0F0F0F0F)
    return ((x * np.uint64(0x0101010101010101)) >> np.uint64(56)).astype(np.uint8)


def _tpr_at_fpr(y_true, score, max_fpr=0.02):
    fpr_c, tpr_c, _ = roc_curve(y_true, score)
    mask = fpr_c <= max_fpr
    return float(tpr_c[mask].max()) if mask.any() else 0.0


def evaluate_m3(image_records, df, seed, out_dir, contract, dataset_sha, fixture):
    pet_fold = dict(zip(df['PetID'].astype(str), df['fold'].astype(int)))
    recs = [r for r in (image_records or []) if r.get('pet_id') in pet_fold]
    n_img = len(recs)
    # bound the all-pairs O(n^2) upper-triangle on the real dataset (80k+ images) while keeping multi-photo pets
    MAX_M3_IMAGES = 4000
    sampled_images = False
    if n_img > MAX_M3_IMAGES:
        by_pet = {}
        for idx, rec in enumerate(recs):
            by_pet.setdefault(rec['pet_id'], []).append(idx)
        pet_order = np.random.default_rng(seed).permutation(len(by_pet))
        chosen = []
        for pj in pet_order:
            idxs = by_pet[sorted(by_pet)[int(pj)]]
            if chosen and len(chosen) + len(idxs) > MAX_M3_IMAGES:
                continue
            chosen.extend(idxs)
            if len(chosen) >= MAX_M3_IMAGES:
                break
        recs = [recs[i] for i in sorted(chosen)]
        n_img = len(recs)
        sampled_images = True
    result = {
        'status': 'PENDING_DATASET_INSUFFICIENT_FIXTURE_POSITIVES',
        'note': ('fixture has only 5 positive same-PetID image pairs (5 pets with 2 photos); '
                 'ROC-AUC/TPR@FPR<=2% below are descriptive with n_pos=5, not a field calibration'),
        'n_images': n_img, 'n_pets': len({r['pet_id'] for r in recs}),
        'n_pos': 0, 'n_neg': 0, 'pair_features': PAIR_FEATURES,
        'image_sampling_cap': MAX_M3_IMAGES, 'image_sampling_applied': sampled_images
    }
    if n_img < 3:
        return result
    hashes = np.asarray([r['dhash'] for r in recs], dtype=np.uint64)
    feats = np.asarray([[r[k] for k in ft.IMAGE_FEATURE_NAMES] for r in recs], dtype=np.float64)
    pids = np.asarray([r['pet_id'] for r in recs])
    folds_img = np.asarray([pet_fold[p] for p in pids], dtype=int)
    idx_i, idx_j = np.triu_indices(n_img, 1)
    same = pids[idx_i] == pids[idx_j]
    fold_consistent = folds_img[idx_i] == folds_img[idx_j]
    pos_all = np.flatnonzero(fold_consistent & same)
    neg_all = np.flatnonzero(fold_consistent & ~same)
    if len(pos_all) == 0:
        result['note'] = 'fixture has no same-PetID image pairs in held-out folds'
        return result
    rng = np.random.default_rng(seed)
    max_neg = 5000
    if len(neg_all) > max_neg:
        neg_all = np.sort(rng.choice(neg_all, size=max_neg, replace=False))
    keep = np.sort(np.concatenate([pos_all, neg_all]))
    ii, jj = idx_i[keep], idx_j[keep]
    y_pair = same[keep].astype(int)
    ham = _popcount_u64(hashes[ii] ^ hashes[jj]).astype(np.int32)
    fi, fj = feats[ii], feats[jj]
    fp = np.column_stack([
        ham,
        np.abs(fi[:, 3] - fj[:, 3]),
        np.abs(fi[:, 5] - fj[:, 5]),
        np.abs(fi[:, 6] - fj[:, 6]),
        np.abs(fi[:, 12] - fj[:, 12]),
        np.abs(fi[:, 13] - fj[:, 13]),
        np.abs(fi[:, 11] - fj[:, 11]),
        np.abs(fi[:, 2] - fj[:, 2]),
        np.abs(fi[:, 14] - fj[:, 14]),
        np.abs(fi[:, 0] - fj[:, 0]),
        np.abs(fi[:, 1] - fj[:, 1]),
    ])
    folds_pair = folds_img[ii]
    pos_mask = y_pair == 1
    neg_mask = y_pair == 0
    rule_tpr = float(np.mean(ham[pos_mask] <= 6))
    rule_fpr = float(np.mean(ham[neg_mask] <= 6))
    ham_auc = float(roc_auc_score(y_pair, -ham))
    ham_tpr2 = _tpr_at_fpr(y_pair, -ham, 0.02)
    oof_score = np.zeros(len(y_pair))
    per_fold_threshold = {}
    for f in sorted(set(folds_pair)):
        tr = folds_pair != f
        va = folds_pair == f
        if not va.any():
            continue
        if len(np.unique(y_pair[tr])) < 2:
            oof_score[va] = 0.0
            per_fold_threshold[str(int(f))] = 0.0
            continue
        sc = StandardScaler().fit(fp[tr])
        clf = LogisticRegression(alpha=1.0, max_iter=2000, class_weight='balanced',
                                 random_state=seed).fit(sc.transform(fp[tr]), y_pair[tr])
        oof_score[va] = clf.predict_proba(sc.transform(fp[va]))[:, 1]
        neg_scores = oof_score[tr][y_pair[tr] == 0]
        thr = float(np.quantile(neg_scores, 0.98, method='higher')) if len(neg_scores) else 1.0
        per_fold_threshold[str(int(f))] = thr
    pred_lr = np.zeros(len(y_pair), dtype=int)
    for f in sorted(set(folds_pair)):
        va = folds_pair == f
        pred_lr[va] = (oof_score[va] >= per_fold_threshold.get(str(int(f)), 1.0)).astype(int)
    lr_tpr = float(np.mean(pred_lr[pos_mask])) if pos_mask.any() else None
    lr_fpr = float(np.mean(pred_lr[neg_mask])) if neg_mask.any() else None
    lr_auc = float(roc_auc_score(y_pair, oof_score))
    lr_tpr2 = _tpr_at_fpr(y_pair, oof_score, 0.02)
    pred_ham = np.zeros(len(y_pair), dtype=int)
    ham_thresholds = {}
    for f in sorted(set(folds_pair)):
        tr = folds_pair != f
        va = folds_pair == f
        neg_tr = ham[tr & (y_pair == 0)]
        thr = 6 if len(neg_tr) == 0 else int(np.quantile(neg_tr, 0.02, method='lower'))
        ham_thresholds[str(int(f))] = thr
        pred_ham[va] = (ham[va] <= thr).astype(int)
    ham_cal_tpr = float(np.mean(pred_ham[pos_mask]))
    ham_cal_fpr = float(np.mean(pred_ham[neg_mask]))
    hist_bins = list(range(65))
    result.update({
        'status': 'INSUFFICIENT_POSITIVES_FIXTURE_DESCRIPTIVE_ONLY',
        'n_images': n_img, 'n_pets': len(set(pids)),
        'n_pos': int(pos_mask.sum()), 'n_neg': int(neg_mask.sum()),
        'image_sampling_cap': MAX_M3_IMAGES, 'image_sampling_applied': sampled_images,
        'dhash_hamming_rule_le6': {
            'threshold': 6, 'tpr': rule_tpr, 'fpr': rule_fpr,
            'tp': int(np.sum((ham <= 6) & pos_mask)),
            'fp': int(np.sum((ham <= 6) & neg_mask)),
        },
        'dhash_hamming_only': {
            'roc_auc': ham_auc,
            'tpr_at_fpr_le_2pct_roc': ham_tpr2,
            'per_fold_calibrated_threshold_fpr2': ham_thresholds,
            'tpr_per_fold_calibration': ham_cal_tpr,
            'fpr_per_fold_calibration': ham_cal_fpr,
        },
        'features_logistic_heldout_petid': {
            'roc_auc': lr_auc,
            'tpr_at_fpr_le_2pct_roc': lr_tpr2,
            'tpr_per_fold_calibration': lr_tpr,
            'fpr_per_fold_calibration': lr_fpr,
            'per_fold_threshold': per_fold_threshold,
        },
        'hist': {
            'bins': hist_bins,
            'pos_counts': np.bincount(ham[pos_mask], minlength=65).tolist(),
            'neg_counts': np.bincount(ham[neg_mask], minlength=65).tolist(),
        },
        'threshold_point': {
            'roc_auc': lr_auc, 'tpr_at_fpr_2pct': lr_tpr2,
            'hamming_rule_tpr': rule_tpr, 'hamming_rule_fpr': rule_fpr,
        },
    })
    m3_artifact = {
        'model_id': 'pawpilot-same-pet-verifier',
        'format': 'json-linear',
        'schema_version': '1.0.0',
        'feature_contract_version': contract['feature_contract_version'],
        'feature_contract_hash': contract['content_hash'],
        'seed': int(seed),
        'hamming_near_dup_max': 6,
        'same_pet_min': 0.60,
        'pair_features': PAIR_FEATURES,
        'same_pet_score_formula': '1 - hamming/64 (64-bit dHash; features listed for real-label calibration)',
        'weights': None,
        'calibration_status': 'PENDING_DATASET_INSUFFICIENT_FIXTURE_POSITIVES',
        'fixture_n_pos_pairs': int(pos_mask.sum()),
    }
    ap = os.path.join(out_dir, 'models', 'pawpilot-same-pet-verifier.json')
    rel_path = os.path.relpath(ap, ROOT).replace(os.sep, '/')
    ex.write_json(ap, m3_artifact, compact=True, sort_keys=True)
    meta = ex.build_metadata(
        model_id='pawpilot-same-pet-verifier', artifact_path=ap, rel_path=rel_path,
        contract=contract, head='same_pet_verifier',
        target_name='same-pet check-in verification',
        unit='probability',
        definition='dHash Hamming <= 6 recycled-photo rule + pair features; classifier weights pending real PetID pairs',
        source='synthetic' if fixture else 'starter-adoption-prediction',
        rows=None, dataset_sha256=dataset_sha,
        license_note=('FIXTURE_SYNTHETIC deterministic rule config; real same-pet pairs PENDING_DATASET; no raw rows'
                      if fixture else 'competition data, rule config only'),
        metrics={'mae_rm': None, 'qwk': None, 'roc_auc': None, 'spearman': None,
                 'calibration_ece': None},
        latency_ms=0.0, status='planned', execution='browser-js-linear',
        artifact_format='json-linear')
    ex.write_json(os.path.join(out_dir, 'model_metadata_m3.json'), meta)
    result['artifact'] = {
        'path': rel_path, 'sha256': 'sha256:' + ex.sha256_file(ap),
        'uncompressed_bytes': os.path.getsize(ap), 'compressed_bytes': ex.gzip9_bytes(ap),
    }
    return result


# ---------------------------------------------------------------------------
# Negative control: permuted labels must show no signal
# ---------------------------------------------------------------------------

def run_negative_control(X, y_speed, qty, folds, seed=42, n_perm=3):
    """Permute feature rows (labels fixed); the pipeline must show no signal."""
    results = []
    cost_obs = DAYS[y_speed] * DAILY_COST_RM * qty
    n = len(y_speed)
    y_long = (y_speed == 4).astype(int)
    for p in range(n_perm):
        rng = np.random.default_rng(seed + p)
        perm = rng.permutation(n)
        Xp = X[perm].copy()
        oof_cost = np.empty(n)
        oof_long = np.empty(n)
        oof_probs = np.zeros((n, 5))
        oof_class = np.zeros(n, dtype=int)
        med_pred = np.empty(n)
        for f in sorted(set(int(v) for v in folds)):
            tr = folds != f
            va = folds == f
            med_pred[va] = float(np.median(cost_obs[tr]))
            ord_b = _fit_ord(Xp[tr], y_speed[tr], seed + 100 + p)
            probs = ord_b.predict(Xp[va])
            oof_probs[va] = probs
            oof_cost[va] = (probs @ DAYS) * DAILY_COST_RM * Xp[va, contract_feature_index(ft.load_contract(), 'quantity')]
            oof_class[va] = np.argmax(probs, axis=1)
            bin_b, prior = _fit_bin(Xp[tr], y_long[tr], seed + 100 + p)
            oof_long[va] = 1.0 / (1.0 + np.exp(-_bin_raw(bin_b, prior, Xp[va])))
        mae = float(np.mean(np.abs(oof_cost - cost_obs)))
        mae_med = float(np.mean(np.abs(med_pred - cost_obs)))
        results.append(ev._jsonable({
            'permutation': p,
            'mae_rm': mae,
            'median_baseline_mae_rm': mae_med,
            'relative_improvement_vs_median': (mae_med - mae) / mae_med if mae_med else None,
            'roc_auc_long_stay': ev.safe_auc(y_long, oof_long),
            'qwk': float(ev.cohen_kappa_score(y_speed, oof_class, labels=[0, 1, 2, 3, 4], weights='quadratic')),
            'spearman': ev.safe_spearman(oof_cost, cost_obs),
            'log_loss_ordinal': ev.log_loss_safe(y_speed, oof_probs),
        }))
    def agg(key):
        vals = [r[key] for r in results if r[key] is not None]
        return {'mean': float(np.mean(vals)) if vals else None,
                'std': float(np.std(vals)) if vals else None}
    return {'provenance': 'NEGATIVE_CONTROL_PERMUTED_FEATURE_ROWS',
            'n_permutations': n_perm,
            'expected': 'ROC-AUC ~0.5, relative improvement vs median <= 0.20, Spearman ~0',
            'runs': results,
            'summary': {k: agg(k) for k in ('mae_rm', 'relative_improvement_vs_median',
                                            'roc_auc_long_stay', 'qwk', 'spearman')}}


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser(description='Train/evaluate/export PawPilot models.')
    ap.add_argument('--fixture', action='store_true')
    ap.add_argument('--dataset-root', default='datasets')
    ap.add_argument('--seed', type=int, default=42)
    ap.add_argument('--out', default='artifacts')
    ap.add_argument('--no-parity', action='store_true', help='skip Node parity pin (debug only)')
    args = ap.parse_args()
    seed = int(args.seed)
    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)
    fixture = bool(args.fixture)
    provenance = 'FIXTURE_SYNTHETIC' if fixture else 'REAL'
    dataset_root = os.path.abspath(args.dataset_root)

    contract = ft.load_contract()
    # frozen fold files must match manifest (never modified here)
    with open(os.path.join(out_dir, 'folds_manifest.json'), encoding='utf-8') as fh:
        manifest = json.load(fh)
    fold_hashes = {}
    for key, fname in (('adoption', 'folds_adoption.csv'), ('pawpularity', 'folds_pawpularity.csv')):
        p = os.path.join(out_dir, fname)
        actual = ft.hash_file(p)
        if actual != manifest['files'][key]['sha256']:
            raise SystemExit(f'{fname} sha256 changed: {actual} != manifest')
        fold_hashes[key] = actual
    manifest_sha = ft.hash_file(os.path.join(out_dir, 'folds_manifest.json'))

    adopt = ft.load_adoption(dataset_root, fixture, out_dir, contract)
    df = adopt['train']
    X = adopt['X']
    raws = adopt['raws']
    y_speed = df['AdoptionSpeed'].to_numpy(dtype=int)
    folds = df['fold'].to_numpy(dtype=int)
    folds_strat = df['fold_stratified'].to_numpy(dtype=int)
    groups = df['RescuerID'].astype(str).to_numpy()
    qty = X[:, contract_feature_index(contract, 'quantity')].astype(np.float64)
    cost_obs = DAYS[y_speed] * DAILY_COST_RM * qty
    y_long = (y_speed == 4).astype(int)
    with open(os.path.join(out_dir, 'data_audit_summary.json'), encoding='utf-8') as fh:
        eda = json.load(fh)
    adopt_csv_sha = 'sha256:' + eda['meta']['inputs_sha256']['adoption_train_csv']
    paw_csv_sha = 'sha256:' + eda['meta']['inputs_sha256']['pawpularity_train_csv']

    image_records, _, _, img_bad = ft.adoption_images(dataset_root, fixture, out_dir)

    # ---- M0 baselines
    median_base = run_median_baseline(y_speed, cost_obs, folds)
    lookup_pred = run_age_species_lookup(X, cost_obs, folds)
    fixed_mae = float(np.mean(np.abs(ev.PRD_MEDIAN_RM - cost_obs)))
    m0_quick = quick_metrics(y_speed, cost_obs, median_base['pred_cost'],
                             median_base['probs'], median_base['long_prob'],
                             median_base['class_pred'])
    lookup_quick = {
        'mae_rm': float(np.mean(np.abs(lookup_pred - cost_obs))),
        'spearman': ev.safe_spearman(lookup_pred, cost_obs),
    }

    # ---- M3 grouped primary LightGBM (honest)
    t0 = time.time()
    main_oof = run_m1_cv(X, y_speed, cost_obs, folds, contract, seed)
    print(f'M1 grouped nested CV done ({time.time() - t0:.1f}s)')
    main_summary = ev.summarize_cost_and_risk(
        y_speed, cost_obs, main_oof['oof_cost'], main_oof['oof_probs'],
        main_oof['oof_long'], main_oof['oof_class'], groups, folds,
        p10=main_oof['oof_p10'], p90=main_oof['oof_p90'], seed=seed, n_boot=N_BOOTSTRAP)
    m3_quick = quick_metrics(y_speed, cost_obs, main_oof['oof_cost'], main_oof['oof_probs'],
                             main_oof['oof_long'], main_oof['oof_class'])

    # ---- ablation: M1 logistic/ridge, M2 stratified diagnostic, M4 +text/photo/TE
    linear_oof = run_linear_cv(X, y_speed, cost_obs, folds, seed)
    linear_quick = quick_metrics(y_speed, cost_obs, linear_oof['oof_cost'],
                                 linear_oof['oof_probs'], linear_oof['oof_long'],
                                 linear_oof['oof_class'])

    t0 = time.time()
    strat_oof = run_m1_cv(X, y_speed, cost_obs, folds_strat, contract, seed)
    print(f'M2 stratified diagnostic done ({time.time() - t0:.1f}s)')
    strat_quick = quick_metrics(y_speed, cost_obs, strat_oof['oof_cost'],
                                strat_oof['oof_probs'], strat_oof['oof_long'],
                                strat_oof['oof_class'])

    t0 = time.time()
    extra_builder = make_extra_builder(df, X, image_records, y_speed, seed)
    m4_oof = run_m1_cv(X, y_speed, cost_obs, folds, contract, seed, extra_builder=extra_builder)
    print(f'M4 +text/photo/rescuerTE done ({time.time() - t0:.1f}s)')
    m4_quick = quick_metrics(y_speed, cost_obs, m4_oof['oof_cost'], m4_oof['oof_probs'],
                             m4_oof['oof_long'], m4_oof['oof_class'])

    t0 = time.time()
    strat_te_oof = run_m1_cv(X, y_speed, cost_obs, folds_strat, contract, seed,
                             extra_builder=extra_builder)
    print(f'M2b stratified + extra features diagnostic done ({time.time() - t0:.1f}s)')
    strat_te_quick = quick_metrics(y_speed, cost_obs, strat_te_oof['oof_cost'],
                                   strat_te_oof['oof_probs'], strat_te_oof['oof_long'],
                                   strat_te_oof['oof_class'])

    ablation = [
        {'name': 'M0_median_population', 'description': 'in-fold population median cost (RM)',
         'features': 'none', 'diagnostic': False, **m0_quick},
        {'name': 'M0b_age_species_lookup', 'description': 'in-fold median cost by species x age band',
         'features': 'species_code, age_months band', 'diagnostic': False, **lookup_quick},
        {'name': 'M1_logistic_ridge', 'description': 'Ridge cost + multinomial LogReg ordinal + binary LogReg long-stay',
         'features': '24 contract features (in-fold scaler)', 'diagnostic': False, **linear_quick},
        {'name': 'M2_lightgbm_stratified', 'description': 'LightGBM on fold_stratified (same RescuerID in train/val) - DIAGNOSTIC ONLY',
         'features': '24 contract features', 'diagnostic': True, **strat_quick},
        {'name': 'M2b_lightgbm_stratified_text_te', 'description': 'LightGBM + text/photo + in-fold RescuerID TE on stratified folds - DIAGNOSTIC ONLY',
         'features': '24 contract + TF-IDF/SVD + photo canvas + RescuerID TE', 'diagnostic': True, **strat_te_quick},
        {'name': 'M3_lightgbm_grouped', 'description': 'LightGBM on fold grouped by RescuerID (honest primary)',
         'features': '24 contract features', 'diagnostic': False, **m3_quick},
        {'name': 'M4_lightgbm_text_photo_te', 'description': 'LightGBM + Description TF-IDF/SVD + photo canvas + in-fold RescuerID target encoding (m=10)',
         'features': '24 contract + TF-IDF/SVD(4) + 16 photo canvas + RescuerID TE', 'diagnostic': False, **m4_quick},
    ]

    # ---- leakage gap
    leakage_ref = manifest.get('leakage_demo', {})
    leakage_gap = {
        'same_scheme_grouped_vs_stratified': {
            'grouped': {'mae_rm': m3_quick['mae_rm'], 'qwk': m3_quick['qwk'],
                        'roc_auc_long_stay': m3_quick['roc_auc_long_stay'],
                        'log_loss_ordinal': m3_quick['log_loss_ordinal']},
            'stratified_diagnostic': {'mae_rm': strat_quick['mae_rm'], 'qwk': strat_quick['qwk'],
                                      'roc_auc_long_stay': strat_quick['roc_auc_long_stay'],
                                      'log_loss_ordinal': strat_quick['log_loss_ordinal']},
            'gap_stratified_minus_grouped': {
                'mae_rm': strat_quick['mae_rm'] - m3_quick['mae_rm'],
                'qwk': (strat_quick['qwk'] - m3_quick['qwk']) if strat_quick.get('qwk') is not None and m3_quick.get('qwk') is not None else None,
                'roc_auc_long_stay': (strat_quick['roc_auc_long_stay'] - m3_quick['roc_auc_long_stay']) if strat_quick.get('roc_auc_long_stay') is not None and m3_quick.get('roc_auc_long_stay') is not None else None,
            },
        },
        'rescuer_te_variant_grouped_vs_stratified': {
            'grouped_M4': {'mae_rm': m4_quick['mae_rm'], 'qwk': m4_quick['qwk'],
                           'roc_auc_long_stay': m4_quick['roc_auc_long_stay'],
                           'log_loss_ordinal': m4_quick['log_loss_ordinal']},
            'stratified_same_features': {'mae_rm': strat_te_quick['mae_rm'], 'qwk': strat_te_quick['qwk'],
                                         'roc_auc_long_stay': strat_te_quick['roc_auc_long_stay'],
                                         'log_loss_ordinal': strat_te_quick['log_loss_ordinal']},
            'gap_stratified_minus_grouped': {
                'mae_rm': strat_te_quick['mae_rm'] - m4_quick['mae_rm'],
                'qwk': strat_te_quick['qwk'] - m4_quick['qwk'],
                'roc_auc_long_stay': (strat_te_quick['roc_auc_long_stay'] - m4_quick['roc_auc_long_stay'])
                if strat_te_quick.get('roc_auc_long_stay') is not None and m4_quick.get('roc_auc_long_stay') is not None else None,
            },
        },
        'reference_diagnostic_folds_manifest': {
            'grouped': leakage_ref.get('grouped_fold_honest', {}).get('oof_roc_auc'),
            'stratified': leakage_ref.get('stratified_fold_honest', {}).get('oof_roc_auc'),
            'leaky_transform_fit_on_all_rows': leakage_ref.get('grouped_fold_leaky_train_plus_val_transform', {}).get('oof_roc_auc'),
            'gap_stratified_minus_grouped': leakage_ref.get('gap_stratified_minus_grouped'),
            'gap_leaky_minus_grouped': leakage_ref.get('gap_leaky_minus_honest_grouped'),
            'note': 'diagnostic only (splits.py LogisticRegression + RescuerID TE); our M2b/M4 rows above apply in-fold transforms to the full model',
        },
    }

    # ---- M1 gate vs PRD baselines
    median_base_mae = m0_quick['mae_rm']
    rel_impr = (median_base_mae - m3_quick['mae_rm']) / median_base_mae if median_base_mae else None
    gate_m1_passed = bool(rel_impr is not None and rel_impr >= 0.20)
    holdout_rel_error = m3_quick['mae_rm'] / float(cost_obs.mean()) if cost_obs.mean() else None
    m1_gate = {
        'median_baseline_mae_rm': median_base_mae,
        'age_species_lookup_mae_rm': lookup_quick['mae_rm'],
        'prd_constant_384_972_mae_rm': fixed_mae,
        'model_mae_rm': m3_quick['mae_rm'],
        'relative_improvement_vs_median': rel_impr,
        'threshold_relative_improvement': 0.20,
        'passed_beats_median_by_20pct': gate_m1_passed,
        'holdout_error_relative_to_mean_cost': holdout_rel_error,
        'prd_holdout_error_target_le_25pct': bool(holdout_rel_error is not None and holdout_rel_error <= 0.25),
        'decision': ('ship_personalised_cost' if gate_m1_passed else
                     'fallback_honest_PRD_section13: paid report re-scoped to photo/card + care checklist; keep cost model as estimate with band only'),
        'sensitivity_daily_cost_rm': {
            str(d): {
                'mae_rm': m3_quick['mae_rm'] * (d / DAILY_COST_RM),
                'median_baseline_mae_rm': median_base_mae * (d / DAILY_COST_RM),
                'note': 'linear scaling because ordinal probabilities are independent of daily cost',
            } for d in (4, 6, 10)
        },
    }

    # ---- M2 photo ranker
    paw = ft.load_pawpularity(dataset_root, fixture, out_dir, contract)
    m2 = train_m2(paw, seed, out_dir, contract, fixture, provenance, paw_csv_sha)

    # ---- M3 same-pet verifier
    m3 = evaluate_m3(image_records, df, seed, out_dir, contract, adopt_csv_sha, fixture)

    # ---- M4 deterministic abuse rules stress test
    m4 = ev.stress_test_abuse(seed)

    # ---- error slices
    slices = ev.error_slices(df, X, y_speed, cost_obs, main_oof['oof_cost'],
                             main_oof['oof_long'], image_records=image_records,
                             p10=main_oof['oof_p10'], p90=main_oof['oof_p90'])

    # ---- negative control
    neg_ctrl = run_negative_control(X, y_speed, qty, folds, seed=seed, n_perm=3)

    # ---- final production M1 artifact (trained on all rows, calibrated via OOF folds)
    final_cal = _inner_calibration(X, y_speed, folds, np.arange(len(y_speed)), seed, None)
    ord_all = _fit_ord(X, y_speed, seed)
    bin_all, prior_all = _fit_bin(X, (y_long == 1).astype(int), seed)
    abs_res = np.abs(cost_obs - main_oof['oof_cost'])
    conformal = {
        'q80': float(np.quantile(abs_res, 0.8, method='higher')),
        'q90': float(np.quantile(abs_res, 0.9, method='higher')),
    }
    if bin_all is None:
        bin_for_art = _DummyBinaryBooster(prior_all)
        artifact = ex.build_m1_artifact(ord_all, bin_for_art, contract, seed,
                                        final_cal['temperature'], 1.0,
                                        math.log(max(prior_all, 1e-6) / max(1 - prior_all, 1e-6)),
                                        conformal, final_cal['thresholds'])
    else:
        artifact = ex.build_m1_artifact(ord_all, bin_all, contract, seed,
                                        final_cal['temperature'], final_cal['platt_a'],
                                        final_cal['platt_b'], conformal, final_cal['thresholds'])
    model_path = os.path.join(out_dir, 'models', 'pawpilot-care-cost-m1.json')
    model_rel = os.path.relpath(model_path, ROOT).replace(os.sep, '/')
    ex.write_json(model_path, artifact, compact=True, sort_keys=True)

    # measure Python evaluator latency on repeated calls
    t0 = time.perf_counter()
    reps = 200
    for _ in range(reps):
        for i in range(min(50, len(X))):
            ex.predict_m1(artifact, X[i])
    py_latency_ms = (time.perf_counter() - t0) * 1000.0 / (reps * min(50, len(X)))

    meta_m1 = ex.build_metadata(
        model_id='pawpilot-care-cost-m1', artifact_path=model_path, rel_path=model_rel,
        contract=contract, head='ordinal_probs',
        target_name='expected care cost until adoption',
        unit='MYR',
        definition='sum over AdoptionSpeed buckets of P(bucket) x DAYS[bucket] x DAILY_COST_RM x quantity; long-stay head = P(AdoptionSpeed=4)',
        source='synthetic' if fixture else 'starter-adoption-prediction',
        rows=int(len(df)), dataset_sha256=adopt_csv_sha,
        license_note=('FIXTURE_SYNTHETIC (not Competition Data); real starter dataset metrics/weights PENDING_DATASET; weights only, no raw rows'
                      if fixture else 'Competition Data, no redistribution; weights only, no raw rows'),
        metrics={
            'mae_rm': m3_quick['mae_rm'],
            'qwk': m3_quick['qwk'],
            'roc_auc': m3_quick['roc_auc_long_stay'],
            'spearman': m3_quick['spearman'],
            'calibration_ece': m3_quick['ece_global_long_stay'],
        },
        latency_ms=round(py_latency_ms, 6),
        status='trained',
        execution='browser-js-gbdt', artifact_format='json-gbdt')
    ex.write_json(os.path.join(out_dir, 'model_metadata.json'), meta_m1)

    # ---- parity gate + pin schemas/parity_vector.json
    parity_summary = None
    parity_error = None
    if not args.no_parity:
        parity_summary, _, _ = vp.run_parity(model_path, update=True, seed=seed)
        print(f"parity pinned: max_abs_diff={parity_summary['max_abs_diff']:.3e}")

    # ---- metrics.json
    metrics = {
        'schema_version': '1.0.0',
        'generated_by': 'src/train.py',
        'provenance': provenance,
        'real_dataset_status': 'PENDING_DATASET' if fixture else 'REAL',
        'command': ('.venv/bin/python src/train.py ' +
                    ('--fixture ' if fixture else '--dataset-root datasets ') +
                    f'--seed {seed} --out artifacts'),
        'seed': seed,
        'versions': {
            'python': sys.version.split()[0],
            'numpy': np.__version__, 'pandas': pd.__version__,
            'lightgbm': lgb.__version__, 'scikit-learn': __import__('sklearn').__version__,
        },
        'inputs': {
            'folds_adoption_sha256': fold_hashes['adoption'],
            'folds_pawpularity_sha256': fold_hashes['pawpularity'],
            'folds_manifest_sha256': manifest_sha,
            'adoption_train_sha256': adopt_csv_sha,
            'pawpularity_train_sha256': paw_csv_sha,
            'fold_rule': manifest.get('fold_rule'),
        },
        'feature_contract': {
            'version': contract['feature_contract_version'],
            'content_hash': contract['content_hash'],
            'n_features': len(contract['features']),
            'feature_order': [f['name'] for f in contract['features']],
        },
        'dataset_audit': {
            'adoption_rows': int(len(df)),
            'adoption_rescuers': int(len(set(groups))),
            'invalid_input_counts': adopt['diag'],
            'image_files': len(image_records),
            'image_unreadable': len(img_bad),
            'pawpularity_rows': int(len(paw['train'])),
        },
        'm1': {
            'target': {
                'ordinal': 'AdoptionSpeed 0..4',
                'days': DAYS.tolist(),
                'daily_cost_rm': DAILY_COST_RM,
                'cost_definition': 'DAYS[AdoptionSpeed] * DAILY_COST_RM * quantity',
                'long_stay': 'AdoptionSpeed == 4',
            },
            'metrics': main_summary,
            'baselines': {
                'in_fold_population_median': m0_quick,
                'age_species_lookup': lookup_quick,
                'prd_constant_384_972_mae_rm': fixed_mae,
            },
            'gate': m1_gate,
            'class_thresholds_per_fold': main_oof['fold_thresholds'],
            'final_artifact_calibration': final_cal,
        },
        'ablation': ablation,
        'leakage_gap': leakage_gap,
        'negative_control': neg_ctrl,
        'm2': m2,
        'm3': m3,
        'm4': m4,
        'error_analysis': slices,
        'artifacts': {
            'm1': {
                'path': model_rel, 'sha256': meta_m1['model_hash'],
                'uncompressed_bytes': meta_m1['artifact']['uncompressed_bytes'],
                'compressed_bytes': meta_m1['artifact']['compressed_bytes'],
                'latency_ms_python_mean': round(py_latency_ms, 6),
            },
            'm3': m3.get('artifact'),
            'm2': m2.get('artifact') if m2.get('exported') else None,
            'metadata_files': ['artifacts/model_metadata.json',
                               'artifacts/model_metadata_m3.json'] +
                              (['artifacts/model_metadata_m2.json'] if m2.get('exported') else []),
            'budgets_bytes': {'m1': 180000, 'm3': 8000, 'total': 256000},
        },
        'parity': parity_summary,
        'commands_for_real_dataset': [
            '.venv/bin/python scripts/data_audit.py --dataset-root datasets --seed 42 --out artifacts',
            '.venv/bin/python scripts/splits.py --dataset-root datasets --seed 42 --out artifacts',
            '.venv/bin/python src/train.py --dataset-root datasets --seed 42 --out artifacts',
            '.venv/bin/python src/verify_parity.py',
        ],
        'limitations': (
            [
                'FIXTURE_SYNTHETIC: all metrics come from the 400-row/80-photo synthetic fixture, not the PetFinder.my starter dataset (3.52 GB, not downloaded).',
                'PENDING_DATASET: real metrics/gates, real same-pet positive pairs, real dHash near-duplicate rate, real abuse priors and real payload latency remain pending until Task 2 download.',
            ] if fixture else [
                'REAL run: metrics/gates are computed on the mounted PetFinder.my starter datasets (Adoption Prediction and Pawpularity); no field fraud/payment data exists.',
                'M4 remains SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE; M3 status/n_pos are reported in metrics.json; no field TPR/FPR is claimed.',
            ]
        ),
    }
    # validate metadata files before writing metrics
    with open(os.path.join(out_dir, 'model_metadata.json'), encoding='utf-8') as fh:
        ex.validate_metadata(json.load(fh))
    ex.write_json(os.path.join(out_dir, 'metrics.json'), ev._jsonable(metrics))

    # ---- figures
    fig_paths = ev.make_model_figures(
        os.path.join(out_dir, 'figures'),
        {
            'y_speed': y_speed, 'y_cost': cost_obs, 'pred_cost': main_oof['oof_cost'],
            'probs': main_oof['oof_probs'], 'long_prob': main_oof['oof_long'],
            'conformal': main_summary['conformal'], 'ablation': ablation,
            'slices': slices,
            'm2': m2, 'm3': m3, 'm4': m4,
        },
        provenance=provenance)
    print('figures:', fig_paths)
    print(f"metrics written: {os.path.join(out_dir, 'metrics.json')}")
    print(f"M1 gate: model MAE={m3_quick['mae_rm']:.2f} vs median {median_base_mae:.2f} "
          f"(rel improvement {rel_impr:.3f}, passed={gate_m1_passed})")
    print(f"M2 gate: Spearman={m2['metrics']['spearman']:.4f} R2={m2['metrics']['r2']:.4f} "
          f"passed={m2['gate']['passed']}")
    print(f"M3: n_pos={m3.get('n_pos')} n_neg={m3.get('n_neg')} status={m3['status']}")
    print(f"artifact M1 gzip-9={meta_m1['artifact']['compressed_bytes']} B "
          f"sha256={meta_m1['model_hash']}")
    return 0


def contract_feature_index(contract, name):
    for f in contract['features']:
        if f['name'] == name:
            return int(f['index'])
    raise KeyError(name)


if __name__ == '__main__':
    raise SystemExit(main())
