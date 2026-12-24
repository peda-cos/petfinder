#!/usr/bin/env python3
"""Gate for Task 4 (audit + frozen folds), in the style of scripts/check_schemas.py.

Runs the full fixture pipeline twice with the same seed and once with a
different seed, then verifies every acceptance criterion:

  1. folds_adoption.csv: RescuerID intersection across folds == 0, every fold
     non-empty, AdoptionSpeed balance inside the declared limit (0.10), and
     each primary fold equals sha256(f"{seed}:{RescuerID}") % 5.
  2. folds_pawpularity.csv: dHash cluster intersection across folds == 0,
     non-empty folds, hash rule re-derived, multi-image clusters present in
     the fixture.
  3. Same-seed runs produce identical sha256 for both CSVs; seed 43 changes them.
  4. data_audit_summary.json passes the minimal schema; a mutated copy is rejected.
  5. Fixture summary contains no metric labelled REAL.
  6. money_ledger.py dataset block matches data_audit_summary.json on the same CSV,
     and money_ledger.py consumes the audit JSON directly.
  7. Subprocesses run with python -W error, no personal absolute paths in
     deliverables, no CSV/JPG/PNG/ZIP tracked by git.
"""
import argparse
import copy
import csv
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SCRIPT_DIR)
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from data_audit import validate_minimal_summary  # noqa: E402

BALANCE_LIMIT = 0.10
FORBIDDEN_EXT = ('.csv', '.jpg', '.jpeg', '.png', '.zip')


def stable_fold(seed, group_id, k=5):
    return int(hashlib.sha256(f'{seed}:{group_id}'.encode('utf-8')).hexdigest(), 16) % k


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def read_csv_rows(path):
    with open(path, newline='', encoding='utf-8') as fh:
        return list(csv.DictReader(fh))


def run(cmd, expect_ok=True):
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
    if expect_ok and proc.returncode != 0:
        raise RuntimeError(f'command failed ({proc.returncode}): {" ".join(cmd)}\n'
                           f'STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}')
    return proc


def report_ok(msg):
    print('  ok', msg)


def class_balance(rows, fold_col, label_col):
    global_counts = {}
    for r in rows:
        global_counts[r[label_col]] = global_counts.get(r[label_col], 0) + 1
    total = len(rows)
    glob = {k: v / total for k, v in global_counts.items()}
    per = {}
    max_dev = 0.0
    for f in sorted({r[fold_col] for r in rows}):
        sub = [r for r in rows if r[fold_col] == f]
        counts = {}
        for r in sub:
            counts[r[label_col]] = counts.get(r[label_col], 0) + 1
        dev = max(abs(counts.get(c, 0) / len(sub) - glob[c]) for c in glob)
        max_dev = max(max_dev, dev)
        per[f] = {'n': len(sub), 'max_abs_dev': round(dev, 6)}
    return max_dev, per


def check_adoption_folds(path, manifest, seed):
    rows = read_csv_rows(path)
    assert rows, 'adoption folds empty'
    for col in ('PetID', 'RescuerID', 'AdoptionSpeed', 'fold', 'fold_stratified'):
        assert col in rows[0], f'adoption folds missing column {col}'
    assert len({r['PetID'] for r in rows}) == len(rows), 'duplicate PetID in adoption folds'
    group_folds = {}
    for r in rows:
        group_folds.setdefault(r['RescuerID'], set()).add(r['fold'])
        expected = str(stable_fold(seed, r['RescuerID']))
        assert r['fold'] == expected, f"fold hash mismatch for RescuerID {r['RescuerID']}"
    overlap = {g: f for g, f in group_folds.items() if len(f) > 1}
    assert not overlap, f'RescuerID appears in multiple folds: {list(overlap)[:3]}'
    fold_sizes = {}
    for r in rows:
        fold_sizes[r['fold']] = fold_sizes.get(r['fold'], 0) + 1
    assert set(fold_sizes) == {'0', '1', '2', '3', '4'}, f'missing folds: {fold_sizes}'
    assert all(v > 0 for v in fold_sizes.values()), f'empty fold: {fold_sizes}'
    max_dev, per = class_balance(rows, 'fold', 'AdoptionSpeed')
    limit = manifest.get('balance_limit_max_abs_share_deviation', BALANCE_LIMIT)
    assert limit <= BALANCE_LIMIT, f'declared balance limit too loose: {limit}'
    assert max_dev <= limit, f'group fold class imbalance {max_dev:.4f} > {limit}'
    strat_dev, _ = class_balance(rows, 'fold_stratified', 'AdoptionSpeed')
    assert strat_dev <= limit, f'stratified fold class imbalance {strat_dev:.4f} > {limit}'
    mf = manifest['files']['adoption']
    assert mf['sha256'] == sha256_file(path), 'manifest adoption sha mismatch'
    assert {k: int(v) for k, v in mf['fold_sizes'].items()} == fold_sizes, 'manifest fold sizes mismatch'
    return {
        'rows': len(rows), 'n_groups': len(group_folds),
        'rescuers_spanning_folds': len(overlap), 'fold_sizes': fold_sizes,
        'max_class_share_deviation': round(max_dev, 6),
        'stratified_max_class_share_deviation': round(strat_dev, 6),
        'sha256': sha256_file(path),
    }


def check_paw_folds(path, manifest, seed):
    rows = read_csv_rows(path)
    assert rows, 'pawpularity folds empty'
    for col in ('Id', 'cluster', 'Pawpularity', 'fold', 'fold_stratified'):
        assert col in rows[0], f'pawpularity folds missing column {col}'
    assert len({r['Id'] for r in rows}) == len(rows), 'duplicate Id in pawpularity folds'
    cluster_folds = {}
    cluster_sizes = {}
    for r in rows:
        cluster_folds.setdefault(r['cluster'], set()).add(r['fold'])
        cluster_sizes[r['cluster']] = cluster_sizes.get(r['cluster'], 0) + 1
        assert r['fold'] == str(stable_fold(seed, r['cluster'])), 'paw fold hash mismatch'
    overlap = {c: f for c, f in cluster_folds.items() if len(f) > 1}
    assert not overlap, f'dHash cluster appears in multiple folds: {list(overlap)[:3]}'
    fold_sizes = {}
    for r in rows:
        fold_sizes[r['fold']] = fold_sizes.get(r['fold'], 0) + 1
    assert all(v > 0 for v in fold_sizes.values()) and set(fold_sizes) == {'0', '1', '2', '3', '4'}
    multi = {c: n for c, n in cluster_sizes.items() if n >= 2}
    assert multi, 'fixture has no multi-image dHash cluster to test grouping'
    mf = manifest['files']['pawpularity']
    assert mf['sha256'] == sha256_file(path), 'manifest pawpularity sha mismatch'
    assert {k: int(v) for k, v in mf['fold_sizes'].items()} == fold_sizes, 'manifest fold sizes mismatch'
    return {
        'rows': len(rows), 'n_clusters': len(cluster_folds),
        'clusters_spanning_folds': len(overlap),
        'multi_image_clusters': len(multi), 'max_cluster_size': max(cluster_sizes.values()),
        'fold_sizes': fold_sizes, 'sha256': sha256_file(path),
    }


def walk_reals(obj, path=''):
    """Collect any dict entry labelled REAL (fixture summaries must have none)."""
    bad = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in ('status', 'provenance', 'source') and v == 'REAL':
                bad.append(f'{path}.{k}')
            bad.extend(walk_reals(v, f'{path}.{k}'))
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            bad.extend(walk_reals(v, f'{path}[{i}]'))
    return bad


def check_fixture_summary(summary, out_dir):
    errs = validate_minimal_summary(summary)
    assert not errs, f'minimal schema errors: {errs}'
    assert summary['meta']['fixture'] is True
    assert summary['meta']['provenance'] == 'FIXTURE_SYNTHETIC'
    assert summary['meta']['real_dataset_status'] == 'PENDING_DATASET'
    bad = walk_reals(summary)
    assert not bad, f'fixture summary has REAL-labelled entries: {bad[:5]}'
    for key, item in summary['pending_dataset'].items():
        assert item['status'] == 'FIXTURE_SYNTHETIC', f'{key} status {item["status"]}'
    for key, chk in summary['notebook_claims']['checks'].items():
        if isinstance(chk, dict) and 'match' in chk:
            assert chk['match'] is None, f'fixture claim {key} marked matched to real claim'
            assert 'FIXTURE' in chk['verdict'], f'fixture claim {key} verdict not fixture'
    dp = summary['dhash']['pawpularity_train']
    assert dp['formula_reference_match'] is True, 'dHash scalar reference mismatch'
    assert len(dp['historic_histogram_0_64']) == 65, 'histogram must be 0..64'
    assert sum(dp['historic_histogram_0_64']) == dp['total_pairs'], 'histogram total mismatch'
    # mutated copy must be rejected by the minimal schema
    bad_copy = copy.deepcopy(summary)
    del bad_copy['dataset']
    assert validate_minimal_summary(bad_copy), 'minimal schema failed to reject missing dataset block'
    bad_copy2 = copy.deepcopy(summary)
    bad_copy2['dhash']['pawpularity_train']['historic_histogram_0_64'] = [0] * 10
    assert validate_minimal_summary(bad_copy2), 'minimal schema failed to reject short histogram'
    # key fixture invariants
    inv = summary['schema_validation']
    outliers = inv['adoption_train']['outliers_impossible']
    for col in ('Age', 'Quantity', 'Fee', 'PhotoAmt'):
        assert col in outliers, f'fixture outlier not detected: {col}'
    cov = summary['file_coverage']['adoption']['train']
    assert cov['pets_with_0_photos_actual'] > 0
    assert cov['photos_without_vision_json'] > 0
    assert cov['vision_json_unreadable'] > 0
    assert cov['pets_without_sentiment_json'] > 0
    assert summary['cross_dataset_overlap']['exact_hash_matches_image_pairs'] >= 1
    assert dp['near_dup_pairs'] >= 1
    assert dp['label_noise_near_pairs']['pairs_diff_ge_20'] >= 1
    assert summary['inventory']['parent_claim_minus_sum'] == 2
    assert summary['rescuer_audit']['litters']['n_groups'] >= 1, 'fixture litter not detected'
    return {
        'schema_ok': True,
        'outliers_detected': {k: v['n'] for k, v in outliers.items()},
        'pending_fields': sorted(summary['pending_dataset'].keys()),
        'dhash_near_pairs': dp['near_dup_pairs'],
        'cross_exact_pairs': summary['cross_dataset_overlap']['exact_hash_matches_image_pairs'],
    }


def check_money_ledger(train_csv, audit_json, summary):
    py = sys.executable
    # 1) CSV only: dataset block must match summary exactly
    p1 = run([py, '-W', 'error', 'scripts/money_ledger.py',
              '--dataset', train_csv, '--json'])
    ml1 = json.loads(p1.stdout)
    diffs = [k for k, v in summary['dataset'].items() if ml1['capture'].get(k) != v]
    assert not diffs, f'money_ledger dataset block differs on keys: {diffs}'
    assert ml1.get('pending_dataset'), 'money_ledger should still list PENDING_DATASET without audit'
    assert len(ml1['pending_dataset']) == 6, 'expected six PENDING_DATASET fields'
    # 2) CSV + audit JSON: explicit match proof
    p2 = run([py, '-W', 'error', 'scripts/money_ledger.py',
              '--dataset', train_csv, '--audit-json', audit_json, '--json'])
    ml2 = json.loads(p2.stdout)
    assert 'audit json match: OK' in p2.stderr, 'money_ledger did not print audit match OK'
    assert ml2['pending_dataset_filled'] == summary['pending_dataset']
    # 3) audit JSON consumed directly
    p3 = run([py, '-W', 'error', 'scripts/money_ledger.py',
              '--dataset', audit_json, '--json'])
    ml3 = json.loads(p3.stdout)
    assert 'audit json consumed' in p3.stderr
    assert ml3['pending_dataset_filled'] == summary['pending_dataset']
    assert ml3['pending_dataset'] == []
    diffs3 = [k for k, v in summary['dataset'].items() if ml3['capture'].get(k) != v]
    assert not diffs3, f'money_ledger JSON consumption differs: {diffs3}'
    assert 'ResourceWarning' not in p1.stderr + p2.stderr + p3.stderr
    return {'dataset_keys_matched': len(summary['dataset']),
            'pending_fields_filled': len(summary['pending_dataset'])}


def check_paths_and_git(tmp_dirs):
    # stdlib scan: no personal absolute paths in deliverables
    targets = ['scripts/data_audit.py', 'scripts/splits.py', 'scripts/check_audit.py',
               'requirements.txt', 'docs/03-eda-validation-protocol.md',
               'artifacts/data_audit_summary.json',
               'artifacts/folds_manifest.json']
    existing = [t for t in targets if os.path.exists(os.path.join(ROOT, t))]
    existing += [os.path.join(d, 'data_audit_summary.json') for d in tmp_dirs]
    existing += [os.path.join(d, 'folds_manifest.json') for d in tmp_dirs]
    personal_path_pattern = re.compile('/' + 'home/|/' + 'Users/')
    hits = []
    for path in existing:
        with open(path, encoding='utf-8') as fh:
            for lineno, line in enumerate(fh, 1):
                if personal_path_pattern.search(line):
                    hits.append(f'{path}:{lineno}:{line.rstrip()}')
    assert not hits, 'personal absolute path found:\n' + '\n'.join(hits)
    # git: no tracked CSV/JPG/PNG/ZIP and no visible forbidden artifacts
    ls = subprocess.run(['git', 'ls-files'], cwd=ROOT, capture_output=True, text=True, check=True)
    tracked_bad = [f for f in ls.stdout.splitlines()
                   if f.lower().endswith(FORBIDDEN_EXT)]
    assert not tracked_bad, f'tracked forbidden files: {tracked_bad[:10]}'
    st = subprocess.run(['git', 'status', '--porcelain'], cwd=ROOT,
                        capture_output=True, text=True, check=True)
    visible_bad = [line for line in st.stdout.splitlines()
                   if line[3:].lower().endswith(FORBIDDEN_EXT)]
    assert not visible_bad, f'git status shows forbidden data files: {visible_bad[:10]}'
    return {'rg_clean': True, 'git_tracked_forbidden': 0, 'git_status_forbidden': 0}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--keep', action='store_true', help='keep temp dirs for inspection')
    args = ap.parse_args()
    tmp = tempfile.mkdtemp(prefix='petfinder_audit_gate_')
    dirs = []
    try:
        py = sys.executable
        # ---- two identical runs (seed 42) + one different seed (43)
        runs = {}
        for name, seed in (('a', 42), ('b', 42), ('c', 43)):
            out = os.path.join(tmp, name)
            os.makedirs(out)
            dirs.append(out)
            run([py, '-W', 'error', 'scripts/data_audit.py', '--fixture',
                 '--seed', str(seed), '--out', out])
            run([py, '-W', 'error', 'scripts/splits.py', '--fixture',
                 '--seed', str(seed), '--out', out])
            with open(os.path.join(out, 'data_audit_summary.json'), encoding='utf-8') as fh:
                summary = json.load(fh)
            with open(os.path.join(out, 'folds_manifest.json'), encoding='utf-8') as fh:
                manifest = json.load(fh)
            runs[name] = {'out': out, 'seed': seed, 'summary': summary, 'manifest': manifest}
        report_ok('fixture audit + splits run under python -W error (3 runs)')

        a, b, c = runs['a'], runs['b'], runs['c']
        # ---- determinism / seed sensitivity
        shas = {}
        for key, fname in (('adoption', 'folds_adoption.csv'),
                           ('pawpularity', 'folds_pawpularity.csv')):
            sa = sha256_file(os.path.join(a['out'], fname))
            sb = sha256_file(os.path.join(b['out'], fname))
            sc = sha256_file(os.path.join(c['out'], fname))
            assert sa == sb, f'{fname} sha changed between same-seed runs: {sa} != {sb}'
            assert sa != sc, f'{fname} sha did not change with seed 43'
            assert a['manifest']['files'][key]['sha256'] == sa
            assert c['manifest']['files'][key]['sha256'] == sc
            shas[key] = {'seed42_twice': sa, 'seed43': sc}
        report_ok('same seed => identical CSV sha256; seed 43 => different folds')

        # ---- fold invariants
        adopt_info = check_adoption_folds(os.path.join(a['out'], 'folds_adoption.csv'),
                                          a['manifest'], 42)
        report_ok(f"adoption folds: RescuerID overlap=0, sizes={adopt_info['fold_sizes']}, "
                  f"max class-share dev={adopt_info['max_class_share_deviation']} <= {BALANCE_LIMIT}")
        adopt_info_c = check_adoption_folds(os.path.join(c['out'], 'folds_adoption.csv'),
                                            c['manifest'], 43)
        report_ok(f"adoption folds seed 43 valid: max class-share dev="
                  f"{adopt_info_c['max_class_share_deviation']}")
        paw_info = check_paw_folds(os.path.join(a['out'], 'folds_pawpularity.csv'),
                                   a['manifest'], 42)
        report_ok(f"pawpularity folds: cluster overlap=0, sizes={paw_info['fold_sizes']}, "
                  f"multi-image clusters={paw_info['multi_image_clusters']}")
        check_paw_folds(os.path.join(c['out'], 'folds_pawpularity.csv'), c['manifest'], 43)

        # ---- minimal schema + fixture safety
        summary = a['summary']
        sum_info = check_fixture_summary(summary, a['out'])
        report_ok(f"data_audit_summary.json minimal schema valid; fixture has no REAL labels; "
                  f"mutated copy rejected; pending={sum_info['pending_fields']}")
        # repo artifacts if present must also be fixture-safe
        repo_summary_path = os.path.join(ROOT, 'artifacts', 'data_audit_summary.json')
        if os.path.exists(repo_summary_path):
            with open(repo_summary_path, encoding='utf-8') as fh:
                repo_summary = json.load(fh)
            errs = validate_minimal_summary(repo_summary)
            assert not errs, f'repo artifacts/data_audit_summary.json schema errors: {errs}'
            if repo_summary['meta']['fixture']:
                bad = walk_reals(repo_summary)
                assert not bad, f'repo fixture summary has REAL labels: {bad[:5]}'
            report_ok('repo artifacts/data_audit_summary.json passes minimal schema')

        # ---- money_ledger parity
        train_csv = os.path.join(a['out'], 'fixture_dataset',
                                 'petfinder-adoption-prediction', 'train.csv')
        ml_info = check_money_ledger(train_csv,
                                     os.path.join(a['out'], 'data_audit_summary.json'), summary)
        report_ok(f"money_ledger dataset block matches data_audit_summary.json "
                  f"({ml_info['dataset_keys_matched']} keys); consumes audit JSON "
                  f"({ml_info['pending_fields_filled']} pending fields)")

        # ---- paths + git cleanliness
        path_info = check_paths_and_git([a['out'], b['out'], c['out']])
        report_ok('paths: no personal absolute path; git: no CSV/JPG/PNG/ZIP tracked or visible')

        print('AUDIT GATE OK')
        print(f"  adoption sha256 (seed 42)   : {shas['adoption']['seed42_twice']}")
        print(f"  pawpularity sha256 (seed 42): {shas['pawpularity']['seed42_twice']}")
        print(f"  adoption sha256 (seed 43)   : {shas['adoption']['seed43']}")
        print(f"  pawpularity sha256 (seed 43): {shas['pawpularity']['seed43']}")
        return 0
    finally:
        if args.keep:
            print(f'temp dir kept: {tmp}')
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    raise SystemExit(main())
