#!/usr/bin/env python3
"""Frozen, deterministic CV folds for PetFinder.my - AI Fur Good (Task 4).

- Adoption: 5 folds from sha256(f"{seed}:{RescuerID}") % 5 (a rescuer is 100%
  in one fold), plus `fold_stratified` (sklearn StratifiedKFold) only to measure
  the leakage gap of row-level splits.
- Pawpularity: 5 folds from sha256(f"{seed}:{cluster_id}") % 5 where clusters
  come from the dHash union-find in artifacts/dhash_clusters.csv, plus
  `fold_stratified` on target bins for the same gap measurement.
- Writes artifacts/folds_adoption.csv, artifacts/folds_pawpularity.csv and
  artifacts/folds_manifest.json (with sha256 of both CSVs).

Run fixture mode:
    python scripts/splits.py --fixture --seed 42 --out artifacts
Real data:
    python scripts/splits.py --dataset-root datasets --seed 42 --out artifacts
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import StratifiedKFold
from sklearn.preprocessing import StandardScaler

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SCRIPT_DIR)
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from data_audit import locate_datasets, resolve_ci  # noqa: E402

N_SPLITS = 5
BALANCE_LIMIT = 0.10  # max abs deviation of per-fold class share from global share


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def stable_fold(seed, group_id, k=N_SPLITS):
    """Deterministic, sklearn-version-independent fold assignment."""
    digest = hashlib.sha256(f'{seed}:{group_id}'.encode('utf-8')).hexdigest()
    return int(digest, 16) % k


def class_balance(df, fold_col, label_col):
    glob = df[label_col].value_counts(normalize=True).sort_index()
    per = {}
    max_dev = 0.0
    classes = list(glob.index)
    for f in sorted(df[fold_col].unique()):
        sub = df[df[fold_col] == f]
        sh = sub[label_col].value_counts(normalize=True)
        dev = max(abs(float(sh.get(c, 0.0)) - float(glob[c])) for c in classes)
        max_dev = max(max_dev, dev)
        per[str(int(f))] = {
            'n': int(len(sub)),
            'class_shares': {str(c): round(float(sh.get(c, 0.0)), 6) for c in classes},
            'max_abs_deviation': round(dev, 6),
        }
    return {
        'global_shares': {str(c): round(float(glob[c]), 6) for c in classes},
        'per_fold': per,
        'max_abs_share_deviation': round(max_dev, 6),
        'limit': BALANCE_LIMIT,
        'within_limit': bool(max_dev <= BALANCE_LIMIT),
    }


def group_disjoint_check(df, group_col, fold_col):
    per_group = df.groupby(group_col)[fold_col].nunique()
    return {
        'n_groups': int(len(per_group)),
        'groups_split_across_folds': int((per_group > 1).sum()),
        'group_overlap_across_folds': int((per_group > 1).sum()),
    }


def rescuer_target_encoding(y, groups_train, groups_all, m=10.0):
    """Smoothed target mean for binary long-stay target, fitted on given rows ONLY."""
    prior = float(np.mean(y)) if len(y) else 0.5
    sums = {}
    counts = {}
    for g, yy in zip(groups_train, y):
        sums[g] = sums.get(g, 0.0) + float(yy)
        counts[g] = counts.get(g, 0) + 1
    out = np.empty(len(groups_all), dtype=np.float64)
    for i, g in enumerate(groups_all):
        out[i] = (sums.get(g, 0.0) + m * prior) / (counts.get(g, 0) + m)
    return out, prior


def leakage_demo(df, provenance):
    """Diagnostic only (not a final model): grouped vs stratified vs leaky transform.

    Target: long-stay = (AdoptionSpeed == 4). Features: profile numerics +
    smoothed RescuerID target encoding. Honest variants fit the encoding and
    the scaler inside each training fold; the leaky variant fits them on all
    rows (train+validation labels), mimicking public notebooks' train+test fit.
    """
    if 'AdoptionSpeed' not in df.columns or 'RescuerID' not in df.columns:
        return {'status': 'PENDING_DATASET', 'provenance': provenance}
    y = (df['AdoptionSpeed'].astype(int).to_numpy() == 4).astype(int)
    num_cols = [c for c in [
        'Type', 'Age', 'Breed1', 'Breed2', 'Gender', 'Color1', 'Color2', 'Color3',
        'MaturitySize', 'FurLength', 'Vaccinated', 'Dewormed', 'Sterilized',
        'Health', 'Quantity', 'Fee', 'State', 'VideoAmt', 'PhotoAmt',
    ] if c in df.columns]
    X = df[num_cols].apply(pd.to_numeric, errors='coerce').fillna(0.0).to_numpy(dtype=np.float64)
    if 'Description' in df.columns:
        X = np.column_stack([X, df['Description'].astype(str).str.len().to_numpy(dtype=np.float64)])
    groups = df['RescuerID'].astype(str).to_numpy()

    def run(fold_col, leaky=False):
        folds = df[fold_col].to_numpy()
        oof = np.full(len(df), np.nan)
        fold_aucs = {}
        if leaky:
            te_all, _ = rescuer_target_encoding(y, groups, groups)
        for f in range(N_SPLITS):
            tr = folds != f
            va = ~tr
            if tr.sum() == 0 or va.sum() == 0:
                continue
            if leaky:
                te = te_all
            else:
                te, _ = rescuer_target_encoding(y[tr], groups[tr], groups)
            Xf = np.column_stack([X, te])
            if leaky:
                scaler = StandardScaler().fit(Xf)
            else:
                scaler = StandardScaler().fit(Xf[tr])
            Xtr = scaler.transform(Xf[tr])
            Xva = scaler.transform(Xf[va])
            if len(np.unique(y[tr])) < 2:
                oof[va] = float(y[tr].mean()) if len(y[tr]) else 0.0
                continue
            clf = LogisticRegression(max_iter=1000, random_state=0)
            clf.fit(Xtr, y[tr])
            p = clf.predict_proba(Xva)[:, 1]
            oof[va] = p
            if len(np.unique(y[va])) == 2:
                fold_aucs[str(f)] = round(float(roc_auc_score(y[va], p)), 6)
            else:
                fold_aucs[str(f)] = None
        mask = ~np.isnan(oof)
        oof_auc = None
        if mask.sum() > 1 and len(np.unique(y[mask])) == 2 and mask.all():
            oof_auc = round(float(roc_auc_score(y, oof)), 6)
        return {'oof_roc_auc': oof_auc, 'fold_roc_auc': fold_aucs,
                'n_scored': int(mask.sum())}

    try:
        grouped_honest = run('fold', leaky=False)
        stratified_honest = run('fold_stratified', leaky=False)
        grouped_leaky = run('fold', leaky=True)
    except Exception as exc:  # diagnostic must not block frozen folds
        return {'status': 'ERROR', 'error': f'{type(exc).__name__}: {exc}',
                'provenance': provenance}
    def diff(a, b):
        if a is None or b is None:
            return None
        return round(float(a) - float(b), 6)
    return {
        'status': 'FIXTURE_SYNTHETIC' if provenance != 'REAL' else 'REAL',
        'provenance': provenance,
        'target': 'long_stay = (AdoptionSpeed == 4)',
        'features': 'profile numerics + description length + smoothed RescuerID target encoding',
        'model': 'sklearn LogisticRegression (diagnostic only, not a final model)',
        'grouped_fold_honest': grouped_honest,
        'stratified_fold_honest': stratified_honest,
        'grouped_fold_leaky_train_plus_val_transform': grouped_leaky,
        'gap_stratified_minus_grouped': diff(stratified_honest['oof_roc_auc'],
                                             grouped_honest['oof_roc_auc']),
        'gap_leaky_minus_honest_grouped': diff(grouped_leaky['oof_roc_auc'],
                                               grouped_honest['oof_roc_auc']),
        'golden_rule': ('every learned transform (target encoding, StandardScaler, thresholds) '
                        'is fit inside the training fold only; leaks measured, not assumed'),
    }


def write_folds_csv(df, path):
    df.to_csv(path, index=False, lineterminator='\n')
    with open(path, 'rb') as fh:
        return sha256_bytes(fh.read())


def main():
    ap = argparse.ArgumentParser(description='Create frozen CV folds.')
    ap.add_argument('--seed', type=int, default=42)
    ap.add_argument('--dataset-root', default='datasets')
    ap.add_argument('--fixture', action='store_true')
    ap.add_argument('--out', default='artifacts')
    ap.add_argument('--audit-json', default=None,
                    help='path to data_audit_summary.json (default: <out>/data_audit_summary.json)')
    args = ap.parse_args()
    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)
    audit_path = args.audit_json or os.path.join(out_dir, 'data_audit_summary.json')
    if not os.path.exists(audit_path):
        if args.fixture:
            cmd = [sys.executable, os.path.join(SCRIPT_DIR, 'data_audit.py'),
                   '--fixture', '--seed', str(args.seed), '--out', out_dir]
            subprocess.run(cmd, check=True)
        else:
            raise SystemExit(f'audit JSON missing: {audit_path}. Run scripts/data_audit.py first.')
    with open(audit_path, encoding='utf-8') as fh:
        audit = json.load(fh)
    audit_fixture = bool(audit.get('meta', {}).get('fixture'))
    if audit_fixture != bool(args.fixture):
        raise SystemExit(f'--fixture={args.fixture} disagrees with audit meta.fixture={audit_fixture}')
    provenance = audit.get('meta', {}).get('provenance')
    if audit_fixture:
        fixture_dir = os.path.join(out_dir, audit['meta']['fixture_dataset_dir'])
        roots = locate_datasets(fixture_dir)
    else:
        roots = locate_datasets(os.path.abspath(args.dataset_root))
    if not roots['adoption'] or not roots['pawpularity']:
        raise SystemExit('could not locate both datasets under dataset root')
    adopt_train, _ = resolve_ci(roots['adoption'], ['train.csv'])
    paw_train, _ = resolve_ci(roots['pawpularity'], ['train.csv'])
    if not adopt_train or not paw_train:
        raise SystemExit('missing train.csv')

    adopt = pd.read_csv(adopt_train, usecols=['PetID', 'RescuerID', 'AdoptionSpeed'],
                        dtype={'PetID': str, 'RescuerID': str})
    adopt['AdoptionSpeed'] = adopt['AdoptionSpeed'].astype(int)
    adopt['fold'] = [stable_fold(args.seed, g) for g in adopt['RescuerID']]
    skf = StratifiedKFold(n_splits=N_SPLITS, shuffle=True, random_state=args.seed)
    fold_strat = np.full(len(adopt), -1, dtype=int)
    for f, (_, va_idx) in enumerate(skf.split(adopt[['PetID']], adopt['AdoptionSpeed'])):
        fold_strat[va_idx] = f
    if (fold_strat < 0).any():
        raise SystemExit('StratifiedKFold did not assign every adoption row')
    adopt['fold_stratified'] = fold_strat
    adopt_out = adopt[['PetID', 'RescuerID', 'AdoptionSpeed', 'fold', 'fold_stratified']].copy()

    adopt_disc = group_disjoint_check(adopt_out, 'RescuerID', 'fold')
    if adopt_disc['groups_split_across_folds'] != 0:
        raise SystemExit('RescuerID split across folds — hash assignment bug')
    adopt_bal = class_balance(adopt_out, 'fold', 'AdoptionSpeed')
    if not adopt_bal['within_limit']:
        raise SystemExit(
            f"group fold class imbalance {adopt_bal['max_abs_share_deviation']} > limit {BALANCE_LIMIT}")
    adopt_strat_bal = class_balance(adopt_out, 'fold_stratified', 'AdoptionSpeed')

    # ---- Pawpularity folds grouped by dHash cluster
    clusters_csv = os.path.join(out_dir, 'dhash_clusters.csv')
    if not os.path.exists(clusters_csv):
        raise SystemExit(f'missing {clusters_csv}; run scripts/data_audit.py first')
    cl = pd.read_csv(clusters_csv, dtype=str, keep_default_na=False)
    paw_cl = cl[(cl['dataset'] == 'pawpularity') & (cl['split'] == 'train')]
    cluster_map = dict(zip(paw_cl['id'], paw_cl['cluster']))
    paw = pd.read_csv(paw_train, usecols=['Id', 'Pawpularity'], dtype={'Id': str})
    paw['Pawpularity'] = pd.to_numeric(paw['Pawpularity'], errors='coerce')
    if paw['Pawpularity'].isna().any():
        raise SystemExit('Pawpularity train.csv has non-numeric/missing target')
    paw['cluster'] = [cluster_map.get(i) or f'unclustered:{i}' for i in paw['Id']]
    paw['fold'] = [stable_fold(args.seed, c) for c in paw['cluster']]

    # Stratified binning (fixed 20-point bins, fall back to qcut if too sparse)
    bin_def = 'fixed bins (0,20,40,60,80,100]'
    bins = pd.cut(paw['Pawpularity'], bins=[0, 20, 40, 60, 80, 100], include_lowest=True)
    if bins.value_counts().min() < N_SPLITS or bins.isna().any():
        bin_def = 'qcut 5 quantile bins'
        bins = pd.qcut(paw['Pawpularity'].rank(method='first'), q=5, labels=False)
        if bins.value_counts().min() < N_SPLITS:
            bin_def = 'qcut 3 quantile bins'
            bins = pd.qcut(paw['Pawpularity'].rank(method='first'), q=3, labels=False)
    # final safety: collapse to equal-width 10 bins over ranks
    if bins.value_counts().min() < N_SPLITS:
        bin_def = 'decile rank bins'
        bins = pd.qcut(paw['Pawpularity'].rank(method='first'), q=10, labels=False)
    paw['_bin'] = pd.Series(bins).astype(str).to_numpy()
    skf2 = StratifiedKFold(n_splits=N_SPLITS, shuffle=True, random_state=args.seed)
    pstrat = np.full(len(paw), -1, dtype=int)
    for f, (_, va_idx) in enumerate(skf2.split(paw[['Id']], paw['_bin'])):
        pstrat[va_idx] = f
    if (pstrat < 0).any():
        raise SystemExit('StratifiedKFold did not assign every pawpularity row')
    paw['fold_stratified'] = pstrat
    paw_out = paw[['Id', 'cluster', 'Pawpularity', 'fold', 'fold_stratified']].copy()

    paw_disc = group_disjoint_check(paw_out, 'cluster', 'fold')
    if paw_disc['groups_split_across_folds'] != 0:
        raise SystemExit('dHash cluster split across folds — hash assignment bug')

    adopt_csv = os.path.join(out_dir, 'folds_adoption.csv')
    paw_csv = os.path.join(out_dir, 'folds_pawpularity.csv')
    adopt_sha = write_folds_csv(adopt_out, adopt_csv)
    paw_sha = write_folds_csv(paw_out, paw_csv)

    cluster_sizes = paw_out.groupby('cluster').size()
    paw_bal_final = class_balance(paw.assign(fold=paw_out['fold']), 'fold', '_bin')

    leak = leakage_demo(adopt, provenance)
    manifest = {
        'generated_by': 'scripts/splits.py',
        'seed': args.seed,
        'fixture': audit_fixture,
        'provenance': provenance,
        'folds': N_SPLITS,
        'group_key': {
            'adoption': 'RescuerID',
            'pawpularity': 'dhash cluster id (union-find, Hamming <= 6)',
        },
        'fold_rule': "fold = int(sha256(f'{seed}:{group_id}').hexdigest(), 16) % 5",
        'balance_limit_max_abs_share_deviation': BALANCE_LIMIT,
        'files': {
            'adoption': {
                'file': 'folds_adoption.csv',
                'sha256': adopt_sha,
                'rows': int(len(adopt_out)),
                'columns': list(adopt_out.columns),
                'fold_sizes': {str(k): int(v) for k, v in adopt_out['fold'].value_counts().sort_index().items()},
                'fold_stratified_sizes': {str(k): int(v) for k, v in adopt_out['fold_stratified'].value_counts().sort_index().items()},
                **adopt_disc,
                'class_balance_grouped': adopt_bal,
                'class_balance_stratified': adopt_strat_bal,
            },
            'pawpularity': {
                'file': 'folds_pawpularity.csv',
                'sha256': paw_sha,
                'rows': int(len(paw_out)),
                'columns': list(paw_out.columns),
                'fold_sizes': {str(k): int(v) for k, v in paw_out['fold'].value_counts().sort_index().items()},
                'fold_stratified_sizes': {str(k): int(v) for k, v in paw_out['fold_stratified'].value_counts().sort_index().items()},
                **paw_disc,
                'n_multi_image_clusters': int((cluster_sizes >= 2).sum()),
                'max_cluster_size': int(cluster_sizes.max()),
                'target_bins': bin_def,
                'target_bin_balance_grouped': paw_bal_final,
            },
        },
        'leakage_demo': leak,
        'versions': {
            'python': sys.version.split()[0],
            'numpy': np.__version__,
            'pandas': pd.__version__,
            'scikit-learn': __import__('sklearn').__version__,
        },
        'reproduce': (f"python scripts/splits.py {'--fixture' if args.fixture else '--dataset-root datasets'} "
                      f"--seed {args.seed} --out {os.path.relpath(out_dir, ROOT)}"),
    }
    manifest_path = os.path.join(out_dir, 'folds_manifest.json')
    with open(manifest_path, 'w', encoding='utf-8') as fh:
        json.dump(manifest, fh, indent=1, sort_keys=True, allow_nan=False)
        fh.write('\n')
    print(f'splits OK ({provenance}, seed={args.seed})')
    print(f'  adoption: rows={len(adopt_out)} rescuers={adopt_disc["n_groups"]} '
          f'fold sizes={manifest["files"]["adoption"]["fold_sizes"]} '
          f'max class-share dev={adopt_bal["max_abs_share_deviation"]} (limit {BALANCE_LIMIT})')
    print(f'  pawpularity: rows={len(paw_out)} clusters={paw_disc["n_groups"]} '
          f'multi-image clusters={manifest["files"]["pawpularity"]["n_multi_image_clusters"]} '
          f'fold sizes={manifest["files"]["pawpularity"]["fold_sizes"]}')
    print(f'  sha256 adoption: {adopt_sha}')
    print(f'  sha256 pawpularity: {paw_sha}')
    if leak.get('grouped_fold_honest', {}).get('oof_roc_auc') is not None:
        print(f'  leakage demo ({leak.get("provenance")} diagnostic): '
              f'grouped={leak["grouped_fold_honest"]["oof_roc_auc"]} '
              f'stratified={leak["stratified_fold_honest"]["oof_roc_auc"]} '
              f'leaky={leak["grouped_fold_leaky_train_plus_val_transform"]["oof_roc_auc"]}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
