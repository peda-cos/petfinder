#!/usr/bin/env python3
"""Security, secret and public-build hygiene gate (stdlib only).

Scans the full git object graph (history, not only the working tree), the index,
untracked non-ignored files and dist/ for secrets, oversized files, forbidden
dataset artifacts, local absolute paths and attribution/license prerequisites.

Usage: python scripts/security_audit.py [--json-out artifacts/security_audit.json]
Exit 0 only when every check passes.
"""
import argparse
import json
import os
import re
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
DIST = os.path.join(ROOT, 'dist')
FORBIDDEN_EXT = ('.csv', '.jpg', '.jpeg', '.png', '.zip', '.tar', '.gz', '.7z')
ALLOWED_DIST_PNG = {
    'assets/cover.png', 'assets/icon-192.png', 'assets/icon-512.png',
}
MAX_BYTES = 5 * 1024 * 1024

SECRET_PATTERNS = [
    ('stripe_or_sk_key', re.compile(r'(?<![A-Za-z0-9])sk-(?:live_|test_)?[A-Za-z0-9_-]{16,}')),
    ('stripe_live_key', re.compile(r'(?<![A-Za-z0-9])pk_live_[A-Za-z0-9]{16,}')),
    ('google_api_key', re.compile(r'AIza[0-9A-Za-z_-]{20,}')),
    ('github_token', re.compile(r'ghp_[A-Za-z0-9]{20,}')),
    ('firecrawl_fc_token', re.compile(r'(?<![A-Za-z0-9])fc-[A-Za-z0-9_-]{16,}')),
    ('private_key_block', re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----')),
    ('password_assignment', re.compile(r'(?i)\bpassword\s*=\s*[\'"][^\'"]{6,}[\'"]')),
    ('api_key_assignment', re.compile(r'(?i)\bapi_key\s*=\s*[\'"][^\'"]{6,}[\'"]')),
    ('password_inline', re.compile(r'(?i)\bpassword\s*=\s*[^\s\'"<>{}]{6,}')),
    ('api_key_inline', re.compile(r'(?i)\bapi_key\s*=\s*[^\s\'"<>{}]{6,}')),
]


def run(cmd, cwd=ROOT):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)


def git_lines(*args):
    proc = run(['git', *args])
    if proc.returncode != 0:
        raise RuntimeError(f'git {" ".join(args)} failed: {proc.stderr.strip()}')
    return proc.stdout.splitlines()


def is_text(data):
    if b'\x00' in data[:8192]:
        return False
    try:
        data.decode('utf-8')
        return True
    except UnicodeDecodeError:
        return False


def scan_text(label, text, findings):
    for name, rx in SECRET_PATTERNS:
        for m in rx.finditer(text):
            line = text.count('\n', 0, m.start()) + 1
            findings.append({'pattern': name, 'label': label, 'line': line,
                             'match': m.group(0)[:12] + '…'})


def scan_blob(sha, label, findings):
    proc = subprocess.run(['git', 'cat-file', '-p', sha], cwd=ROOT,
                          capture_output=True)
    if proc.returncode != 0:
        return 0
    data = proc.stdout
    if is_text(data):
        scan_text(label, data.decode('utf-8', errors='replace'), findings)
    return len(data)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json-out', default=None)
    args = ap.parse_args()
    errors = []
    summary = {}

    # 1) git history objects: secret scan + >5MB blobs
    objs = git_lines('rev-list', '--objects', '--all')
    seen_blobs = set()
    big = []
    history_findings = []
    blob_sizes = {}
    for line in objs:
        parts = line.split(' ', 1)
        sha = parts[0]
        path = parts[1] if len(parts) > 1 else ''
        if sha in seen_blobs:
            continue
        t = run(['git', 'cat-file', '-t', sha]).stdout.strip()
        if t != 'blob':
            continue
        seen_blobs.add(sha)
        size = scan_blob(sha, f'history:{path or sha}', history_findings)
        blob_sizes[sha] = (size, path)
        if size > MAX_BYTES:
            big.append({'sha': sha, 'path': path, 'bytes': size})
    if history_findings:
        errors.append(f'secret pattern in git history: {history_findings[:5]}')
    if big:
        errors.append(f'git object >5MB: {big[:5]}')
    summary['history_blobs_scanned'] = len(seen_blobs)
    summary['history_secret_matches'] = len(history_findings)
    summary['history_objects_over_5mb'] = len(big)

    # 2) tracked files: names, sizes, forbidden types, untracked visible
    tracked = git_lines('ls-files')
    tracked_bad = [f for f in tracked if f.lower().endswith(FORBIDDEN_EXT)]
    if tracked_bad:
        errors.append(f'forbidden tracked file types: {tracked_bad[:10]}')
    credential_names = [f for f in tracked
                        if os.path.basename(f) in ('.env', 'kaggle.json') or
                        f.startswith('.env.') or '/.env' in f]
    if credential_names:
        errors.append(f'credential-like file tracked: {credential_names}')
    tracked_large = []
    for f in tracked:
        full = os.path.join(ROOT, f)
        if os.path.exists(full) and os.path.getsize(full) > MAX_BYTES:
            tracked_large.append({'path': f, 'bytes': os.path.getsize(full)})
    if tracked_large:
        errors.append(f'tracked file >5MB: {tracked_large}')

    untracked = [l for l in git_lines('ls-files', '-o', '--exclude-standard')]
    untracked_bad = [f for f in untracked if f.lower().endswith(FORBIDDEN_EXT)]
    if untracked_bad:
        errors.append(f'untracked visible forbidden file types: {untracked_bad[:10]}')

    # 3) working tree secret scan (tracked + visible untracked text)
    tree_findings = []
    for f in sorted(set(tracked) | set(untracked)):
        full = os.path.join(ROOT, f)
        if not os.path.isfile(full) or os.path.getsize(full) > MAX_BYTES:
            continue
        with open(full, 'rb') as fh:
            data = fh.read()
        if is_text(data):
            scan_text(f'worktree:{f}', data.decode('utf-8', errors='replace'), tree_findings)
    if tree_findings:
        errors.append(f'secret pattern in working tree: {tree_findings[:5]}')
    summary['worktree_secret_matches'] = len(tree_findings)

    # 4) .gitignore blocks sensitive/generated paths
    must_ignore = [
        '.env', '.env.local', 'kaggle.json', 'secrets/key.txt',
        'datasets/train.csv', 'train.csv', 'photo.jpg', 'data.zip',
        'artifacts/fixture_dataset/x.jpg', 'dist/index.html',
    ]
    not_ignored = []
    for p in must_ignore:
        proc = run(['git', 'check-ignore', '-q', p])
        if proc.returncode != 0:
            not_ignored.append(p)
    if not_ignored:
        errors.append(f'.gitignore does not block: {not_ignored}')
    summary['gitignore_blocked_paths'] = len(must_ignore) - len(not_ignored)

    # 5) dist/ public build hygiene + attribution inventory
    dist_files = []
    if not os.path.isdir(DIST):
        errors.append('dist/ missing — run node app/scripts/build.mjs')
    else:
        for dirpath, _, filenames in os.walk(DIST):
            for name in filenames:
                full = os.path.join(dirpath, name)
                dist_files.append(os.path.relpath(full, DIST).replace(os.sep, '/'))
        dist_files.sort()
        dist_bad = [f for f in dist_files if f.lower().endswith(FORBIDDEN_EXT)
                    and f not in ALLOWED_DIST_PNG]
        if dist_bad:
            errors.append(f'forbidden file types in dist/: {dist_bad}')
        dist_pngs = {f for f in dist_files if f.lower().endswith('.png')}
        if dist_pngs != ALLOWED_DIST_PNG:
            errors.append(f'dist/ PNG inventory mismatch: {sorted(dist_pngs)}')
        for f in dist_files:
            full = os.path.join(DIST, f)
            if os.path.getsize(full) > MAX_BYTES:
                errors.append(f'dist file >5MB: {f}')
        text_ext = ('.html', '.css', '.js', '.mjs', '.json', '.webmanifest',
                    '.svg', '.txt')
        for f in dist_files:
            if not (f.endswith(text_ext) or f in ('_headers', 'sw.js')):
                continue
            with open(os.path.join(DIST, f), encoding='utf-8') as fh:
                text = fh.read()
            if 'PetID-Image' in text:
                errors.append(f'starter image token in dist/{f}')
            if re.search(r'https?://', text):
                errors.append(f'external URL in dist/{f}')
            if re.search(r'(src|href)\s*=\s*["\']//', text, re.I):
                errors.append(f'protocol-relative URL in dist/{f}')
        summary['dist_files'] = len(dist_files)
        summary['dist_pngs'] = sorted(dist_pngs)
        summary['dist_bytes'] = sum(os.path.getsize(os.path.join(DIST, f))
                                    for f in dist_files)

    # 6) personal absolute paths in tracked + visible untracked text
    personal = []
    for f in sorted(set(tracked) | set(untracked)):
        full = os.path.join(ROOT, f)
        if not os.path.isfile(full) or os.path.getsize(full) > MAX_BYTES:
            continue
        with open(full, 'rb') as fh:
            data = fh.read()
        if not is_text(data):
            continue
        for i, line in enumerate(data.decode('utf-8', errors='replace').splitlines(), 1):
            if '/ho' + 'me/' in line or '/Us' + 'ers/' in line:
                personal.append(f'{f}:{i}')
    if personal:
        errors.append(f'personal absolute path found: {personal[:5]}')
    summary['personal_path_matches'] = len(personal)

    # 7) required public compliance files
    required = ['LICENSE', 'DOCS_LICENSE.md', 'README.md', 'wrangler.toml']
    missing = [f for f in required if not os.path.isfile(os.path.join(ROOT, f))]
    if missing:
        errors.append(f'missing required public files: {missing}')
    summary['required_files_present'] = len(required) - len(missing)

    # informational literal mentions (docs/.gitignore) — never secret values
    literal_map = {
        'kaggle_json': 'kaggle.json',
        'dot_env': '.env',
        'password_eq': 'password' + '=',
        'api_key_eq': 'api_key' + '=',
    }
    literals = {k: 0 for k in literal_map}
    for f in sorted(set(tracked) | set(untracked)):
        full = os.path.join(ROOT, f)
        if not os.path.isfile(full) or os.path.getsize(full) > MAX_BYTES:
            continue
        if f.endswith(('.ipynb',)):
            continue
        with open(full, encoding='utf-8', errors='ignore') as fh:
            text = fh.read()
        for k, needle in literal_map.items():
            literals[k] += text.count(needle)
    summary['literal_mentions_in_docs_ignore_code'] = literals

    ok = not errors
    summary['ok'] = ok
    summary['errors'] = errors
    if args.json_out:
        out = os.path.join(ROOT, args.json_out)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, 'w', encoding='utf-8') as fh:
            json.dump(summary, fh, indent=2, sort_keys=True)
            fh.write('\n')
    if ok:
        print(f"SECURITY HYGIENE OK · history blobs={summary['history_blobs_scanned']} · "
              f"dist files={summary.get('dist_files', 0)} · "
              f"gitignore paths={summary['gitignore_blocked_paths']}/{len(must_ignore)}")
        print(f"  secrets in history/worktree: 0 · >5MB objects: 0 · "
              f"personal paths: 0 · dist PNGs: {summary.get('dist_pngs')}")
        return 0
    print('SECURITY HYGIENE FAILED:', file=sys.stderr)
    for e in errors:
        print('  -', e, file=sys.stderr)
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
