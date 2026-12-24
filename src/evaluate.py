#!/usr/bin/env python3
"""Evaluation utilities (Task 5): calibration, QWK thresholds, conformal
intervals, grouped bootstrap, error slices, M4 deterministic abuse rules and
figures. Every metric is computed from real pipeline outputs (fixture mode is
labelled FIXTURE_SYNTHETIC; never quoted as field performance)."""
import json
import os
import sys
import uuid

import numpy as np
import pandas as pd
from jsonschema import Draft202012Validator
from sklearn.metrics import (cohen_kappa_score, log_loss,
                             average_precision_score, roc_auc_score, roc_curve)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(ROOT, 'scripts')
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

DAYS = np.array([0.5, 4.0, 19.0, 60.0, 150.0], dtype=np.float64)
DAILY_COST_RM = 6.0
PRD_MEDIAN_RM = 384.972  # monya1 real-data OOF median prediction, PRD §6 baseline reference
RULE_HIT_ORDER = [
    'nonce_reused', 'dhash_near_duplicate', 'same_pet_below_threshold',
    'rate_limit_exceeded', 'dwell_too_short', 'claim_velocity',
]
ABUSE_THRESHOLDS = {
    'hamming_near_dup_max': 6,
    'same_pet_min': 0.60,
    'dwell_too_short_bucket': 'lt_1s',
    'claim_velocity_review_buckets': ['6_20'],
    'claim_velocity_block_bucket': 'gt_20',
    'rate_limit_bucket': 'high',
    'provenance': 'deterministic-rules; thresholds provisional until PENDING_DATASET calibration',
}


def safe_spearman(a, b):
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    if len(a) < 2 or float(np.std(a)) == 0.0 or float(np.std(b)) == 0.0:
        return None
    try:
        v = float(pd.Series(a).corr(pd.Series(b), method='spearman'))
    except (TypeError, ValueError):
        return None
    return v if np.isfinite(v) else None


def _jsonable(obj):
    if isinstance(obj, dict):
        return {str(k): _jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_jsonable(v) for v in obj]
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating,)):
        v = float(obj)
        return None if not np.isfinite(v) else v
    if isinstance(obj, (np.bool_,)):
        return bool(obj)
    if isinstance(obj, float):
        return None if not np.isfinite(obj) else obj
    return obj


def qwk_from_score(y_true, score, thresholds):
    preds = np.digitize(np.asarray(score, dtype=np.float64), np.sort(thresholds))
    preds = np.clip(preds, 0, 4)
    return float(cohen_kappa_score(np.asarray(y_true, dtype=int), preds,
                                   labels=[0, 1, 2, 3, 4], weights='quadratic'))


def fit_qwk_thresholds(y_true, score):
    """Coordinate ascent over 4 cutpoints, fitted ONLY on the given rows."""
    y_true = np.asarray(y_true, dtype=int)
    score = np.asarray(score, dtype=np.float64)
    best = [0.5, 1.5, 2.5, 3.5]
    if len(y_true) < 5 or len(np.unique(y_true)) < 2:
        return best, qwk_from_score(y_true, score, best)
    best_q = qwk_from_score(y_true, score, best)
    if not np.isfinite(best_q):
        best_q = -1.0
    cand = np.unique(np.quantile(score, np.linspace(0.01, 0.99, 49)))
    for _ in range(2):
        improved = False
        for j in range(4):
            lo = -np.inf if j == 0 else best[j - 1] + 1e-9
            hi = np.inf if j == 3 else best[j + 1] - 1e-9
            for c in cand:
                c = float(c)
                if not (lo < c < hi):
                    continue
                trial = list(best)
                trial[j] = c
                q = qwk_from_score(y_true, score, trial)
                if np.isfinite(q) and q > best_q + 1e-12:
                    best_q = q
                    best = trial
                    improved = True
        if not improved:
            break
    return best, float(best_q)


def ece_binary(y_true, p, n_bins=10):
    y = np.asarray(y_true, dtype=np.float64)
    p = np.asarray(p, dtype=np.float64)
    if len(y) == 0:
        return None
    edges = np.linspace(0.0, 1.0, n_bins + 1)
    idx = np.digitize(p, edges[1:-1], right=False)
    ece = 0.0
    for b in range(n_bins):
        m = idx == b
        if m.any():
            ece += (m.sum() / len(y)) * abs(float(p[m].mean()) - float(y[m].mean()))
    return float(ece)


def ece_per_class(y_true, probs, n_bins=10):
    y_true = np.asarray(y_true, dtype=int)
    probs = np.asarray(probs, dtype=np.float64)
    return {str(k): ece_binary((y_true == k).astype(int), probs[:, k], n_bins)
            for k in range(probs.shape[1])}


def log_loss_safe(y_true, probs):
    y_true = np.asarray(y_true, dtype=int)
    probs = np.clip(np.asarray(probs, dtype=np.float64), 1e-12, 1.0)
    probs = probs / probs.sum(axis=1, keepdims=True)
    return float(log_loss(y_true, probs, labels=[0, 1, 2, 3, 4]))


def brier_multiclass(y_true, probs):
    y_true = np.asarray(y_true, dtype=int)
    probs = np.asarray(probs, dtype=np.float64)
    onehot = np.zeros_like(probs)
    onehot[np.arange(len(y_true)), y_true] = 1.0
    return float(np.mean(np.sum((probs - onehot) ** 2, axis=1)))


def brier_binary(y_true, p):
    y = np.asarray(y_true, dtype=np.float64)
    p = np.asarray(p, dtype=np.float64)
    return float(np.mean((p - y) ** 2))


def safe_auc(y_true, score):
    y = np.asarray(y_true, dtype=int)
    if len(np.unique(y)) < 2:
        return None
    return float(roc_auc_score(y, score))


def bootstrap_grouped_ci(y_true, metric_fn, groups, n_boot=400, seed=42):
    groups = np.asarray(groups)
    uniq = np.unique(groups)
    rng = np.random.default_rng(seed)
    vals = []
    for _ in range(n_boot):
        pick = rng.choice(uniq, size=len(uniq), replace=True)
        idx = np.concatenate([np.flatnonzero(groups == g) for g in pick])
        try:
            v = metric_fn(idx)
        except (ValueError, ZeroDivisionError):
            v = None
        if v is not None and np.isfinite(v):
            vals.append(float(v))
    if not vals:
        return {'point': None, 'ci95': [None, None], 'n_valid': 0}
    point = metric_fn(np.arange(len(y_true)))
    lo, hi = np.percentile(vals, [2.5, 97.5])
    return {'point': float(point) if point is not None and np.isfinite(point) else None,
            'ci95': [float(lo), float(hi)], 'n_valid': len(vals)}


def conformal_report(y_cost, pred_cost, folds, levels=(0.8, 0.9)):
    y_cost = np.asarray(y_cost, dtype=np.float64)
    pred_cost = np.asarray(pred_cost, dtype=np.float64)
    folds = np.asarray(folds)
    abs_res = np.abs(y_cost - pred_cost)
    report = {}
    for level in levels:
        covered = []
        widths = []
        fold_qs = {}
        for f in sorted(np.unique(folds)):
            va = folds == f
            tr = ~va
            if not tr.any() or not va.any():
                continue
            q = float(np.quantile(abs_res[tr], level, method='higher'))
            lo = pred_cost[va] - q
            hi = pred_cost[va] + q
            covered.extend(((y_cost[va] >= lo) & (y_cost[va] <= hi)).astype(int).tolist())
            widths.extend((hi - lo).tolist())
            fold_qs[str(int(f))] = q
        report[str(level)] = {
            'target_coverage': float(level),
            'empirical_coverage': float(np.mean(covered)) if covered else None,
            'mean_width_rm': float(np.mean(widths)) if widths else None,
            'fold_q_rm': fold_qs,
        }
    report['production_q_rm'] = {
        '0.8': float(np.quantile(abs_res, 0.8, method='higher')),
        '0.9': float(np.quantile(abs_res, 0.9, method='higher')),
    }
    return report


def summarize_cost_and_risk(y_speed, y_cost, pred_cost, probs, long_prob, class_pred,
                            groups, folds, p10=None, p90=None, seed=42, n_boot=400):
    """All M1 metrics from OOF arrays. Thresholds are already in-fold predictions."""
    y_speed = np.asarray(y_speed, dtype=int)
    y_cost = np.asarray(y_cost, dtype=np.float64)
    pred_cost = np.asarray(pred_cost, dtype=np.float64)
    probs = np.asarray(probs, dtype=np.float64)
    long_prob = np.asarray(long_prob, dtype=np.float64)
    class_pred = np.asarray(class_pred, dtype=int)
    y_long = (y_speed == 4).astype(int)

    def _mae(idx):
        return float(np.mean(np.abs(pred_cost[idx] - y_cost[idx])))

    def _qwk(idx):
        return float(cohen_kappa_score(y_speed[idx], class_pred[idx],
                                       labels=[0, 1, 2, 3, 4], weights='quadratic'))

    def _auc(idx):
        if len(np.unique(y_long[idx])) < 2:
            return None
        return float(roc_auc_score(y_long[idx], long_prob[idx]))

    def _brier_mc(idx):
        return brier_multiclass(y_speed[idx], probs[idx])

    def _brier_ls(idx):
        return brier_binary(y_long[idx], long_prob[idx])

    def _ece_ls(idx):
        return ece_binary(y_long[idx], long_prob[idx])

    def _logloss(idx):
        return log_loss_safe(y_speed[idx], probs[idx])

    out = {
        'n': int(len(y_speed)),
        'mae_rm': float(np.mean(np.abs(pred_cost - y_cost))),
        'spearman_pred_cost_vs_obs': safe_spearman(pred_cost, y_cost),
        'spearman_expected_class_vs_speed': safe_spearman(probs @ np.arange(5), y_speed),
        'qwk_in_fold_thresholds': float(cohen_kappa_score(y_speed, class_pred, labels=[0, 1, 2, 3, 4], weights='quadratic')),
        'log_loss_ordinal': log_loss_safe(y_speed, probs),
        'brier_multiclass': brier_multiclass(y_speed, probs),
        'brier_long_stay': brier_binary(y_long, long_prob),
        'ece_global_long_stay': ece_binary(y_long, long_prob),
        'ece_per_class_ordinal': ece_per_class(y_speed, probs),
        'roc_auc_long_stay': safe_auc(y_long, long_prob),
        'pr_auc_long_stay': float(average_precision_score(y_long, long_prob)) if len(np.unique(y_long)) == 2 else None,
        'long_stay_base_rate': float(y_long.mean()),
        'mean_observed_cost_rm': float(y_cost.mean()),
        'median_observed_cost_rm': float(np.median(y_cost)),
        'mean_predicted_cost_rm': float(pred_cost.mean()),
        'mae_relative_to_mean_cost': float(np.mean(np.abs(pred_cost - y_cost)) / y_cost.mean()) if y_cost.mean() else None,
    }
    if p10 is not None and p90 is not None:
        p10 = np.asarray(p10, dtype=np.float64)
        p90 = np.asarray(p90, dtype=np.float64)
        out['quantile_band_p10_p90_coverage'] = float(np.mean((y_cost >= p10) & (y_cost <= p90)))
    out['bootstrap_ci95_grouped'] = {
        'groups': 'RescuerID',
        'n_groups': int(len(np.unique(groups))),
        'n_boot': int(n_boot),
        'mae_rm': bootstrap_grouped_ci(y_cost, _mae, groups, n_boot, seed),
        'qwk': bootstrap_grouped_ci(y_speed, _qwk, groups, n_boot, seed),
        'roc_auc_long_stay': bootstrap_grouped_ci(y_long, _auc, groups, n_boot, seed),
        'brier_multiclass': bootstrap_grouped_ci(y_speed, _brier_mc, groups, n_boot, seed),
        'brier_long_stay': bootstrap_grouped_ci(y_long, _brier_ls, groups, n_boot, seed),
        'ece_global_long_stay': bootstrap_grouped_ci(y_long, _ece_ls, groups, n_boot, seed),
        'log_loss_ordinal': bootstrap_grouped_ci(y_speed, _logloss, groups, n_boot, seed),
    }
    out['conformal'] = conformal_report(y_cost, pred_cost, folds)
    return _jsonable(out)


def _slice_metrics(mask, y_speed, y_cost, pred_cost, long_prob, p10=None, p90=None):
    mask = np.asarray(mask, dtype=bool)
    n = int(mask.sum())
    if n == 0:
        return {'n': 0, 'mae_rm': None, 'bias_rm': None, 'obs_mean_rm': None,
                'pred_mean_rm': None, 'long_stay_rate': None, 'roc_auc_long_stay': None,
                'brier_long_stay': None}
    ys = y_speed[mask]
    yc = y_cost[mask]
    pc = pred_cost[mask]
    yl = (ys == 4).astype(int)
    pl = long_prob[mask]
    res = {
        'n': n,
        'mae_rm': float(np.mean(np.abs(pc - yc))),
        'bias_rm': float(np.mean(pc - yc)),
        'obs_mean_rm': float(yc.mean()),
        'pred_mean_rm': float(pc.mean()),
        'long_stay_rate': float(yl.mean()),
        'roc_auc_long_stay': safe_auc(yl, pl),
        'brier_long_stay': brier_binary(yl, pl),
    }
    if p10 is not None and p90 is not None:
        res['p10_p90_coverage'] = float(np.mean((yc >= p10[mask]) & (yc <= p90[mask])))
    return res


def error_slices(df, X, y_speed, y_cost, pred_cost, long_prob, image_records=None,
                 p10=None, p90=None):
    """Segment error analysis using only fields present in the fixture."""
    n = len(df)
    feature_names = ['species_code', 'age_months', 'age_unknown', 'breed_1_id', 'breed_2_id',
                     'has_breed2', 'gender_code', 'color_1_id', 'color_2_id', 'color_3_id',
                     'maturity_size_code', 'fur_length_code', 'vaccinated_code', 'dewormed_code',
                     'sterilised_code', 'health_code', 'quantity', 'fee_rm', 'fee_is_free',
                     'state_id', 'photo_amt', 'video_amt', 'description_len', 'has_description']
    col = {name: X[:, i] for i, name in enumerate(feature_names)}
    slices = {}
    all_mask = np.ones(n, dtype=bool)
    slices['all'] = _slice_metrics(all_mask, y_speed, y_cost, pred_cost, long_prob, p10, p90)
    species_labels = {1.0: 'dog', 2.0: 'cat'}
    for code, label in species_labels.items():
        slices[f'species_{label}'] = _slice_metrics(col['species_code'] == code, y_speed, y_cost,
                                                     pred_cost, long_prob, p10, p90)
    age = col['age_months']
    unknown_age = col['age_unknown'] == 1.0
    slices['age_unknown'] = _slice_metrics(unknown_age, y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['age_young_le12'] = _slice_metrics((~unknown_age) & (age <= 12), y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['age_adult_13_84'] = _slice_metrics((~unknown_age) & (age >= 13) & (age <= 84), y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['age_senior_gt84'] = _slice_metrics((~unknown_age) & (age > 84), y_speed, y_cost, pred_cost, long_prob, p10, p90)
    health = col['health_code']
    slices['health_healthy'] = _slice_metrics(health == 0.0, y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['health_injured'] = _slice_metrics(np.isin(health, [1.0, 2.0]), y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['health_unknown'] = _slice_metrics(health == 3.0, y_speed, y_cost, pred_cost, long_prob, p10, p90)
    counts = df['RescuerID'].astype(str).value_counts()
    rc = df['RescuerID'].astype(str).map(counts).to_numpy()
    slices['rescuer_one_listing'] = _slice_metrics(rc == 1, y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['rescuer_small_le5'] = _slice_metrics(rc <= 5, y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['rescuer_medium_6_9'] = _slice_metrics((rc >= 6) & (rc <= 9), y_speed, y_cost, pred_cost, long_prob, p10, p90)
    slices['rescuer_large_ge10'] = _slice_metrics(rc >= 10, y_speed, y_cost, pred_cost, long_prob, p10, p90)
    states = sorted(set(int(v) for v in col['state_id']))
    for s in states:
        slices[f'state_{s}'] = _slice_metrics(col['state_id'] == s, y_speed, y_cost,
                                              pred_cost, long_prob, p10, p90)
    # photo diagnostics per PetID (first image in sorted filename order)
    image_info = {'available_pets': 0, 'dark_pets': 0, 'blurry_pets': 0, 'no_photo_pets': 0,
                  'dark_luma_threshold': 60.0, 'blurry_sharpness_threshold': 10.0}
    if image_records:
        first = {}
        for rec in image_records:
            pid = rec.get('pet_id')
            if pid and pid not in first:
                first[pid] = rec
        pet_ids = df['PetID'].astype(str).to_numpy()
        dark_mask = np.zeros(n, dtype=bool)
        blur_mask = np.zeros(n, dtype=bool)
        have_mask = np.zeros(n, dtype=bool)
        sharp_vals = np.full(n, np.nan)
        for i, pid in enumerate(pet_ids):
            rec = first.get(pid)
            if rec is None:
                continue
            have_mask[i] = True
            dark_mask[i] = bool(rec.get('is_dark', False))
            blur_mask[i] = bool(rec.get('is_blurry', False))
            sharp_vals[i] = float(rec.get('sharpness', np.nan))
        q25 = float(np.nanpercentile(sharp_vals[have_mask], 25)) if have_mask.any() else None
        low_q = have_mask & (sharp_vals <= q25) if q25 is not None else np.zeros(n, dtype=bool)
        slices['photo_missing'] = _slice_metrics(~have_mask, y_speed, y_cost, pred_cost, long_prob, p10, p90)
        slices['photo_dark'] = _slice_metrics(dark_mask, y_speed, y_cost, pred_cost, long_prob, p10, p90)
        slices['photo_blurry_abs_lt10'] = _slice_metrics(blur_mask, y_speed, y_cost, pred_cost, long_prob, p10, p90)
        slices['photo_low_sharpness_q25'] = _slice_metrics(low_q, y_speed, y_cost, pred_cost, long_prob, p10, p90)
        image_info.update({
            'available_pets': int(have_mask.sum()),
            'dark_pets': int(dark_mask.sum()),
            'blurry_pets': int(blur_mask.sum()),
            'no_photo_pets': int((~have_mask).sum()),
            'sharpness_q25': q25,
        })
    ranked = [(k, v) for k, v in slices.items()
              if k != 'all' and v['n'] >= 20 and v['mae_rm'] is not None]
    ranked.sort(key=lambda kv: kv[1]['mae_rm'], reverse=True)
    top = [{'slice': k, 'n': v['n'], 'mae_rm': v['mae_rm'], 'bias_rm': v['bias_rm'],
            'long_stay_rate': v['long_stay_rate']} for k, v in ranked[:3]]
    return _jsonable({
        'slices': slices,
        'image_diagnostics': image_info,
        'states_present': states,
        'n_states_present': len(states),
        'fixture_notes': [
            'RescuerID has no 1-listing rescuer in the fixture (min listings=5); rescuer_one_listing n=0 is reported, not invented.',
            'Fixture photos are synthetic low-resolution patterns; absolute dark/blurry thresholds yield n=0, so low-sharpness q25 is also reported.',
        ] if image_records else [],
        'top_error_slices_n_ge_20': top,
    })


# ---------------------------------------------------------------------------
# M4 — deterministic anti-abuse rules + synthetic stress test
# ---------------------------------------------------------------------------

def risk_score(signals):
    """Continuous deterministic priority score ONLY for synthetic Recall@FPR."""
    s = 0.0
    if signals['nonce_reused']:
        s += 1.0
    h = signals['dhash_hamming_to_ref']
    s += 0.9 if h <= 6 else max(0.0, (18.0 - h) / 18.0) * 0.4
    s += (1.0 - float(signals['same_pet_score'])) * 0.5
    s += {'normal': 0.0, 'elevated': 0.25, 'high': 0.7}[signals['session_rate_bucket']]
    s += {'lt_1s': 0.55, '1s_5s': 0.1, '5s_30s': 0.0, 'gt_30s': 0.0}[signals['dwell_ms_bucket']]
    s += {'low': 0.25, 'medium': 0.05, 'high': 0.0}[signals['pointer_entropy']]
    s += {'0_1': 0.0, '2_5': 0.1, '6_20': 0.45, 'gt_20': 0.8}[signals['claim_velocity_24h_bucket']]
    return float(s)


def evaluate_abuse_rules(signals, thresholds=None):
    th = dict(ABUSE_THRESHOLDS)
    if thresholds:
        th.update(thresholds)
    hits = set()
    if signals['nonce_reused']:
        hits.add('nonce_reused')
    if int(signals['dhash_hamming_to_ref']) <= int(th['hamming_near_dup_max']):
        hits.add('dhash_near_duplicate')
    if float(signals['same_pet_score']) < float(th['same_pet_min']):
        hits.add('same_pet_below_threshold')
    if signals['session_rate_bucket'] == th['rate_limit_bucket']:
        hits.add('rate_limit_exceeded')
    if signals['dwell_ms_bucket'] == th['dwell_too_short_bucket']:
        hits.add('dwell_too_short')
    if (signals['claim_velocity_24h_bucket'] in th['claim_velocity_review_buckets']
            or signals['claim_velocity_24h_bucket'] == th['claim_velocity_block_bucket']):
        hits.add('claim_velocity')
    block_hits = {'nonce_reused', 'dhash_near_duplicate', 'rate_limit_exceeded'}
    if 'claim_velocity' in hits and signals['claim_velocity_24h_bucket'] == th['claim_velocity_block_bucket']:
        block_hits.add('claim_velocity')
    if hits & block_hits:
        verdict = 'BLOCK'
    elif hits:
        verdict = 'REVIEW'
    else:
        verdict = 'ALLOW'
    ordered = [h for h in RULE_HIT_ORDER if h in hits]
    return verdict, ordered


def build_telemetry(signals, index=0, surface='checkin_verify', thresholds=None):
    verdict, hits = evaluate_abuse_rules(signals, thresholds)
    tele = {
        'schema_version': '1.0.0',
        'telemetry_id': str(uuid.uuid5(uuid.NAMESPACE_URL, f'pawpilot:telemetry:{index}:{verdict}')),
        'collected_at': '2026-12-23T22:40:00Z',
        'surface': surface,
        'signals': dict(signals),
        'verdict': verdict,
        'rule_hits': hits,
        'privacy': {
            'pii_included': False,
            'ip_retained': False,
            'raw_photo_retained': False,
            'free_text_included': False,
        },
        'units': {'time': 'bucket', 'score': '0-1', 'hash': '64-bit dhash'},
    }
    return tele


def _hex_hash(rng):
    return ''.join(f'{int(x):x}' for x in rng.integers(0, 16, size=16))


def _legit_signals(rng, low_quality=False):
    score = float(rng.uniform(0.45, 0.59)) if low_quality else float(rng.uniform(0.66, 0.99))
    return {
        'photo_dhash': _hex_hash(rng),
        'dhash_hamming_to_ref': int(rng.integers(10, 30)),
        'same_pet_score': round(score, 4),
        'nonce_reused': False,
        'dwell_ms_bucket': str(rng.choice(['5s_30s', 'gt_30s', 'gt_30s'])),
        'tap_count_bucket': str(rng.choice(['4_10', '11_30'])),
        'pointer_entropy': str(rng.choice(['medium', 'high'])),
        'claim_velocity_24h_bucket': str(rng.choice(['0_1', '0_1', '2_5'])),
        'session_rate_bucket': 'normal',
    }


def generate_stress_profiles(seed=42):
    rng = np.random.default_rng(seed)
    profiles = {'legit_human': [], 'legit_poor_photo': []}
    for i in range(270):
        profiles['legit_human'].append(_legit_signals(rng, low_quality=False))
    for i in range(30):
        profiles['legit_poor_photo'].append(_legit_signals(rng, low_quality=True))
    for name in ('burst', 'sybil', 'replay_nonce', 'recycled_photo',
                 'impossible_tempo', 'low_same_pet', 'ood_unseen_combo'):
        profiles[name] = []
    for _ in range(100):
        s = _legit_signals(rng)
        s['claim_velocity_24h_bucket'] = 'gt_20'
        s['session_rate_bucket'] = 'elevated'
        profiles['burst'].append(s)
        s = _legit_signals(rng)
        s['session_rate_bucket'] = 'high'
        s['claim_velocity_24h_bucket'] = '6_20'
        profiles['sybil'].append(s)
        s = _legit_signals(rng)
        s['nonce_reused'] = True
        profiles['replay_nonce'].append(s)
        s = _legit_signals(rng)
        s['dhash_hamming_to_ref'] = int(rng.integers(0, 7))
        s['same_pet_score'] = round(float(rng.uniform(0.85, 1.0)), 4)
        profiles['recycled_photo'].append(s)
        s = _legit_signals(rng)
        s['dwell_ms_bucket'] = 'lt_1s'
        s['tap_count_bucket'] = 'gt_30'
        s['pointer_entropy'] = 'low'
        profiles['impossible_tempo'].append(s)
        s = _legit_signals(rng)
        s['same_pet_score'] = round(float(rng.uniform(0.0, 0.55)), 4)
        profiles['low_same_pet'].append(s)
        s = _legit_signals(rng)
        s['nonce_reused'] = True
        s['dhash_hamming_to_ref'] = int(rng.integers(0, 3))
        s['same_pet_score'] = 0.0
        s['dwell_ms_bucket'] = 'lt_1s'
        s['tap_count_bucket'] = 'gt_30'
        s['pointer_entropy'] = 'low'
        s['claim_velocity_24h_bucket'] = 'gt_20'
        s['session_rate_bucket'] = 'high'
        profiles['ood_unseen_combo'].append(s)
    return profiles


def stress_test_abuse(seed=42):
    with open(os.path.join(ROOT, 'schemas', 'antibot_telemetry.json'), encoding='utf-8') as fh:
        schema = json.load(fh)
    validator = Draft202012Validator(schema)
    profiles = generate_stress_profiles(seed)
    attack_names = ['burst', 'sybil', 'replay_nonce', 'recycled_photo',
                    'impossible_tempo', 'low_same_pet', 'ood_unseen_combo']
    legit_names = ['legit_human', 'legit_poor_photo']
    all_signals = []
    all_labels = []
    all_profiles = []
    per_profile = {}
    schema_checked = 0
    schema_failed = 0
    schema_errors = []
    idx = 0
    for name, items in profiles.items():
        verdicts = {}
        hit_counts = {}
        reused_consistent = True
        for s in items:
            tele = build_telemetry(s, index=idx)
            idx += 1
            errs = list(validator.iter_errors(tele))
            schema_checked += 1
            if errs:
                schema_failed += 1
                if len(schema_errors) < 3:
                    schema_errors.append({'profile': name, 'error': errs[0].message})
            if tele['verdict'] not in verdicts:
                verdicts[tele['verdict']] = 0
            verdicts[tele['verdict']] = verdicts[tele['verdict']] + 1
            for h in tele['rule_hits']:
                hit_counts[h] = hit_counts.get(h, 0) + 1
            if (s['nonce_reused'] and 'nonce_reused' not in tele['rule_hits']):
                reused_consistent = False
            all_signals.append(s)
            all_labels.append(1 if name in attack_names else 0)
            all_profiles.append(name)
        per_profile[name] = {
            'n': len(items), 'role': 'attack' if name in attack_names else 'legit',
            'verdicts': verdicts, 'rule_hits': hit_counts,
            'nonce_reused_rule_consistent': reused_consistent,
        }
    labels = np.asarray(all_labels, dtype=int)
    verdicts = [evaluate_abuse_rules(s)[0] for s in all_signals]
    detected = np.asarray([v != 'ALLOW' for v in verdicts], dtype=int)
    tpr = float(detected[labels == 1].mean()) if (labels == 1).any() else None
    fpr = float(detected[labels == 0].mean()) if (labels == 0).any() else None
    scores = np.asarray([risk_score(s) for s in all_signals], dtype=np.float64)
    roc_auc = float(roc_auc_score(labels, scores))
    fpr_curve, tpr_curve, _ = roc_curve(labels, scores)
    recall_at_1pct = float(np.interp(0.01, fpr_curve, tpr_curve))
    # header spoofing: no IP/header field exists in telemetry schema; extra key must be rejected
    header_tests = 0
    header_rejected = 0
    for i in range(100):
        s = _legit_signals(np.random.default_rng(seed + 1000 + i))
        tele = build_telemetry(s, index=100000 + i)
        if all(validator.is_valid(t) for t in [tele]):
            header_tests += 1
        bad = dict(tele)
        bad['signals'] = dict(tele['signals'])
        bad['signals']['x_forwarded_for'] = '203.0.113.9'
        if not validator.is_valid(bad):
            header_rejected += 1
    false_positive_example = {
        'illustrative_legit_checkins': 10000,
        'rule_fpr_on_synthetic_legit': fpr,
        'flagged_for_review_or_block': None if fpr is None else int(round(fpr * 10000)),
        'care_day_rm': 6.0,
        'potential_delayed_release_rm': None if fpr is None else round(fpr * 10000 * 6.0, 2),
        'note': 'synthetic stress-test arithmetic only; not field performance or a forecast',
    }
    return _jsonable({
        'provenance': 'SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE',
        'weight_free': True,
        'thresholds': ABUSE_THRESHOLDS,
        'profiles': per_profile,
        'legit_mix_note': 'legit_human=270 good-photo profiles + legit_poor_photo=30 low-score profiles (10%)',
        'ood_note': 'ood_unseen_combo combines all signals; deterministic rules have no fitted model, so OOD is an unseen signal combination, not a distribution shift claim',
        'synthetic_suite': {
            'n_total': int(len(labels)),
            'n_attacks': int((labels == 1).sum()),
            'n_legit': int((labels == 0).sum()),
            'tpr_not_ALLOW': tpr,
            'fpr_not_ALLOW': fpr,
            'roc_auc_risk_score': roc_auc,
            'recall_at_fpr_1pct_risk_score': recall_at_1pct,
            'warning': 'synthetic stress-test only; do not quote as field TPR/FPR',
        },
        'header_spoofing': {
            'n': 100,
            'valid_pii_free_telemetry': header_tests,
            'extra_header_field_rejected_by_schema': header_rejected,
            'note': 'antibot_telemetry has no IP/header field; spoofed header cannot alter rule signals and extra fields fail schema',
        },
        'schema_validation': {
            'schema': 'schemas/antibot_telemetry.json',
            'checked': schema_checked,
            'failed': schema_failed,
            'sample_errors': schema_errors,
        },
        'false_positive_cost_illustration': false_positive_example,
    })


def figure_style(ax):
    ax.spines['top'].set_visible(False)
    ax.spines['right'].set_visible(False)
    ax.spines['left'].set_color('#999999')
    ax.spines['bottom'].set_color('#999999')
    ax.grid(axis='y', color='#e6e6e6', linewidth=0.7)
    ax.set_axisbelow(True)


def make_model_figures(fig_dir, data, provenance='FIXTURE_SYNTHETIC'):
    """Render the model_*.png evidence figures (Tufte style)."""
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt

    os.makedirs(fig_dir, exist_ok=True)
    watermark = provenance if provenance != 'REAL' else None

    def finish(fig, path):
        if watermark:
            fig.text(0.995, 0.005, watermark, ha='right', va='bottom', fontsize=7, color='#b0b0b0')
        fig.tight_layout()
        fig.savefig(path, dpi=150)
        plt.close(fig)
        return os.path.relpath(path, ROOT)

    paths = []
    y_speed = np.asarray(data['y_speed'], dtype=int)
    y_cost = np.asarray(data['y_cost'], dtype=np.float64)
    pred_cost = np.asarray(data['pred_cost'], dtype=np.float64)
    probs = np.asarray(data['probs'], dtype=np.float64)
    long_prob = np.asarray(data['long_prob'], dtype=np.float64)
    y_long = (y_speed == 4).astype(int)

    # 1) calibration: long-stay reliability + per-class ECE
    fig, axes = plt.subplots(1, 2, figsize=(9.2, 3.5))
    edges = np.linspace(0, 1, 11)
    idx = np.digitize(long_prob, edges[1:-1], right=False)
    xs, ys = [], []
    for b in range(10):
        m = idx == b
        if m.any():
            xs.append(float(long_prob[m].mean()))
            ys.append(float(y_long[m].mean()))
    ax = axes[0]
    ax.plot([0, 1], [0, 1], color='#bbbbbb', lw=1, ls='--', label='perfect')
    ax.plot(xs, ys, marker='o', color='#1b4332', lw=1.6, label='long-stay OOF')
    ax.set_xlabel('predicted P(AdoptionSpeed=4)')
    ax.set_ylabel('observed rate')
    ax.set_title('Long-stay calibration (OOF)')
    ax.legend(frameon=False)
    figure_style(ax)
    ece_pc = ece_per_class(y_speed, probs)
    ax = axes[1]
    labels = [f'class {k}' for k in range(5)]
    vals = [ece_pc[str(k)] for k in range(5)]
    ax.bar(labels, vals, color='#40916c')
    ax.set_ylabel('ECE')
    ax.set_title('Ordinal per-class ECE (OOF)')
    figure_style(ax)
    paths.append(finish(fig, os.path.join(fig_dir, 'model_calibration.png')))

    # 2) ablation: MAE (RM) and long-stay AUC
    abl = data.get('ablation', [])
    fig, axes = plt.subplots(1, 2, figsize=(9.5, 3.6))
    names = [a['name'] for a in abl]
    maes = [a['mae_rm'] if a['mae_rm'] is not None else np.nan for a in abl]
    colors = ['#adb5bd' if a.get('diagnostic') else '#2d6a4f' for a in abl]
    ax = axes[0]
    ax.barh(names, maes, color=colors)
    ax.set_xlabel('OOF MAE (RM)')
    ax.set_title('Ablation: cost MAE (lower is better)')
    for i, v in enumerate(maes):
        if np.isfinite(v):
            ax.text(v, i, f' {v:.0f}', va='center', fontsize=7)
    figure_style(ax)
    ax = axes[1]
    aucs = [a.get('roc_auc_long_stay') if a.get('roc_auc_long_stay') is not None else np.nan for a in abl]
    ax.barh(names, aucs, color=colors)
    ax.axvline(0.5, color='#999999', lw=1, ls=':')
    ax.set_xlim(0, 1)
    ax.set_xlabel('OOF ROC-AUC long-stay')
    ax.set_title('Ablation: long-stay AUC (0.5 = chance)')
    figure_style(ax)
    paths.append(finish(fig, os.path.join(fig_dir, 'model_ablation.png')))

    # 3) conformal coverage + observed vs predicted cost
    fig, axes = plt.subplots(1, 2, figsize=(9.4, 3.5))
    ax = axes[0]
    conf = data.get('conformal', {})
    levels = ['0.8', '0.9']
    empirical = [conf.get(lv, {}).get('empirical_coverage') or 0.0 for lv in levels]
    ax.bar(['80% target', '90% target'], empirical, color='#2d6a4f')
    ax.plot([-0.5, 1.5], [0.8, 0.8], color='#999999', ls='--', lw=1)
    ax.set_ylim(0, 1.05)
    ax.set_ylabel('empirical coverage')
    ax.set_title('Cross-conformal cost intervals (OOF)')
    for i, v in enumerate(empirical):
        ax.text(i, v + 0.02, f'{v:.2f}', ha='center', fontsize=8)
    figure_style(ax)
    ax = axes[1]
    ax.scatter(y_cost, pred_cost, s=12, alpha=0.5, color='#1b4332', edgecolors='none')
    lim = float(np.percentile(np.concatenate([y_cost, pred_cost]), 99))
    ax.plot([0, lim], [0, lim], color='#bbbbbb', ls='--', lw=1)
    ax.set_xlim(0, lim * 1.05)
    ax.set_ylim(0, lim * 1.05)
    ax.set_xlabel('observed cost RM')
    ax.set_ylabel('predicted expected cost RM')
    ax.set_title('OOF expected care cost')
    figure_style(ax)
    paths.append(finish(fig, os.path.join(fig_dir, 'model_cost_interval.png')))

    # 4) error slices
    slices = data.get('slices', {}).get('slices', {})
    pick = ['species_dog', 'species_cat', 'age_young_le12', 'age_adult_13_84', 'age_senior_gt84',
            'health_healthy', 'health_injured', 'rescuer_small_le5', 'rescuer_large_ge10',
            'photo_low_sharpness_q25']
    pick = [k for k in pick if k in slices and slices[k]['n'] > 0]
    fig, ax = plt.subplots(figsize=(9.2, 4.2))
    vals = [slices[k]['mae_rm'] for k in pick]
    labs = [f"{k} (n={slices[k]['n']})" for k in pick]
    ax.barh(labs, vals, color='#40916c')
    ax.set_xlabel('OOF MAE (RM)')
    ax.set_title('Error by slice')
    figure_style(ax)
    paths.append(finish(fig, os.path.join(fig_dir, 'model_error_slices.png')))

    # 5) M2 photo ranker diagnostics
    m2 = data.get('m2')
    if m2:
        fig, axes = plt.subplots(1, 2, figsize=(9.2, 3.5))
        ax = axes[0]
        ax.scatter(m2.get('y_true', []), m2.get('y_pred', []), s=18, alpha=0.6,
                   color='#1b4332', edgecolors='none')
        ax.set_xlabel('observed Pawpularity')
        ax.set_ylabel('OOF predicted')
        ax.set_title(f"M2 holdout (cluster folds): Spearman={m2['metrics']['spearman']:.3f}")
        figure_style(ax)
        ax = axes[1]
        abl2 = m2.get('ablation', [])
        ax.barh([a['name'] for a in abl2], [a['spearman'] or 0 for a in abl2], color='#40916c')
        ax.axvline(0.15, color='#b5651d', ls='--', lw=1, label='gate 0.15')
        ax.set_xlim(-0.5, 0.5)
        ax.set_xlabel('OOF Spearman')
        ax.set_title('M2 ablation vs gate')
        ax.legend(frameon=False)
        figure_style(ax)
        paths.append(finish(fig, os.path.join(fig_dir, 'model_m2_photo_ranker.png')))

    # 6) M3 same-pet verifier diagnostics
    m3 = data.get('m3')
    if m3 and m3.get('hist'):
        fig, axes = plt.subplots(1, 2, figsize=(9.2, 3.5))
        ax = axes[0]
        bins = np.asarray(m3['hist']['bins'], dtype=float)
        neg_c = np.asarray(m3['hist']['neg_counts'], dtype=float)
        pos_c = np.asarray(m3['hist']['pos_counts'], dtype=float)
        if neg_c.sum() > 0:
            ax.step(bins, neg_c / neg_c.sum(), where='mid', color='#adb5bd',
                    label=f"neg n={m3['n_neg']}")
        if pos_c.sum() > 0:
            ax.step(bins, pos_c / pos_c.sum(), where='mid', color='#2d6a4f',
                    label=f"pos n={m3['n_pos']} (insufficient)")
        ax.axvline(6, color='#b5651d', ls='--', lw=1, label='Hamming <= 6')
        ax.set_xlabel('dHash Hamming distance')
        ax.set_ylabel('share of pairs')
        ax.set_title('M3 held-out PetID pairs')
        ax.legend(frameon=False, fontsize=7)
        figure_style(ax)
        ax = axes[1]
        stone = m3.get('threshold_point', {})
        names = ['ROC-AUC\n(informative)', 'TPR@FPR<=2%\n(informative)']
        vals = [stone.get('roc_auc') or 0, stone.get('tpr_at_fpr_2pct') or 0]
        ax.bar(names, vals, color='#b5651d')
        ax.set_ylim(0, 1.05)
        ax.set_title(f"M3 n_pos={m3['n_pos']} insufficient; PENDING_DATASET")
        figure_style(ax)
        paths.append(finish(fig, os.path.join(fig_dir, 'model_m3_same_pet.png')))

    # 7) M4 stress test
    m4 = data.get('m4')
    if m4:
        fig, ax = plt.subplots(figsize=(9.2, 4.0))
        prof = m4['profiles']
        names = list(prof.keys())
        detected = [prof[k]['n'] - prof[k]['verdicts'].get('ALLOW', 0) for k in names]
        ax.barh(names, detected, color=['#adb5bd' if prof[k]['role'] == 'legit' else '#9d0208' for k in names])
        ax.set_xlabel('profiles flagged (not ALLOW)')
        ax.set_title('M4 synthetic stress test (NOT field performance)')
        for i, k in enumerate(names):
            ax.text(detected[i], i, f" n={prof[k]['n']}", va='center', fontsize=7)
        figure_style(ax)
        paths.append(finish(fig, os.path.join(fig_dir, 'model_m4_abuse_stress.png')))
    return paths
