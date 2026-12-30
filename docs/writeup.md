# PawPilot + CareDay — in-browser Care Passport for PetFinder.my rescue pets

**Headline:** A zero-backend Care Passport runs a browser JSON-GBDT cost model and photo diagnostics, converts a simulated RM9 passport into verified RM6 care days, and embeds in PetFinder.my as a sandboxed iframe.

**Provenance:** all numbers are `FIXTURE_SYNTHETIC` (400 adoption rows, 60 rescuers, 80 Pawpularity records, seed 42), not field evidence.

**TL;DR — three verified facts.**
1. M1 failed its gate (OOF MAE RM549.55 vs median RM592.45, 7.24% < 20%; holdout error 73.17% > 25%), so the product fallback ships: photo/card + checklist, cost as estimate with a P10–P90 band.
2. Per 1,000 MAU/month, net delivered is RM63.99 P50 (P10–P90 RM33.44–RM151.86) against RM0.00 hosting + inference.
3. Chrome measured 1.9 ms UI / 34 ms click-to-result mobile (1.7 / 35 desktop) with 0 network requests; the add-on is an embeddable sandboxed iframe.

## Data Science & Modeling (30%)

The public notebook (`notebooks/petfinder_ai_fur_good_solution.ipynb`) runs repository code end to end and reads every number from `artifacts/metrics.json`. Frozen GroupKFold folds split adoption rows by `RescuerID` (60 rescuers, 0 overlap) and Pawpularity photos by dHash cluster. Encoders, scalers, thresholds, calibration and quantile bands fit inside the training fold only.

7 baselines/ablations test the model: M0 median (MAE RM592.45), M0b age×species (RM617.43), M1 logistic/ridge (RM599.31), diagnostic M2/M2b, grouped M3 LightGBM (RM549.55, QWK 0.0122, Brier long-stay 0.2228, ECE 0.0289, ROC-AUC 0.4411) and M4 with text/photo/TE. Conformal coverage is 0.8000 at 80% and 0.8925 at 90%. The permuted-label negative control gets ROC-AUC 0.474 ± 0.031, so the pipeline does not manufacture signal.

23 error slices expose where the estimate breaks, including zero-count slices reported as n=0. The worst populated segment is small rescuers (≤5 listings, n=20, MAE RM647.44 vs RM549.55 overall). M2 failed (Spearman -0.0282, R² -0.3250) and is diagnostics-only. M3 has n_pos=5, so it remains descriptive and `PENDING_DATASET`; dHash Hamming ≤6 is deterministic.

Leakage is measured: reference diagnostic grouped AUC 0.435442, stratified 0.539359, leaky full-row transform 0.765598 (gaps +0.103917, +0.330156). On primary M3 features the same-scheme stratified−grouped AUC gap is +0.0004; the RescuerID target-encoding gap is +0.0205; the real-data gap is `PENDING_DATASET`.

Anti-abuse M4 is deterministic rules: single-use nonce, dHash Hamming ≤6 → `BLOCK`, same-pet score <0.60 → `REVIEW`, dwell <1 s → `REVIEW`, velocity buckets and rate limit. Synthetic stress suite: 1000 schema-valid telemetry rows (700 attacks, 300 legit), TPR 1.0 and FPR 0.10 — stress-test only, never field TPR/FPR. An OOD combo of all signals blocks 100/100; 100/100 spoofed headers fail schema; telemetry carries no IP, photo or free text. Parity on 225 samples: max absolute difference 1.819e-12 (features 0.0); bundle 17,991 B gzip-9 ≤ 256,000 B.

## Impact & Viability (30%)

**Who pays and how money reaches rescues.** The pet owner pays RM9 for a Care Passport useful for their own pet; it is a purchase, not a charity appeal. In the v1 simulated ledger, 1,000 verified visitors at 15 purchases produce RM135 gross: shelter RM15.49, individual rescuer RM46.47, PetFinder.my RM61.95, reserve RM6.75, review RM4.34, PSP fee RM0.00 (100% of gross; recipients 100% of net). The 50/50 net split funds the care-day pool and PetFinder.my's Medical Fund; individual rescuers settle clinic-direct against a simulated invoice, reflecting clinic debt.

**REAL vs SIMULATED.** REAL: contract features, browser JSON-GBDT inference (`simulation=false`), canvas diagnostics, dHash/M3 score, M4 verdicts, split arithmetic and ledger idempotency/hash chain. SIMULATED: checkout (`mock-simulated`, live=false, fee RM0.00), ledger events (`simulation=true`), release receipt, sponsor match and all money; the UI shows `SIMULATED / SANDBOX — No real charges`. The sponsor hook is an invented optional mock sponsor, capped at RM50 P50 per 1,000 MAU; match raises P50 net to RM97.41. Live Stripe MY at RM1.27/ticket (3% + RM1.00; FPX unverified) would cut net to RM54.61 and needs re-pricing before enabling.

**Safeguards and kill case.** Reused nonces return `BLOCK` with exactly 1 `CARE_DAY_RELEASED` event; recycled photos, velocity abuse and OOD combos block, while poor genuine photos go to `REVIEW`, never an error. On a synthetic 50%-malicious mix, loss falls from RM82.06 to RM32.18 at the synthetic point and RM21.70 at the 2% FPR target. Attackers need block rates above 77.78% (match 0.5) or 83.33% (match 1.0) to stop profiting. The economy stays cash-positive at 10/14/15 purchases (net RM41.30/RM57.82/RM61.95), but the kill rule stops PawPilot below 15 purchases and falls back to CareDay/PawProof.

## Functionality & User Experience (20%)

The product is a static PWA served from `dist/`: no framework, npm dependencies or backend on the critical path. In headless Chrome at 390×844 and 1440×900, a fresh profile (new photo plus description) renders with 0 network requests; DOMContentLoaded is 75.0–77.7 ms. Boundary cases: `.txt` renamed `.jpg` is rejected by magic-byte check; XSS in filename/description is escaped; malformed inputs (age 999, quantity 0, fee −50, photo amount 99, long description) return finite RM372.17 with “Inputs outside the contract”, no `NaN`/`undefined`; 1×1 image, missing photo or no-photo profile degrades without a crash.

The add-on is a sandboxed iframe (`sandbox="allow-scripts allow-forms"`, no `allow-same-origin`, no `allow-top-navigation`) using only `pawpilot:resize` and `pawpilot:receipt` `postMessage` events; Chrome confirms `localStorage`, cookies and parent DOM access throw `SecurityError`. Contrast passes WCAG AA, focus is visible, and dynamic text uses `textContent`. The public build ships procedural PNGs only; no starter photo or CSV is in `dist/`.

## Operating Cost & Margin (10%)

Costs come from `scripts/money_ledger.py` quotes and `artifacts/unit_economics.json`; every number is monthly per 1,000 MAU in RM (USD at 4.20).

| Metric per 1,000 MAU/month | P10 | P50 | P90 |
|---|---:|---:|---:|
| Hosting + inference | RM0.00 | RM0.00 | RM0.00 |
| Gross funds | RM72.96 | RM139.61 | RM329.48 |
| Net delivered (payer-only) | RM33.44 | RM63.99 | RM151.86 |
| Care days at RM6/day | 5.57 | 10.66 | 25.31 |

Hosting + inference is RM0.00 on Cloudflare Pages free static tier because inference runs in the browser (no paid API chain, no server); the static bundle is 17,991 B gzip-9. At 500,000 MAU the artifact records 9,000,000 requests/month and 89.41 GB/month at the same RM0.00 cost. Reserve + review P50 RM11.46; ROI 5.59×. Live Stripe lowers P50 net to RM54.61 (`if_live_stripe` in UI); a cloud API at $90/1,000 users would exceed funds raised, keeping JSON-GBDT client-side.

## Writeup & Demo Video (10%)

Public repository: https://github.com/peda-cos/petfinder. Live demo: https://pawpilot-careday.pages.dev. Public Kaggle Notebook: https://www.kaggle.com/code/spukobr/petfinder-ai-fur-good-pawpilot-careday. YouTube walkthrough: https://youtu.be/lD8jMRTxQKs. All four links are attached to this Writeup's Required Attachments. The notebook (`notebooks/petfinder_ai_fur_good_solution.ipynb`) runs the complete pipeline end to end from a clean clone, verified as public Kaggle Version 3 in 131.7 s including pinned requirements when the host image differs (`scripts/data_audit.py`, `scripts/splits.py`, `src/train.py`, `src/economics_sim.py`, `src/export_model.py --check`, `src/verify_parity.py`, `scripts/check_schemas.py`). The 2:04 demo video shows a fresh input in the running app first (new photo + new description), never a logo or context slide, then walks through the estimate band, simulated checkout and hash-chained ledger, care-day verification, unit economics, anti-abuse verdicts and the sandboxed iframe embed. The Media Gallery carries a 16:9 cover (tested at 320×180) and six product screenshots matching the rubric criteria.

## Limitations, Safety & Transparency

The real starter dataset (3.52 GB, 173,794 files) was never downloaded, so all model, economic and stress numbers are `FIXTURE_SYNTHETIC`; six `PENDING_DATASET` fields remain `rescuer_unique_combined`, `rescuer_listing_count_quantiles`, `fee_distribution_bands`, `quantity_distribution`, `state_care_cost_splits`, `breed_care_cost_splits`. Historical 2018–2019 Malaysian listings limit external validity; conversion, ticket, care-day cost (RM4/6/10), FPR prior and sponsor parameters are assumptions. M3 has n_pos=5; M4 has synthetic TPR/FPR only; no tax receipt/LHDN status exists; the v1 nonce is client-side and forgeable; Workers Paid and FPX Stripe rates are unverified. Payment hooks are simulated; the system is purely digital and never scrapes live PetFinder.my (rules §6.a).

Data and photo policy follows the competition rules §4.b (no redistribution of Competition Data) and host clarifications: starter photos in the demo video are allowed with proper accreditation and no blur; a limited attributed subset is allowed in the public demo with downloads judge-gated. The public build uses procedural PNGs only; any starter photo in a judge-gated demo/video carries the attribution “PetFinder.my competition starter dataset” and its identifiers. Code and model weights are MIT (`LICENSE`); original docs and this Writeup are CC BY 4.0 (`DOCS_LICENSE.md`), with third-party Competition Data excluded from relicensing per rules §B.5.a. No credentials or keys appear here or in the notebook.

**AI-assistance disclosure:** generative AI coding assistants helped draft/refactor code, tests and documentation; all numbers came from repository scripts and artifacts, and no AI tool supplied metrics, credentials or data. AI use is documented as Kaggle Staff requested.

**Provenance footer:** `FIXTURE_SYNTHETIC` — not field evidence; `PENDING_DATASET` for the six dataset fields, real M3 positives, real M4 TPR/FPR and the real-data rerun.

Primary target: **Premium Feature Award**, because pet owners voluntarily pay RM9 for a useful Care Passport. Secondary target: **Budget Deployment Award**, because hosting + inference is RM0.00 per 1,000 MAU on free static hosting with browser-side inference.
