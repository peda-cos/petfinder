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

LOWER_TABLE = str.maketrans('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')

CS_PATTERNS = [
    ('stripe_secret_key', r'sk_(?:live|test)_[A-Za-z0-9]{16,}', 'alnum'),
    ('sk_api_key', r'sk-[A-Za-z0-9_-]{20,}', 'alnum'),
    ('stripe_live_key', r'pk_live_[A-Za-z0-9]{16,}', 'alnum'),
    ('google_api_key', r'AIza[0-9A-Za-z_-]{20,}', 'none'),
    ('github_token', r'(?:ghp_|github_pat_|gho_|ghs_|ghr_)[A-Za-z0-9_]{20,}', 'alnum'),
    ('aws_access_key', r'(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])', 'alnum'),
    ('jwt_token', r'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}', 'none'),
    ('slack_token', r'xox[baprs]-[A-Za-z0-9-]{10,}', 'none'),
    ('firecrawl_fc_token', r'fc-[A-Za-z0-9_-]{16,}', 'alnum'),
    ('private_key_block', r'-----BEGIN [A-Z ]*PRIVATE KEY-----', 'none'),
]
LOWER_PATTERNS = [
    ('password_assignment', r'password\s*=\s*[\'"][^\'"]{6,}[\'"]', 'word'),
    ('api_key_assignment', r'api_key\s*=\s*[\'"][^\'"]{6,}[\'"]', 'word'),
    ('json_secret_assignment', r'["\'](?:password|api_key|token|secret)["\']\s*:\s*["\'][^"\']{8,}["\']', 'none'),
    ('password_inline', r'password\s*=\s*[^\s\'"<>{}]{6,}', 'word'),
    ('api_key_inline', r'api_key\s*=\s*[^\s\'"<>{}]{6,}', 'word'),
]
CS_RX = [(name, re.compile(pat), mode) for name, pat, mode in CS_PATTERNS]
LOW_RX = [(name, re.compile(pat), mode) for name, pat, mode in LOWER_PATTERNS]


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


def _boundary_ok(text, start, mode):
    if mode == 'none' or start == 0:
        return True
    ch = text[start - 1]
    if mode == 'word':
        return not (ch.isalnum() or ch == '_')
    if mode == 'alnum':
        return ch not in 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    return True


def scan_text(label, text, findings):
    for name, rx, mode in CS_RX:
        for m in rx.finditer(text):
            if _boundary_ok(text, m.start(), mode):
                findings.append({'pattern': name, 'label': label,
                                 'line': text.count('\n', 0, m.start()) + 1,
                                 'match': text[m.start():m.start() + 12] + '…'})
    low = text.translate(LOWER_TABLE)
    for name, rx, mode in LOW_RX:
        for m in rx.finditer(low):
            if _boundary_ok(low, m.start(), mode):
                findings.append({'pattern': name, 'label': label,
                                 'line': low.count('\n', 0, m.start()) + 1,
                                 'match': text[m.start():m.start() + 12] + '…'})


def scan_bytes(label, data, findings):
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        text = data.decode('latin-1')
    scan_text(label, text, findings)
    if data.startswith(b'\xff\xfe') or data.startswith(b'\xfe\xff'):
        scan_text(label, data.decode('utf-16', errors='replace'), findings)
    elif b'\x00' in data[:4096] and len(data) >= 16:
        s = data[:512]
        odd0 = sum(1 for i in range(1, len(s), 2) if s[i] == 0)
        even0 = sum(1 for i in range(0, len(s), 2) if s[i] == 0)
        if odd0 > len(s) / 8:
            scan_text(label, data.decode('utf-16-le', errors='replace'), findings)
        elif even0 > len(s) / 8:
            scan_text(label, data.decode('utf-16-be', errors='replace'), findings)


def is_credential_path(f):
    base = os.path.basename(f)
    if f == '.env.example' or f.endswith('/.env.example'):
        return False
    return (base in ('.env', 'kaggle.json', '.npmrc')
            or base.startswith('.env.') or '/.env' in f
            or f.startswith('secrets/') or '/secrets/' in f
            or base.endswith(('.pem', '.key', '.p12'))
            or (base.startswith('credentials') and base.endswith('.json')))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json-out', default=None)
    args = ap.parse_args()
    errors = []
    summary = {}

    # 1) git history objects: secret scan + >5MB blobs (one batched cat-file process)
    objs = git_lines('rev-list', '--objects', '--all')
    seen_objects = set()
    shas = []
    paths_by_sha = {}
    for line in objs:
        parts = line.split(' ', 1)
        sha = parts[0]
        if sha not in seen_objects:
            seen_objects.add(sha)
            shas.append(sha)
        if len(parts) == 2 and parts[1] and sha not in paths_by_sha:
            paths_by_sha[sha] = parts[1]

    seen_blobs = set()
    big = []
    history_findings = []
    history_cred_paths = set()
    batch = subprocess.Popen(['git', 'cat-file', '--batch'], cwd=ROOT,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        for sha in shas:
            batch.stdin.write((sha + '\n').encode('ascii'))
            batch.stdin.flush()
            hdr_raw = batch.stdout.readline()
            if not hdr_raw:
                raise RuntimeError(f'git cat-file --batch EOF on {sha}')
            hdr = hdr_raw.decode('utf-8', 'replace').split()
            if len(hdr) < 3 or hdr[1] == 'missing':
                raise RuntimeError(f'git cat-file --batch failed on {sha}: {hdr_raw!r}')
            otype = hdr[1]
            if otype not in ('blob', 'commit', 'tag', 'tree'):
                raise RuntimeError(f'unexpected git object type {otype!r} for {sha}')
            try:
                size = int(hdr[2])
            except ValueError as exc:
                raise RuntimeError(f'bad git cat-file header for {sha}: {hdr}') from exc
            if size < 0:
                raise RuntimeError(f'negative object size for {sha}')
            chunks = []
            remaining = size
            while remaining > 0:
                chunk = batch.stdout.read(remaining)
                if not chunk:
                    raise RuntimeError(f'truncated git object read for {sha}')
                chunks.append(chunk)
                remaining -= len(chunk)
            data = b''.join(chunks)
            if batch.stdout.read(1) != b'\n':
                raise RuntimeError(f'missing cat-file record terminator after {sha}')
            path = paths_by_sha.get(sha, '')
            if otype == 'blob':
                seen_blobs.add(sha)
                scan_bytes(f'history:{path or sha}', data, history_findings)
                if size > MAX_BYTES:
                    big.append({'sha': sha, 'path': path, 'bytes': size})
            elif otype in ('commit', 'tag'):
                scan_bytes(f'history-{otype}:{sha[:12]}', data, history_findings)
        batch.stdin.close()
        rc = batch.wait(timeout=30)
        if rc != 0:
            raise RuntimeError(f'git cat-file --batch exited with {rc}')
    finally:
        if batch.stdin and not batch.stdin.closed:
            try:
                batch.stdin.close()
            except BrokenPipeError:
                pass
        if batch.poll() is None:
            batch.kill()
        batch.wait(timeout=30)
        if batch.stdout and not batch.stdout.closed:
            batch.stdout.close()

    for path in sorted(set(paths_by_sha.values())):
        scan_text(f'history-path:{path}', path, history_findings)
        if is_credential_path(path):
            history_cred_paths.add(path)
    if history_cred_paths:
        errors.append(f'credential-like file in git history: {sorted(history_cred_paths)[:10]}')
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
    credential_names = sorted(f for f in tracked if is_credential_path(f))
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
                    '.svg', '.txt', '.xml')
        public_origin = os.environ.get('PUBLIC_ORIGIN', '').rstrip('/')
        if not public_origin:
            with open(os.path.join(ROOT, 'wrangler.toml'), encoding='utf-8') as wh:
                m_name = re.search(r'^name\s*=\s*"([^"]+)"', wh.read(), re.M)
            public_origin = f'https://{m_name.group(1)}.pages.dev' if m_name else ''
        allowed_urls = {
            'https://schema.org',
            'http://www.sitemaps.org/schemas/sitemap/0.9',
            public_origin,
            public_origin + '/',
            public_origin + '/assets/cover.png',
            public_origin + '/sitemap.xml',
        }
        for f in dist_files:
            if not (f.endswith(text_ext) or f in ('_headers', 'sw.js')):
                continue
            with open(os.path.join(DIST, f), encoding='utf-8') as fh:
                text = fh.read()
            if 'PetID-Image' in text:
                errors.append(f'starter image token in dist/{f}')
            bad_urls = [u for u in re.findall(r"https?://[^\s\"'<>)[\]]+", text, re.I)
                        if u not in allowed_urls]
            if bad_urls:
                errors.append(f'external URL in dist/{f}: {bad_urls[:3]}')
            if re.search(r'(src|href)\s*=\s*["\']//', text, re.I):
                errors.append(f'protocol-relative URL in dist/{f}')
        summary['dist_files'] = len(dist_files)
        summary['dist_pngs'] = sorted(dist_pngs)
        summary['dist_bytes'] = sum(os.path.getsize(os.path.join(DIST, f))
                                    for f in dist_files)

    # 3 + 6 + literals: single read pass per worktree file
    tree_findings = []
    literal_map = {
        'kaggle_json': 'kaggle.json',
        'dot_env': '.env',
        'password_eq': 'password' + '=',
        'api_key_eq': 'api_key' + '=',
    }
    literals = {k: 0 for k in literal_map}
    personal = []
    for f in sorted(set(tracked) | set(untracked)):
        full = os.path.join(ROOT, f)
        if (not os.path.isfile(full) or os.path.islink(full)
                or os.path.getsize(full) > MAX_BYTES):
            continue
        with open(full, 'rb') as fh:
            data = fh.read()
        scan_bytes(f'worktree:{f}', data, tree_findings)
        if is_text(data):
            text = data.decode('utf-8', errors='replace')
            for i, line in enumerate(text.splitlines(), 1):
                if '/ho' + 'me/' in line or '/Us' + 'ers/' in line:
                    personal.append(f'{f}:{i}')
            if not f.endswith('.ipynb'):
                for k, needle in literal_map.items():
                    literals[k] += text.count(needle)
    if tree_findings:
        errors.append(f'secret pattern in working tree: {tree_findings[:5]}')
    summary['worktree_secret_matches'] = len(tree_findings)
    if personal:
        errors.append(f'personal absolute path found: {personal[:5]}')
    summary['personal_path_matches'] = len(personal)
    summary['literal_mentions_in_docs_ignore_code'] = literals

    # 7) required public compliance files
    required = ['LICENSE', 'DOCS_LICENSE.md', 'README.md', 'wrangler.toml']
    missing = [f for f in required if not os.path.isfile(os.path.join(ROOT, f))]
    if missing:
        errors.append(f'missing required public files: {missing}')
    summary['required_files_present'] = len(required) - len(missing)

    ok = not errors
    summary['ok'] = ok
    summary['errors'] = errors
    if args.json_out:
        out = os.path.abspath(os.path.join(ROOT, args.json_out))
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
