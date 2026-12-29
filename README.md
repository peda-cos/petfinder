# PawPilot + CareDay — validation repository

Static PWA, model artifacts, schemas, economics simulator and executable gates for
the PawPilot + CareDay fixture build. All numbers and model artifacts are
**FIXTURE_SYNTHETIC** (synthetic fixture data, no real PetFinder.my dataset rows
or photos); real-dataset reruns remain pending dataset download.

Deployed: https://pawpilot-careday.pages.dev (Cloudflare Pages project `pawpilot-careday`). Run `scripts/verify_public.sh https://pawpilot-careday.pages.dev` to check the published build. Canonical, `og:image` and sitemap origins are derived from `wrangler.toml` at build time (`PUBLIC_ORIGIN` env var overrides). `scripts/verify_public.sh` also checks HSTS, root crawlability (`noindex` absent) and `robots.txt`/`sitemap.xml`; run it after a human-approved `deploy-pages.yml` run because the host serves the last deployed build, not unreleased `HEAD`.

## Quickstart

Requirements: Node 22, Python 3.14, Chrome/Chromium for the browser gate.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

# Build dist/ and run the gates (same sequence as .github/workflows/ci.yml)
node app/scripts/build.mjs
node --test app/tests/core.test.mjs
node --test app/tests/headers.test.mjs
CHROME_BIN=/usr/bin/google-chrome-stable node --test app/tests/browser.test.mjs
node app/scripts/check_contrast.mjs
python -W error scripts/check_schemas.py
python -W error scripts/check_audit.py
python -W error src/verify_parity.py
python -W error src/economics_sim.py --check-economics
python -W error scripts/money_ledger.py --check-adr
python -W error -m unittest discover -s tests -v
python -W error scripts/security_audit.py --json-out artifacts/security_audit.json
```

Serve the local build with `node app/scripts/serve.mjs` (default port 8080).

## Gates and expected output

- `app/tests/core.test.mjs`: 12 tests (contract, JSON-GBDT parity, dHash, M4 rules, ledger, economics).
- `app/tests/headers.test.mjs`: 5 tests (CSP, HSTS/Cache-Control, CORS, `_headers`, path traversal, SEO/robots/sitemap inventory).
- `app/tests/browser.test.mjs`: 20 headless-Chrome tests: 8 surfaces x 8 widths (320-1920) matrix, 390x844 and 1440x900 flows, and the 1280/1440/1920 desktop layout gate (single light theme).
- `app/scripts/check_contrast.mjs`: 55/55 WCAG AA color pairs (single light theme).
- `scripts/check_schemas.py`: `schema check OK: 6 schemas, 16 checks`.
- `scripts/check_audit.py`: `AUDIT GATE OK` (frozen fixture folds, no group leakage).
- `src/verify_parity.py`: `parity OK` with `max_abs_diff=1.819e-12` (tolerance `<= 0.0001`).
- `src/economics_sim.py --check-economics`: artifact bound to ledger and metrics.
- `scripts/money_ledger.py --check-adr`: cost tables in `docs/02-architecture-adr.md` match the ledger.
- `python -m unittest discover -s tests`: 26 tests (11 delivery gates + 10 contract/artifact + 5 economics).
- `scripts/security_audit.py`: `SECURITY HYGIENE OK` over full git history, worktree and `dist/`.

## Fixture metrics and artifacts

From `artifacts/metrics.json` (`FIXTURE_SYNTHETIC`):

| Metric | Value |
|---|---|
| M1 MAE (RM) | RM549.55 |
| M1 QWK (in-fold thresholds) | 0.0122 |
| M1 ROC-AUC (long stay) | 0.4411 |
| Python/JS parity max_abs_diff | 1.819e-12 |

Model bundle gzip-9 size is 17,991 B (M1 + M3; budget 256,000 B). Unit economics
live in `artifacts/unit_economics.json` and `scripts/pricing_quotes.json`;
`scripts/money_ledger.py --json` prints the full ledger.

## Repository layout

- `app/`: vanilla ES-module PWA, shared `app/core/` modules, build/serve/contrast scripts, Node tests.
- `src/`: Python feature extraction, JSON-GBDT export/eval, parity and economics simulator.
- `scripts/`: schema, audit, ledger, split and security gates plus `pricing_quotes.json`.
- `schemas/`: Draft 2020-12 schemas, valid/invalid examples and pinned parity vector.
- `artifacts/`: pinned fixture model, metrics, metadata, folds manifest and unit economics.
- `tests/`: Python unittest suites executed by the CI workflow.
- `docs/02-architecture-adr.md`: generated cost/quote tables checked by `--check-adr`.
- `.github/workflows/ci.yml`: executable CI gate sequence.

## Licenses

Code, scripts and model weights are MIT (see `LICENSE`). Documentation is CC BY 4.0
(see `DOCS_LICENSE.md`); third-party competition data is not relicensed and is not
included in this repository.

## AI-assistance disclosure

AI coding assistants were used to help write code, tests and documentation. All
code and numbers in this repository are reproducible from the gates above and are
labelled `FIXTURE_SYNTHETIC`; they are not claimed as real-world or real-dataset
results.
