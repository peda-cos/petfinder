#!/usr/bin/env python3
"""Validate schemas/, examples/ and the parity vector (Python stdlib + jsonschema).

Checks:
  1. every schemas/*.json is a valid Draft 2020-12 schema;
  2. examples/<name>.valid.json passes, examples/<name>.invalid.json fails;
  3. feature_contract.valid.json content_hash matches the canonical feature list;
  4. schemas/parity_vector.json is bound to that contract hash and has the
     same feature order / length as the contract;
  5. artifacts/unit_economics.json validates against the unit economics schema;
  6. no starter photo or secret file is referenced by the contracts.

Exit code 0 only if every check passes.
"""
import glob
import hashlib
import json
import os
import sys

from jsonschema import Draft202012Validator, FormatChecker

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
SCHEMAS = os.path.join(ROOT, 'schemas')
EXAMPLES = os.path.join(SCHEMAS, 'examples')
DATA_ONLY = {'parity_vector.json'}


def load(path):
    with open(path, encoding='utf-8') as fh:
        return json.load(fh)


def canonical_contract_hash(doc):
    canon = json.dumps(
        {k: doc[k] for k in ('feature_contract_version', 'preprocessing', 'features')},
        sort_keys=True, separators=(',', ':')).encode()
    return 'sha256:' + hashlib.sha256(canon).hexdigest()


def main():
    errors = []
    checked = []
    schema_files = sorted(f for f in glob.glob(os.path.join(SCHEMAS, '*.json'))
                          if os.path.basename(f) not in DATA_ONLY)
    for path in schema_files:
        name = os.path.basename(path)[:-5]
        schema = load(path)
        Draft202012Validator.check_schema(schema)
        validator = Draft202012Validator(schema, format_checker=FormatChecker())
        for kind, expect_valid in (('valid', True), ('invalid', False)):
            ex_path = os.path.join(EXAMPLES, f'{name}.{kind}.json')
            if not os.path.exists(ex_path):
                errors.append(f'missing example: {ex_path}')
                continue
            instance = load(ex_path)
            errs = sorted(validator.iter_errors(instance), key=lambda e: list(e.path))
            is_valid = not errs
            if is_valid != expect_valid:
                detail = errs[0].message if errs else 'unexpectedly valid'
                errors.append(f'{name}.{kind}.json: expected valid={expect_valid}, got {is_valid} ({detail})')
            else:
                checked.append(f'{name}.{kind}.json')
    # contract hash consistency
    fc = load(os.path.join(EXAMPLES, 'feature_contract.valid.json'))
    recomputed = canonical_contract_hash(fc)
    if fc['content_hash'] != recomputed:
        errors.append(f'feature_contract content_hash mismatch: {fc["content_hash"]} != {recomputed}')
    else:
        checked.append('feature_contract.content_hash')
    # golden parity vector binding
    pv = load(os.path.join(SCHEMAS, 'parity_vector.json'))
    if pv['feature_contract_version'] != fc['feature_contract_version']:
        errors.append('parity_vector feature_contract_version mismatch')
    if pv['feature_contract_hash'] != fc['content_hash']:
        errors.append('parity_vector feature_contract_hash mismatch')
    feats = [f['name'] for f in fc['features']]
    if pv['expected_features']['order'] != feats:
        errors.append('parity_vector feature order != feature_contract order')
    if len(pv['expected_features']['values']) != len(feats):
        errors.append('parity_vector feature values length != feature count')
    if [f['index'] for f in fc['features']] != list(range(len(feats))):
        errors.append('feature_contract feature indices are not 0..N-1 in order')
    if pv['model_hash_status'] not in ('PENDING_MODEL', 'PINNED'):
        errors.append('parity_vector model_hash_status invalid')
    if pv['model_hash_status'] == 'PENDING_MODEL' and pv['model_hash'] is not None:
        errors.append('parity_vector model_hash must be null while PENDING_MODEL')
    checked.append('parity_vector.binding')
    # single numeric source of truth validates against its schema
    ue_path = os.path.join(ROOT, 'artifacts', 'unit_economics.json')
    if not os.path.exists(ue_path):
        errors.append('missing artifact: artifacts/unit_economics.json')
    else:
        ue_schema = load(os.path.join(SCHEMAS, 'unit_economics.schema.json'))
        ue_instance = load(ue_path)
        ue_errs = sorted(Draft202012Validator(ue_schema, format_checker=FormatChecker()).iter_errors(ue_instance),
                         key=lambda e: list(e.path))
        if ue_errs:
            errors.append(f'unit_economics.json schema errors: {ue_errs[0].message} at {list(ue_errs[0].path)}')
        else:
            checked.append('artifacts/unit_economics.json')
    # no photo/secret artifacts referenced in contracts
    for path in schema_files + glob.glob(os.path.join(EXAMPLES, '*.json')) + [os.path.join(SCHEMAS, 'parity_vector.json')]:
        with open(path, encoding='utf-8') as fh:
            text = fh.read()
        for bad in ('.jpg', '.jpeg', '.png', 'sk_live_', 'pk_live_', 'kaggle.json'):
            if bad in text:
                errors.append(f'{os.path.relpath(path, ROOT)} references forbidden token {bad!r}')
    checked.append('no-photo/secret-token scan')
    if errors:
        print('SCHEMA CHECK FAILED:', file=sys.stderr)
        for e in errors:
            print('  -', e, file=sys.stderr)
        return 1
    print(f'schema check OK: {len(schema_files)} schemas, {len(checked)} checks')
    for c in checked:
        print('  ok', c)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
