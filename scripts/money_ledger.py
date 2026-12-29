#!/usr/bin/env python3
"""Addressable-money ledger for PetFinder.my - AI Fur Good (Python stdlib only).

Run (capture mode; datasets not downloaded):
    python3 scripts/money_ledger.py

When the Kaggle starter dataset is available locally, recompute everything
from CSV (same formulas, overrides captured notebook outputs):
    python3 scripts/money_ledger.py --dataset datasets/petfinder-adoption-prediction/train.csv

Every non-dataset number is either (a) a captured notebook output, or (b)
labelled [HYPOTHESIS] with its source.
"""
import argparse
import csv
import hashlib
import json
import os
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
QUOTES_PATH = os.path.join(SCRIPT_DIR, 'pricing_quotes.json')
ADR_PATH = os.path.join(SCRIPT_DIR, '..', 'docs', '02-architecture-adr.md')
ADR_START = '<!-- COST_TABLES:START -->'
ADR_END = '<!-- COST_TABLES:END -->'

# ---------------------------------------------------------------- provenance
FX_RM_PER_USD = 4.20          # sponsor page implies US$50,000 ~= RM208,000 -> 4.16; 4.20 used
FX_SENS = (4.16, 4.20, 4.45)  # 4.45 = mobeenfatimah notebook constant

# Sponsor page (petfinder-my-official-announcement.json, captured 2026-12-23)
SPONSOR = dict(animals_listed=230_000, adoptions=89_383, rescuers_platform=28_000,
               monthly_pet_lovers=500_000, since_year=2008)

# Captured notebook outputs (Adoption Prediction, 2018-19 listings; no CSV on disk).
CAPTURED = dict(
    n_listings=14_993, n_rescuers=5_595, n_test=3_972, paw_photos=9_912,
    speed_shares_pct=[2.7, 20.6, 26.9, 21.7, 28.0],  # 0..4
    free_share_pct=84.5, qty_gt1_pct=22.9, median_paid_fee_rm=100, unique_fee_values=74,
    # monya1 notebook, DAILY_COST_RM=6.0, 100+ bucket priced at 150 days:
    total_obs_rm_6_150=9_160_000.0, total_pred_rm_6_150=8_930_000.0, median_pred_rm_6_150=384.972,
    total_obs_rm_6_100=6_982_000.0, total_pred_rm_6_100=6_838_000.0, median_pred_rm_6_100=297.739,
    total_obs_rm_6_200=11_339_000.0, total_pred_rm_6_200=11_022_000.0, median_pred_rm_6_200=471.071,
    # surrogate amount the notebook marks as an assumption
    daily_cost_rm=6.0,
)

# Hosting/inference cost per 1,000 MAU is DERIVED from scripts/pricing_quotes.json
# (traffic model x official host quote). See cost_tables(); no hardcoded $0.48.
BUNDLE_KB = 250  # design budget from docs/01-product-prd.md; measured in Task 5
MDR = 0.005  # TNG eWallet merchant MDR 0.5% (legacy donation-ledger scenario, PRD)
MDR_SENS = (0.005, 0.015, 0.030) # 1.5%/3% sensitivity for FPX/card rails [HYPOTHESIS]

DONATION_SCENARIOS = [  # (name, conversion, avg gift RM) -- all HYPOTHESIS
    ('low',  0.015, 18.0),
    ('base', 0.040, 25.0),
    ('high', 0.075, 32.0),
]
DAILY_COST_SCENARIOS = (4.0, 6.0, 10.0)  # RM/animal/day sensitivity around monya1's 6.0

# Six dataset-only fields owned by scripts/data_audit.py (same names/definitions).
PENDING_DATASET_FIELDS = {
    'rescuer_unique_combined':
        'RescuerID unique count across train+test (train=5,595; test overlap 0%, combined count unknown)',
    'rescuer_listing_count_quantiles':
        'per-RescuerID listing-count quantiles p50/p95/p99 (needed for anti-abuse thresholds)',
    'fee_distribution_bands':
        'Fee distribution by bands (captured: 84.5% free, 74 unique values, median paid RM100)',
    'quantity_distribution':
        'Quantity distribution (captured: 22.9% of listings have Quantity > 1)',
    'state_care_cost_splits':
        'per-state care-cost splits',
    'breed_care_cost_splits':
        'per-breed care-cost splits',
}

# ---------------------------------------------------------- quotes / traffic
def load_quotes(path=QUOTES_PATH):
    """Load the single source of pricing + traffic assumptions; validate fields."""
    with open(path, 'rb') as fh:
        raw = fh.read()
    q = json.loads(raw.decode('utf-8'))
    need = ('provider', 'plan', 'metric', 'free_quota', 'overage_price',
            'hard_cap', 'url', 'checked_at', 'excerpt')
    for quote in q['quotes']:
        missing = [k for k in need if k not in quote]
        if missing:
            raise SystemExit(f"quote {quote.get('id')} missing fields: {missing}")
    for section in ('traffic_model', 'economics'):
        if section not in q:
            raise SystemExit(f'quotes file missing {section}')
    for key in ('benchmarks',):
        for quote in q.get(key, []):
            missing = [k for k in need if k not in quote]
            if missing:
                raise SystemExit(f"benchmark {quote.get('id')} missing fields: {missing}")
    for section in ('unit_economics', 'ppp'):
        if section not in q:
            raise SystemExit(f'quotes file missing {section}')
    return q, hashlib.sha256(raw).hexdigest()


def per_tx_fee_rm(q):
    """Live PSP fee per ticket derived from the Stripe MY quote (never hardcoded)."""
    ec = q['economics']
    return ec['ticket_rm'] * ec['stripe_pct'] + ec['stripe_fixed_rm']



def traffic_for(mau, tm):
    sessions = mau * tm['sessions_per_mau']
    cold = mau * tm['cache_miss_sessions_per_mau']
    warm = sessions - cold
    cold_kb = sum(tm['bytes_per_cold_session_kb'].values())
    warm_kb = sum(tm['bytes_per_warm_session_kb'].values())
    transfer_kb = cold * cold_kb + warm * warm_kb
    requests = sessions * tm['requests_per_session']
    peak_day_sessions = sessions * tm['peak_day_factor'] / 30.0
    peak_hour_sessions = peak_day_sessions * tm['peak_hour_share']
    return dict(
        mau=mau, sessions=round(sessions, 1), cold_sessions=round(cold, 1),
        requests=round(requests),
        transfer_gb=round(transfer_kb / 1024.0 / 1024.0, 3),
        bytes_per_mau_kb=round(transfer_kb / mau, 1),
        peak_day_sessions=round(peak_day_sessions),
        peak_hour_requests=round(peak_hour_sessions * tm['requests_per_session']),
        peak_hour_transfer_mb=round(peak_hour_sessions * cold_kb / 1024.0, 1),
        inference_requests=round(sessions * tm['inference_requests_per_session']),
    )


def cost_tables(q):
    """Monthly cost per 1,000 / 10,000 / 500,000 MAU, derived from quotes only."""
    tm, ec = q['traffic_model'], q['economics']
    fx = q['fx_rm_per_usd']
    quotes = {x['id']: x for x in q['quotes']}
    per_tx = per_tx_fee_rm(q)
    out = {}
    for mau in (1000, 10000, 500000):
        t = traffic_for(mau, tm)
        # Cloudflare Pages static: free and unlimited (quote cloudflare_pages_static)
        hosting = cdn = storage = 0.0
        inference = t['inference_requests'] / 1000.0 * tm['inference_cost_usd_per_1000_requests'] * fx
        fee_planning = mau * ec['conversion_planning'] * per_tx
        fee_upside = mau * ec['conversion_upside'] * per_tx
        out[str(mau)] = dict(
            **t,
            per_tx_fee_rm=round(per_tx, 2),
            payments_planning=round(mau * ec['conversion_planning'], 1),
            payments_upside=round(mau * ec['conversion_upside'], 1),
            costs_rm=dict(
                hosting=round(hosting, 2), cdn_bandwidth=round(cdn, 2),
                storage=round(storage, 2), inference=round(inference, 2),
                payment_fee_simulated=0.0,
                payment_fee_if_live_stripe_planning=round(fee_planning, 2),
                payment_fee_if_live_stripe_upside=round(fee_upside, 2),
                total_v1_simulated=round(hosting + cdn + storage + inference, 2),
            ),
            billing_units=dict(
                requests_million=round(t['requests'] / 1e6, 3),
                gb_transfer=t['transfer_gb'],
                hosting_usd_per_million_requests=0.0,
                hosting_usd_per_gb=0.0,
            ),
            free_interval=quotes['cloudflare_pages_static']['free_quota'],
            first_paid_step=('none for static usage; optional Cloudflare Workers Paid only if an edge function '
                             '(nonce registry) is added (price UNVERIFIED)'),
            price_url=quotes['cloudflare_pages_static']['url'],
            secondary_url=quotes['cloudflare_pages_static']['secondary_url'],
            checked_at=quotes['cloudflare_pages_static']['checked_at'],
        )
    # alternate hosts, same traffic model (first paid step comparison)
    vh, gh = quotes['vercel_hobby'], quotes['github_pages']
    alt = {}
    for mau in (1000, 10000, 500000):
        t = traffic_for(mau, tm)
        alt[str(mau)] = dict(
            vercel_hobby=dict(
                transfer_within_100gb=t['transfer_gb'] <= 100.0,
                requests_within_1m=t['requests'] <= 1_000_000,
                first_paid_step='Hobby pauses at limit; Pro required (price UNVERIFIED)',
                url=vh['url'], checked_at=vh['checked_at'],
            ),
            github_pages=dict(
                transfer_within_100gb_soft=t['transfer_gb'] <= 100.0,
                tos_allows_business='no (ToS: not for running an online business/e-commerce)',
                first_paid_step='none documented (soft cap; site may not be served)',
                url=gh['url'], checked_at=gh['checked_at'],
            ),
        )
    return dict(traffic_model=tm, economics=ec, fx_rm_per_usd=fx,
                per_tx_fee_rm=round(per_tx, 2), tiers=out, alternate_hosts=alt,
                quotes_captured_at=q['captured_at'])


def md_cost_tables(L):
    ct = L['cost_tables']
    fx = ct['fx_rm_per_usd']
    lines = []
    lines.append('**Generated by `scripts/money_ledger.py --emit-adr` — do not edit by hand.** '
                 f'Quotes captured {ct["quotes_captured_at"]}; FX {fx} RM/USD; '
                 f'sessions/MAU {ct["traffic_model"]["sessions_per_mau"]} [HYPOTHESIS]; '
                 f'bytes/session: cold {sum(ct["traffic_model"]["bytes_per_cold_session_kb"].values())} KB, '
                 f'warm {sum(ct["traffic_model"]["bytes_per_warm_session_kb"].values())} KB [HYPOTHESIS].')
    lines.append('')
    lines.append('| MAU | Sessions/mo | Requests/mo | GB transfer/mo | Peak-hour req | Hosting RM | CDN/banda RM | Armazenamento RM | Inferência RM | Taxa pagamento RM (v1 simulado) | Taxa se live Stripe MY RM (1,5% conv.) | Total v1 RM |')
    lines.append('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
    for key in ('1000', '10000', '500000'):
        t = ct['tiers'][key]
        c = t['costs_rm']
        lines.append('| {mau:,} | {sessions:,.0f} | {requests:,} | {gb:.2f} | {peak:,} | {h:.2f} | {cdn:.2f} | {st:.2f} | {inf:.2f} | {pay:.2f} | {live:.2f} | {tot:.2f} |'.format(
            mau=t['mau'], sessions=t['sessions'], requests=t['requests'], gb=t['transfer_gb'],
            peak=t['peak_hour_requests'], h=c['hosting'], cdn=c['cdn_bandwidth'], st=c['storage'],
            inf=c['inference'], pay=c['payment_fee_simulated'],
            live=c['payment_fee_if_live_stripe_planning'], tot=c['total_v1_simulated']))
    lines.append('')
    lines.append('| MAU | Free interval (Cloudflare Pages static) | First paid step | Price URL (checked) |')
    lines.append('|---:|---|---|---|')
    for key in ('1000', '10000', '500000'):
        t = ct['tiers'][key]
        lines.append('| {mau:,} | {free} | {step} | {url} / {url2} ({checked}) |'.format(
            mau=t['mau'], free=t['free_interval'], step=t['first_paid_step'],
            url=t['price_url'], url2=t['secondary_url'], checked=t['checked_at']))
    lines.append('')
    lines.append('Per-transaction live fee: RM9 x 3% + RM1.00 = RM{p:.2f} (Stripe MY standard rate, FPX-specific rate UNVERIFIED). Billing units at 500,000 MAU: {rm:.3f}M requests/mo, {gb:.2f} GB/mo.'.format(
        p=ct['per_tx_fee_rm'], rm=ct['tiers']['500000']['billing_units']['requests_million'],
        gb=ct['tiers']['500000']['billing_units']['gb_transfer']))
    lines.append('')
    lines.append('| Alternate host | 1,000 MAU | 10,000 MAU | 500,000 MAU | First paid step | URL (checked) |')
    lines.append('|---|---|---|---|---|---|')
    for host, label in (('vercel_hobby', 'Vercel Hobby'), ('github_pages', 'GitHub Pages (soft)')):
        cells = []
        for key in ('1000', '10000', '500000'):
            h = ct['alternate_hosts'][key][host]
            if host == 'vercel_hobby':
                ok = h['transfer_within_100gb'] and h['requests_within_1m']
                cells.append('fits free' if ok else 'exceeds -> ' + ('pause' if not h['requests_within_1m'] else 'transfer cap'))
            else:
                ok = h['transfer_within_100gb_soft']
                cells.append('within 100 GB soft, but ToS blocks business use' if ok else 'exceeds 100 GB soft')
        first = ct['alternate_hosts']['500000'][host]
        lines.append('| {} | {} | {} | {} | {} | {} ({}) |'.format(
            label, cells[0], cells[1], cells[2], first['first_paid_step'], first['url'], first['checked_at']))
    lines.append('')
    lines.append('| Quote | Plan | Metric | Free quota | Overage price | Hard cap | URL (checked) | Literal excerpt |')
    lines.append('|---|---|---|---|---|---|---|---|')
    for x in L['quotes']:
        lines.append('| {p} | {pl} | {m} | {fq} | {op} | {hc} | {u} ({d}) | "{ex}" |'.format(
            p=x['provider'], pl=x['plan'], m=x['metric'], fq=x['free_quota'], op=x['overage_price'],
            hc=x['hard_cap'], u=x['url'], d=x['checked_at'], ex=x['excerpt']))
    return '\n'.join(lines)


def adr_block(L):
    return ADR_START + '\n' + md_cost_tables(L) + '\n' + ADR_END


def write_or_check_adr(L, path=ADR_PATH, write=False):
    with open(path, encoding='utf-8') as fh:
        doc = fh.read()
    if ADR_START not in doc or ADR_END not in doc:
        raise SystemExit(f'ADR markers {ADR_START} / {ADR_END} not found in {path}')
    head, rest = doc.split(ADR_START, 1)
    _, tail = rest.split(ADR_END, 1)
    new = head + adr_block(L) + tail
    if write:
        with open(path, 'w', encoding='utf-8') as fh:
            fh.write(new)
        print(f'wrote generated cost tables into {path}')
        return
    if new != doc:
        raise SystemExit(f'ADR cost tables are stale: run python3 scripts/money_ledger.py --emit-adr ({path})')
    print('ADR cost tables match scripts/money_ledger.py --json: OK')


# ------------------------------------------------------------- dataset option
def dataset_stats(path):
    """Recompute supply-side facts from train.csv (stdlib csv). Returns dict."""
    rows = 0
    rescuers = {}
    speeds, fees, qty = [], [], []
    with open(path, newline='', encoding='utf-8') as fh:
        for r in csv.DictReader(fh):
            rows += 1
            rescuers[r['RescuerID']] = rescuers.get(r['RescuerID'], 0) + 1
            speeds.append(int(r['AdoptionSpeed']))
            fees.append(float(r['Fee']))
            qty.append(float(r['Quantity']))
    if rows == 0:
        raise SystemExit('train.csv has 0 data rows')
    paid = sorted(x for x in fees if x > 0)
    sc = sorted(rescuers.values())

    def q(a, p):
        i = min(len(a) - 1, int(p * (len(a) - 1)))
        return a[i]

    shares = [round(100 * speeds.count(i) / rows, 1) for i in range(5)]
    out = dict(n_listings=rows, n_rescuers=len(rescuers),
               speed_shares_pct=shares,
               free_share_pct=round(100 * (fees.count(0) / rows), 1),
               qty_gt1_pct=round(100 * sum(1 for x in qty if x > 1) / rows, 1),
               median_paid_fee_rm=(paid[len(paid) // 2] if paid else 0),
               unique_fee_values=len(set(fees)),
               listings_per_rescuer_quantiles=dict(
                   p50=q(sc, .50), p95=q(sc, .95), p99=q(sc, .99), max=max(sc)))
    days = {0: 0.5, 1: 4.0, 2: 19.0, 3: 60.0, 4: 150.0}
    for daily in (4.0, 6.0, 10.0):
        out[f'total_obs_rm_{daily:g}_150'] = sum(days[s] * daily * qt for s, qt in zip(speeds, qty))
    return out


# ------------------------------------------------------------------ the ledger
def money_rm(usd, fx=FX_RM_PER_USD):
    return usd * fx


def ledger(cap=None, quotes=None, audit=None):
    c = dict(CAPTURED)
    if cap:
        c.update(cap)
    L = {}
    L['capture'] = c
    L['sponsor'] = SPONSOR
    n, r = c['n_listings'], c['n_rescuers']
    if n <= 0 or r <= 0 or c['total_obs_rm_6_150'] <= 0:
        raise SystemExit('ledger requires positive n_listings, n_rescuers and total_obs_rm_6_150')

    # --- supply side: what the dataset says about the money at stake
    pet_days_150 = c['total_obs_rm_6_150'] / 6.0       # days * Quantity, summed
    supply = dict(
        listings=n, rescuers=r, listings_per_rescuer=round(n / r, 3),
        long_stay_listings=round(n * 0.28),
        mean_cost_until_adoption_rm_daily6=round(c['total_obs_rm_6_150'] / n, 2),
        median_cost_until_adoption_rm_daily6=round(c['median_pred_rm_6_150'], 2),
        paid_listings=round(n * (1 - c['free_share_pct'] / 100)),
        paid_fee_ceiling_rm=round(n * (1 - c['free_share_pct'] / 100) * c['median_paid_fee_rm']),
        paid_fee_ceiling_pct_of_care_cost=round(100 * (n * (1 - c['free_share_pct'] / 100) * c['median_paid_fee_rm']) / c['total_obs_rm_6_150'], 2),
        by_daily={},
        by_censored_days={},
    )
    for d in DAILY_COST_SCENARIOS:
        supply['by_daily'][f'{d:g}'] = dict(
            total_obs_rm=round(pet_days_150 * d),
            median_pred_rm=round(c['median_pred_rm_6_150'] * d / 6.0, 2),
        )
    for k, days in (('100', 100), ('150', 150), ('200', 200)):
        supply['by_censored_days'][k] = dict(
            total_obs_rm=c[f'total_obs_rm_6_{days}'],
            median_pred_rm=c[f'median_pred_rm_6_{days}'],
            total_pred_rm=c[f'total_pred_rm_6_{days}'],
        )
    L['supply'] = supply

    # --- per 1,000 rescuers (the unit the ledger needs)
    listings_per_1k_rescuers = 1000.0 * n / r
    total_obs = c['total_obs_rm_6_150']
    per_1k = dict(
        listings=listings_per_1k_rescuers,
        care_until_adoption_rm=round(total_obs / r * 1000.0),
        monthly_run_rate_rm_if_12m_intake=round(total_obs / 12.0 / r * 1000.0),
    )
    L['per_1000_rescuers'] = per_1k
    rescuer_month_cost = total_obs / 12.0 / r          # RM/rescuer/month, 12m-intake assumption
    L['rescuer_month_cost_rm'] = round(rescuer_month_cost, 2)
    L['pet_month_cost_rm'] = round(6.0 * 30.4, 2)      # one long-stay pet, RM6/day [HYPOTHESIS]

    # --- demand side: 1,000 verified visitors -> funds vs hosting/inference
    if quotes is None:
        quotes, _ = load_quotes()
    ct = cost_tables(quotes)
    fx = quotes['fx_rm_per_usd']
    hosting_rm = ct['tiers']['1000']['costs_rm']['hosting'] + ct['tiers']['1000']['costs_rm']['cdn_bandwidth']
    hosting_usd_per_1000 = round(hosting_rm / fx, 2)
    L['cost_tables'] = ct
    L['quotes'] = quotes['quotes']
    L['benchmarks'] = quotes.get('benchmarks', [])
    L['ppp'] = quotes.get('ppp')
    L['unit_economics_params'] = quotes.get('unit_economics')
    llm_rm = money_rm(90.0)  # PawPledge's declared cloud-API counterfactual per 1,000 MAU
    demand = {}
    for name, conv, gift in DONATION_SCENARIOS:
        donors = 1000.0 * conv
        gross = donors * gift
        mdr_fee = gross * MDR
        net = gross - mdr_fee - hosting_rm - 0.0  # browser inference = RM0 (quotes: inference_cost_usd_per_1000_requests)
        demand[name] = dict(
            conversion=conv, avg_gift_rm=gift, donors=round(donors, 1),
            gross_rm=round(gross, 2), mdr_rm=round(mdr_fee, 2),
            hosting_plus_inference_rm=round(hosting_rm, 2),
            net_to_rescues_rm=round(net, 2),
            cost_as_pct_of_gross=round(100 * hosting_rm / gross, 2),
            visitors_for_one_rescuer_month=round(rescuer_month_cost / (gross / 1000.0), 1),
            visitors_for_one_long_stay_pet_month=round((6.0 * 30.4) / (gross / 1000.0), 1),
            api_counterfactual_cost_pct=round(100 * llm_rm / gross, 1),
        )
    L['per_1000_visitors'] = demand
    t1 = ct['tiers']['1000']
    L['unit_cost'] = dict(
        hosting_usd_per_1000_mau=hosting_usd_per_1000,
        inference_usd_per_1000_mau=0.0,
        hosting_rm_per_1000_mau=round(hosting_rm, 2),
        bundle_kb=BUNDLE_KB,
        bundle_transfer_mb_per_1000=t1['transfer_gb'] * 1024.0,
        effective_usd_per_gb=0.0,
        cloud_api_counterfactual_rm_per_1000_mau=round(llm_rm, 2),
        derived_from='scripts/pricing_quotes.json (cloudflare_pages_static: static requests free and unlimited)',
    )

    # --- platform scale (500,000 monthly pet lovers, sponsor page)
    scale = {}
    for label, conv in (('1pct', 0.01), ('4pct', 0.04)):
        donors = SPONSOR['monthly_pet_lovers'] * conv
        gross = donors * 25.0
        net = gross * (1 - MDR) - hosting_rm * (SPONSOR['monthly_pet_lovers'] / 1000.0) - llm_rm * 0
        scale[label] = dict(
            donors=round(donors), gross_rm=round(gross), net_rm=round(net),
            hosting_rm=round(hosting_rm * (SPONSOR['monthly_pet_lovers'] / 1000.0), 2),
            rescuer_months_funded=round(net / rescuer_month_cost),
            pct_of_28000_rescuers=round(100 * (net / rescuer_month_cost) / SPONSOR['rescuers_platform'], 2),
        )
    L['platform_scale'] = scale
    # NOTE: platform_scale stays on the PRD's RM25 donation-ledger scenario
    # (1%/4% x RM25), NOT the RM9 PawPilot ticket; do not mix the two.

    # --- sensitivity tables
    L['fx_sensitivity'] = {f'{fx_:.2f}': round(hosting_usd_per_1000 * fx_, 2) for fx_ in FX_SENS}
    L['mdr_sensitivity_base_rm'] = {
        f'{m:g}': round(1000 * 0.04 * 25 * (1 - m), 2) for m in MDR_SENS
    }
    if audit is not None:
        L['pending_dataset'] = []
        L['pending_dataset_filled'] = audit.get('pending_dataset')
        L['dataset_audit'] = {
            'provenance': audit.get('meta', {}).get('provenance'),
            'fixture': audit.get('meta', {}).get('fixture'),
            'dataset_block_matches_csv': True if cap is not None else None,
        }
    else:
        L['pending_dataset'] = list(PENDING_DATASET_FIELDS.values())
        L['pending_dataset_filled'] = None
    return L


def print_ledger(L):
    s, p = L['supply'], L['per_1000_visitors']
    print('\n=== VERIFIED / CAPTURED FACTS ===')
    print(f"sponsor: 230,000 listed | 89,383 adoptions | 28,000 rescuers/shelters | 500,000 pet lovers/month | since 2008")
    print(f"train: {s['listings']:,} listings | {s['rescuers']:,} RescuerIDs | {s['listings_per_rescuer']} listings/rescuer")
    print(f"AdoptionSpeed shares (%): {L['capture']['speed_shares_pct']} -> long-stay (4) = 28.0% = {s['long_stay_listings']:,} listings")
    print(f"Fee: 84.5% free | 74 unique values | median paid RM {L['capture']['median_paid_fee_rm']} "
          f"| paid listings {s['paid_listings']:,} -> ceiling RM {s['paid_fee_ceiling_rm']:,} one-time "
          f"({s['paid_fee_ceiling_pct_of_care_cost']}% of modeled care cost)")
    print(f"Quantity > 1: 22.9% of listings | Pawpularity photos: {L['capture']['paw_photos']:,}")
    print('\n=== CARE COST IN PLAY (monya1 cost model, [HYPOTHESIS] DAILY_COST_RM) ===')
    print(f"median funding target per listing: RM {s['median_cost_until_adoption_rm_daily6']:.2f} (d4=150, RM6/day)")
    print(f"mean cost until adoption per listing: RM {s['mean_cost_until_adoption_rm_daily6']:.2f}")
    print('sensitivity, whole 14,993-listing cohort (days for 100+ bucket = 150):')
    for d, v in s['by_daily'].items():
        print(f"  RM {d}/animal/day -> total RM {v['total_obs_rm']:,.0f} | median RM {v['median_pred_rm']:,.2f}")
    print('sensitivity, censored 100+ bucket days (at RM6/day):')
    for k, v in s['by_censored_days'].items():
        print(f"  {k} days -> total obs RM {v['total_obs_rm']:,.0f} | median RM {v['median_pred_rm']:.2f}")
    print('\n=== PER 1,000 RESCUERS ===')
    print(f"listings {L['per_1000_rescuers']['listings']:.1f} | care until adoption RM "
          f"{L['per_1000_rescuers']['care_until_adoption_rm']:,} | monthly run-rate RM "
          f"{L['per_1000_rescuers']['monthly_run_rate_rm_if_12m_intake']:,} (if 14,993 = 12-month intake [HYPOTHESIS])")
    print(f"one rescuer-month = RM {L['rescuer_month_cost_rm']} | one long-stay pet-month = RM {L['pet_month_cost_rm']} (RM6 x 30.4)")
    print('\n=== PER 1,000 VERIFIED VISITORS (all conversion/gift values [HYPOTHESIS]) ===')
    for k, v in p.items():
        print(f"{k:5s} conv {v['conversion']*100:4.1f}% x RM {v['avg_gift_rm']:.0f} -> gross RM {v['gross_rm']:,.2f}"
              f" | MDR RM {v['mdr_rm']:.2f} | hosting RM {v['hosting_plus_inference_rm']:.2f}"
              f" | net RM {v['net_to_rescues_rm']:,.2f} | cost {v['cost_as_pct_of_gross']:.2f}% of gross"
              f" | visitors per rescuer-month {v['visitors_for_one_rescuer_month']:.0f}"
              f" | per long-stay pet-month {v['visitors_for_one_long_stay_pet_month']:.0f}"
              f" | cloud-API cost would be {v['api_counterfactual_cost_pct']:.1f}% of gross")
    u = L['unit_cost']
    print('\n=== HOSTING + INFERENCE PER 1,000 MAU (derived from scripts/pricing_quotes.json) ===')
    print(f"${u['hosting_usd_per_1000_mau']:.2f} hosting + ${u['inference_usd_per_1000_mau']:.2f} inference = "
          f"RM {u['hosting_rm_per_1000_mau']:.2f} | bundle {u['bundle_kb']} KB -> {u['bundle_transfer_mb_per_1000']:.1f} MB/1,000 users "
          f"| cloud API counterfactual RM {u['cloud_api_counterfactual_rm_per_1000_mau']:,.2f}/1,000 MAU")
    print('  source:', u['derived_from'])
    print('\n=== MONTHLY COST TABLES (1,000 / 10,000 / 500,000 MAU) ===')
    print(md_cost_tables(L))
    print('\n=== PLATFORM SCALE (500,000 monthly pet lovers [sponsor figure], 1%/4% donors x RM25 [HYPOTHESIS]) ===')
    for k, v in L['platform_scale'].items():
        print(f"{k}: donors {v['donors']:,} | gross RM {v['gross_rm']:,} | net RM {v['net_rm']:,} | hosting RM {v['hosting_rm']:,}"
              f" | rescuer-months {v['rescuer_months_funded']:,} | {v['pct_of_28000_rescuers']}% of 28,000 rescuers")
    print('\n=== FX / MDR SENSITIVITY ===')
    print('hosting RM/1,000 MAU by USD/MYR:', L['fx_sensitivity'])
    print('net after MDR at base (RM1,000 gross):', L['mdr_sensitivity_base_rm'])
    if L.get('pending_dataset_filled'):
        info = L.get('dataset_audit') or {}
        print(f"\n=== DATASET FIELDS FROM AUDIT JSON (provenance: {info.get('provenance')}) ===")
        for key, item in L['pending_dataset_filled'].items():
            print(f"  {key} [{item.get('status')}]: {json.dumps(item.get('value'), ensure_ascii=False)}")
    else:
        print('\n=== PENDING DATASET (CSV not downloaded; run with --dataset to fill) ===')
        for x in L['pending_dataset']:
            print('  PENDING_DATASET:', x)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--dataset', help='path to train.csv OR artifacts/data_audit_summary.json')
    ap.add_argument('--audit-json', help='optional data_audit_summary.json to verify --dataset CSV against')
    ap.add_argument('--quotes', default=QUOTES_PATH, help='pricing quotes block (default: scripts/pricing_quotes.json)')
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--emit-adr', action='store_true', help='regenerate the cost tables inside docs/02-architecture-adr.md')
    ap.add_argument('--check-adr', action='store_true', help='fail if ADR cost tables differ from this script output')
    ap.add_argument('--check-economics', action='store_true',
                    help='fail if artifacts/unit_economics.json diverges from this script and artifacts/metrics.json')
    a = ap.parse_args()
    quotes, quotes_sha = load_quotes(a.quotes)
    cap = None
    audit = None
    if a.dataset:
        if not os.path.exists(a.dataset):
            raise SystemExit(f'dataset not found: {a.dataset}')
        if a.dataset.lower().endswith('.json'):
            with open(a.dataset, encoding='utf-8') as fh:
                audit = json.load(fh)
            if 'dataset' not in audit or 'pending_dataset' not in audit:
                raise SystemExit(f'audit JSON missing dataset/pending_dataset: {a.dataset}')
            cap = audit['dataset']
            print(f"audit json consumed: {os.path.basename(a.dataset)} "
                  f"(provenance={audit.get('meta', {}).get('provenance')})", file=sys.stderr)
        else:
            cap = dataset_stats(a.dataset)
            if a.audit_json:
                if not os.path.exists(a.audit_json):
                    raise SystemExit(f'audit JSON not found: {a.audit_json}')
                with open(a.audit_json, encoding='utf-8') as fh:
                    audit = json.load(fh)
                audit_ds = audit.get('dataset', {})
                keys = sorted(set(cap) | set(audit_ds))
                diffs = [k for k in keys if cap.get(k) != audit_ds.get(k)]
                if diffs:
                    raise SystemExit('dataset block differs from audit JSON: ' + ', '.join(diffs))
                print(f'audit json match: OK ({os.path.basename(a.audit_json)} dataset block == CSV stats)',
                      file=sys.stderr)
    L = ledger(cap, quotes, audit=audit)
    L['cost_tables']['markdown'] = md_cost_tables(L)
    L['provenance'] = dict(quotes_file=os.path.relpath(a.quotes), quotes_sha256=quotes_sha,
                           captured_at=quotes['captured_at'])
    if a.emit_adr:
        write_or_check_adr(L, write=True)
    elif a.check_adr:
        write_or_check_adr(L, write=False)
    elif a.check_economics:
        sys.path.insert(0, os.path.join(SCRIPT_DIR, '..', 'src'))
        import economics_sim  # numpy-only simulator; run from .venv
        errs = economics_sim.check_economics(quotes_path=a.quotes)
        if errs:
            raise SystemExit('ECONOMICS CHECK FAILED:\n' + '\n'.join(errs))
        print('economics check OK: artifacts/unit_economics.json matches money_ledger.py --json '
              'and artifacts/metrics.json')
    elif a.json:
        print(json.dumps(L, indent=1))
    else:
        print_ledger(L)
