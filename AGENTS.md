# AGENTS.md

## Dev environment tips

- Mapa de pastas: `app/` (ES modules vanilla; `app/core/`, `app/js/views/`, `app/scripts/`, `app/tests/`), `src/` (Python), `scripts/`, `schemas/`, `tests/`, `artifacts/`, `dist/` (gerado, ignorado no git), `docs/`.
- Setup: `python3 -m venv .venv`, `.venv/bin/python -m pip install -r requirements.txt`; ative com `source .venv/bin/activate` antes dos gates Python.
- Requisitos: Node 22 e Chrome/Chromium; `app/tests/browser.test.mjs` exige `CHROME_BIN=<caminho-chrome>`.
- Buildar: `node app/scripts/build.mjs`.
- Servir local: `node app/scripts/serve.mjs` (porta 8080).
- Ler antes de mudar: `app/_headers` (CSP `default-src 'self'`), `app/core/` (contrato/paridade), `schemas/`, `artifacts/metrics.json`, `.gitignore`, `.github/workflows/ci.yml`, `wrangler.toml`.
- Integridade: zero dependências npm, fontes ou hosts externos; tema claro único; todo número/artefato é `FIXTURE_SYNTHETIC` (nada de dataset real ou imagem real no repo).
- Integridade: não rastreie `*.csv`, `*.jpg`, `*.jpeg`, `*.png`, `*.zip`, `*.tar`, `*.gz` ou `*.7z` (exceto os PNGs de `dist/` gerados pelo build) nem blob > 5 MB; `scripts/security_audit.py` varre o histórico do git.
- Nada de URL hardcoded: use `scripts/verify_public.sh <url>` só após deploy.

## Testing instructions

- Os 13 gates estão em `.github/workflows/ci.yml`; o deploy manual com revisão humana está em `.github/workflows/deploy-pages.yml`.
- Suíte completa, na ordem do CI:
  - `node app/scripts/build.mjs`
  - `node --test app/tests/core.test.mjs` → 12 testes
  - `node --test app/tests/headers.test.mjs` → 5 testes
  - `CHROME_BIN=<caminho-chrome> node --test app/tests/browser.test.mjs` → 20 testes
  - `node app/scripts/check_contrast.mjs` → 55/55
  - `python -W error scripts/check_schemas.py` → `schema check OK: 6 schemas, 16 checks`
  - `python -W error scripts/check_audit.py` → `AUDIT GATE OK`
  - `python -W error src/verify_parity.py` → `parity OK` com `max_abs_diff=1.819e-12` e tolerância `<= 0.0001`
  - `python -W error src/economics_sim.py --check-economics` → `economics check OK`
  - `python -W error scripts/money_ledger.py --check-adr` → `ADR cost tables match scripts/money_ledger.py --json: OK`
  - `python -W error -m unittest discover -s tests -v` → 26 testes unittest (25 gates + 1 de `AGENTS.md`)
  - `python -W error scripts/security_audit.py --json-out artifacts/security_audit.json` → `SECURITY HYGIENE OK`
- Filtrar um arquivo/pacote: `node --test app/tests/core.test.mjs`; `python -W error -m unittest discover -s tests -v`; `python -W error -m unittest tests.test_unit_economics -v`.
- Rodar um teste único: `node --test --test-name-pattern="<padrão>" app/tests/<arquivo>.test.mjs`; `python -W error -m unittest tests.<módulo>.<Classe>.<test_metodo> -v` (ex.: `tests.test_model_contract.ModelContractTests.test_python_node_parity`).
- Rodar `node app/scripts/build.mjs` antes de qualquer teste que leia `dist/`; rodar a sequência inteira antes de commit; rodar `scripts/verify_public.sh <url>` só após deploy.
- Suíte verde é condição de commit: todo gate acima precisa sair 0.
- Mudança em `app/core/` exige `python -W error src/verify_parity.py` e `python -W error scripts/check_schemas.py`.
- Mudança em `scripts/` ou `src/` numérica exige `python -W error -m unittest tests.test_delivery_gates.DeliveryGateTests.test_readme_metrics_match_artifacts -v` verde.

## PR instructions

- Use mensagem de commit/PR imperativa em inglês, sem prefixo entre colchetes (ex.: `Fix README deployment status and label hidden file inputs`), como no `git log`.
- Antes do commit, rode a sequência completa de `.github/workflows/ci.yml` com exit 0 e `python -W error scripts/security_audit.py --json-out artifacts/security_audit.json` (histórico + worktree + `dist/` limpos).
- Confirme `git status` sem artefatos gerados rastreados (`dist/`, `artifacts/security_audit.json`, `artifacts/browser_metrics.json`).
- Faça deploy só via `workflow_dispatch` em `.github/workflows/deploy-pages.yml` com aprovação humana; depois rode `scripts/verify_public.sh <url>`.
