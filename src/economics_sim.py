#!/usr/bin/env python3
"""PawPilot + CareDay unit economics and trust/safety simulator (Task 6).

All numeric inputs come from scripts/pricing_quotes.json (via
scripts/money_ledger.py) and artifacts/metrics.json; nothing is hardcoded here
except distribution formulas. Fixture-only/synthetic labels are preserved.

Run:
    .venv/bin/python -W error src/economics_sim.py --seed 42 --out artifacts/unit_economics.json
    .venv/bin/python -W error src/economics_sim.py --check-economics
"""
import argparse
import hashlib
import json
import math
import os
import subprocess
import sys

import numpy as np

SRC_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SRC_DIR)
SCRIPTS_DIR = os.path.join(ROOT, 'scripts')
for p in (SRC_DIR, SCRIPTS_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

import money_ledger as ml  # noqa: E402

PERCENTILES = (10, 50, 90)
Z90 = 1.2815515655446004
DEFAULT_OUT = os.path.join(ROOT, 'artifacts', 'unit_economics.json')
DEFAULT_FIG_DIR = os.path.join(ROOT, 'artifacts', 'figures')
DEFAULT_METRICS = os.path.join(ROOT, 'artifacts', 'metrics.json')


# --------------------------------------------------------------- utilities
def _round(x, nd):
    return round(float(x), nd)


def _dist(arr, unit, typ, formula, fx=None, nd=2):
    p10, p50, p90 = [round(float(v), nd) for v in np.percentile(np.asarray(arr), PERCENTILES)]
    d = dict(p10=p10, p50=p50, p90=p90, unit=unit, type=typ, source_formula=formula)
    if fx:
        d.update(p10_usd=round(p10 / fx, 2), p50_usd=round(p50 / fx, 2),
                 p90_usd=round(p90 / fx, 2))
    return d


def _spearman(x, y):
    """Spearman rank correlation with numpy only (average ranks on ties)."""
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)

    def rank(a):
        order = np.argsort(a, kind='mergesort')
        ranks = np.empty(len(a), dtype=np.float64)
        ranks[order] = np.arange(len(a), dtype=np.float64)
        # average ties
        uniq, inv, counts = np.unique(a, return_inverse=True, return_counts=True)
        if len(uniq) < len(a):
            starts = np.concatenate(([0], np.cumsum(counts)[:-1]))
            means = starts + (counts - 1) / 2.0
            ranks = means[inv]
        return ranks

    rx, ry = rank(x), rank(y)
    if rx.std() == 0 or ry.std() == 0:
        return 0.0
    return float(np.corrcoef(rx, ry)[0, 1])


def sample_piecewise_lognormal(z, spec):
    """Monotone two-sided lognormal through exact P10/P50/P90 anchors."""
    z = np.asarray(z, dtype=np.float64)
    p10, p50, p90 = spec['p10'], spec['p50'], spec['p90']
    s_lo = (math.log(p50) - math.log(p10)) / Z90
    s_hi = (math.log(p90) - math.log(p50)) / Z90
    base = math.log(p50)
    return np.where(z < 0, np.exp(base + z * s_lo), np.exp(base + z * s_hi))


def _close_percentages(lines, total):
    """Round line percentages to 6 dp and force the sum to exactly 100.0."""
    if not total:
        return {k: 0.0 for k in lines}
    pct = {k: round(100.0 * v / total, 6) for k, v in lines.items()}
    residual = round(100.0 - sum(pct.values()), 6)
    if residual:
        biggest = max(pct, key=lambda k: abs(lines[k]))
        pct[biggest] = round(pct[biggest] + residual, 6)
    return pct


def _flow_params(q):
    ec, uc = q['economics'], q['unit_economics']
    return (ec['care_split'], uc['reserve_rate'], uc['review']['minutes_per_flag'],
            uc['review']['hourly_cost_rm'], uc['review']['review_flag_share_of_attacks'],
            uc['shelter_share_of_care_pool'])


# ------------------------------------------------------------- money flow
def money_flow(q, conv, ticket, fpr, match_ratio, sponsor_cap,
               malicious_share, care_day_cost, live=False):
    """Deterministic monthly flow per 1,000 MAU for one scenario."""
    ec, uc = q['economics'], q['unit_economics']
    care_split, reserve_rate, review_min, review_hourly, review_attack_share, shelter_share = _flow_params(q)
    visitors = 1000.0 * uc['verified_visitors_per_mau']

    purchases = visitors * conv
    gross = purchases * ticket
    psp_fee = purchases * (ticket * ec['stripe_pct'] + ec['stripe_fixed_rm']) if live else 0.0
    reserve = gross * reserve_rate
    care_pot_pre = max(gross - psp_fee - reserve, 0.0) * care_split
    legit_days = care_pot_pre / care_day_cost
    attacks = legit_days * malicious_share / (1.0 - malicious_share) if malicious_share < 1 else 0.0
    review_flags = fpr * legit_days + review_attack_share * attacks
    review_cost = review_flags * (review_min / 60.0) * review_hourly
    net_distributable = max(gross - psp_fee - reserve - review_cost, 0.0)
    care_pool = care_split * net_distributable
    platform = (1.0 - care_split) * net_distributable
    shelter = care_pool * shelter_share
    individual_rescuer = care_pool * (1.0 - shelter_share)
    sponsor_match = min(care_pool * match_ratio, sponsor_cap)
    operating_cost = psp_fee + reserve + review_cost  # hosting + inference = 0 (derived)
    lines = {
        'psp_fee_rm': psp_fee,
        'reserve_rm': reserve,
        'review_rm': review_cost,
        'shelter_rm': shelter,
        'individual_rescuer_rm': individual_rescuer,
        'petfinder_rm': platform,
    }
    return {
        'purchases': purchases,
        'gross_rm': gross,
        'psp_fee_rm': psp_fee,
        'reserve_rm': reserve,
        'review_rm': review_cost,
        'review_flags': review_flags,
        'net_distributable_rm': net_distributable,
        'care_pool_rm': care_pool,
        'platform_rm': platform,
        'shelter_rm': shelter,
        'individual_rescuer_rm': individual_rescuer,
        'sponsor_match_rm': sponsor_match,
        'net_delivered_rm': care_pool,
        'net_delivered_incl_sponsor_rm': care_pool + sponsor_match,
        'operating_cost_rm': operating_cost,
        'roi_operational': (care_pool / operating_cost) if operating_cost > 0 else 0.0,
        'care_days_at_6': care_pool / ec['care_day_cost_rm'],
        'care_days_at_daily': care_pool / care_day_cost,
        'legit_checkins': legit_days,
        'lines': lines,
    }


def stress_case(legit, malicious_share, block_rate, fpr, care_day,
                match_ratio, sponsor_cap, review_hourly,
                review_minutes, review_attack_share):
    malicious = legit * malicious_share / (1.0 - malicious_share) if malicious_share < 1 else 0.0
    approved = malicious * (1.0 - block_rate)
    review_attacks = malicious * block_rate * review_attack_share
    legit_flags = fpr * legit
    flags = legit_flags + review_attacks
    review_cost = flags * (review_minutes / 60.0) * review_hourly
    care_day_drained = approved * care_day
    legit_match = min(legit * care_day * match_ratio, sponsor_cap)
    remaining_cap = max(sponsor_cap - legit_match, 0.0)
    match_drained = min(approved * care_day * match_ratio, remaining_cap)
    delayed_legit = legit_flags * care_day
    total = care_day_drained + match_drained + delayed_legit + review_cost
    return {
        'malicious_claims': _round(malicious, 2),
        'approved_attacks': _round(approved, 2),
        'flags_for_review': _round(flags, 2),
        'care_days_drained_rm': _round(care_day_drained, 2),
        'match_drained_rm': _round(match_drained, 2),
        'delayed_legit_rm': _round(delayed_legit, 2),
        'review_hours_rm': _round(review_cost, 2),
        'total_loss_rm': _round(total, 2),
        'sponsor_cap_rm': _round(sponsor_cap, 2),
        'remaining_sponsor_cap_rm': _round(max(remaining_cap - match_drained, 0.0), 2),
        'note': 'delayed_legit_rm is a recoverable release delay, not permanent loss',
    }


# ----------------------------------------------------------- simulation
def run(seed=42, n=10000, quotes_path=ml.QUOTES_PATH, metrics_path=DEFAULT_METRICS):
    q, quotes_sha = ml.load_quotes(quotes_path)
    with open(metrics_path, encoding='utf-8') as fh:
        metrics = json.load(fh)
    ec, uc = q['economics'], q['unit_economics']
    ppp = q['ppp']
    fx = q['fx_rm_per_usd']
    ticket_rm = ec['ticket_rm']
    care_day_cost = ec['care_day_cost_rm']
    care_split, reserve_rate, review_min, review_hourly, review_attack_share, shelter_share = _flow_params(q)
    per_tx = ml.per_tx_fee_rm(q)
    ct = ml.cost_tables(q)
    hosting_inf_1000 = ct['tiers']['1000']['costs_rm']['total_v1_simulated']

    funnel = uc['funnel']
    report = funnel['report_given_upload']
    checkout = funnel['checkout_given_report']
    cap = ec['conversion_cap']
    fpr_lo = uc['review']['fpr_not_allow']['low']
    fpr_hi = uc['review']['fpr_not_allow']['high']
    sponsor = uc['sponsor']
    attacker = uc['attacker']
    rho_ct = uc['correlations']['conversion_ticket_spearman_rho']
    rho_mc = uc['correlations']['match_cap_spearman_rho']
    baseline_mal = uc['baseline_malicious_share']
    visitors = 1000.0 * uc['verified_visitors_per_mau']

    rng = np.random.Generator(np.random.PCG64(seed))
    z = rng.standard_normal((n, 4))
    z_upload = z[:, 0]
    z_ticket = rho_ct * z_upload + math.sqrt(max(0.0, 1.0 - rho_ct ** 2)) * z[:, 1]
    z_match = z[:, 2]
    z_cap = rho_mc * z_match + math.sqrt(max(0.0, 1.0 - rho_mc ** 2)) * z[:, 3]
    z_fpr = rng.standard_normal(n)

    p_upload = sample_piecewise_lognormal(z_upload, funnel['upload_given_visitor'])
    conv = np.minimum(p_upload * report * checkout, cap)
    ticket = sample_piecewise_lognormal(z_ticket, uc['ticket_rm'])
    fpr = rng.uniform(fpr_lo, fpr_hi, n)  # uniform prior; M4 synthetic 0.10 is the upper bound, not a field FPR
    match_ratio = sample_piecewise_lognormal(z_match, sponsor['match_ratio'])
    sponsor_cap = sample_piecewise_lognormal(z_cap, sponsor['cap_rm_per_1000_mau'])

    purchases = visitors * conv
    gross = purchases * ticket
    psp_v1 = np.zeros(n)
    psp_live = purchases * per_tx
    reserve = gross * reserve_rate

    def core(psp_fee, daily_cost=care_day_cost):
        pre = np.maximum(gross - psp_fee - reserve, 0.0) * care_split
        legit = pre / daily_cost
        attacks = legit * baseline_mal / (1.0 - baseline_mal)
        flags = fpr * legit + review_attack_share * attacks
        review = flags * (review_min / 60.0) * review_hourly
        net_dist = np.maximum(gross - psp_fee - reserve - review, 0.0)
        care_pool = care_split * net_dist
        platform = (1.0 - care_split) * net_dist
        sponsor_match = np.minimum(care_pool * match_ratio, sponsor_cap)
        op_cost = psp_fee + reserve + review
        roi = np.divide(care_pool, op_cost, out=np.zeros_like(care_pool), where=op_cost > 0)
        return dict(review=review, net_dist=net_dist, care_pool=care_pool,
                    platform=platform, sponsor_match=sponsor_match,
                    op_cost=op_cost, roi=roi, legit=legit)

    v1 = core(psp_v1)
    live = core(psp_live)
    daily_sens_costs = list(ml.DAILY_COST_SCENARIOS)
    days6 = v1['care_pool'] / care_day_cost
    days4 = v1['care_pool'] / daily_sens_costs[0]
    days10 = v1['care_pool'] / daily_sens_costs[-1]
    review_reserve = reserve + v1['review']

    per_1000 = {
        'gross_rm': _dist(gross, 'RM', 'ASSUMPTION/SIMULATED',
                          'visitors=1,000 x upload x 60% report x 20% checkout x ticket RM9 (PRD funnel; P10/P50/P90 MC)', fx, 2),
        'payment_fees_v1_simulated_rm': _dist(psp_v1, 'RM', 'DERIVED',
                                              'v1 checkout simulated: PSP fee RM0 (ADR-005)', fx, 2),
        'payment_fees_if_live_stripe_rm': _dist(psp_live, 'RM', 'DERIVED',
                                                'purchases x (RM9 x 3% + RM1.00) = purchases x RM1.27 (Stripe MY quote)', fx, 2),
        'hosting_inference_rm': _dist(np.full(n, hosting_inf_1000), 'RM', 'DERIVED',
                                      'Cloudflare Pages static free tier + browser inference USD0/1k req (cost_tables 1,000 MAU)', fx, 2),
        'review_reserve_rm': _dist(review_reserve, 'RM', 'ASSUMPTION/SIMULATED',
                                   'reserve 5% gross + REVIEW flags x 15 min x RM25/h (fpr prior Uniform[0,0.10])', fx, 2),
        'net_delivered_rm': _dist(v1['care_pool'], 'RM', 'DERIVED',
                                  '50% of (gross - PSP fee - 5% reserve - REVIEW hours); payer-only care pool', fx, 2),
        'net_delivered_incl_sponsor_rm': _dist(v1['care_pool'] + v1['sponsor_match'], 'RM', 'DERIVED',
                                               'net_delivered_rm + min(care_pool x match_ratio, sponsor_cap); mock sponsor', fx, 2),
        'sponsor_match_rm': _dist(v1['sponsor_match'], 'RM', 'ASSUMPTION/SIMULATED',
                                  'min(care_pool x match_ratio, sponsor_cap); match/cap correlated rho=+0.6', fx, 2),
        'roi_operational': _dist(v1['roi'], 'ratio', 'DERIVED',
                                 'net_delivered_rm / (PSP fee + reserve + REVIEW hours + hosting 0)', None, 4),
        'care_days_rm6': _dist(days6, 'days', 'DERIVED',
                               'net_delivered_rm / RM6 care day (monya1 DAILY_COST_RM 6.0)', None, 2),
        'care_days_rm4': _dist(days4, 'days', 'DERIVED',
                               'net_delivered_rm / RM4 care day (sensitivity 4/6/10)', None, 2),
        'care_days_rm10': _dist(days10, 'days', 'DERIVED',
                                'net_delivered_rm / RM10 care day (sensitivity 4/6/10)', None, 2),
        'net_delivered_if_live_stripe_rm': _dist(live['care_pool'], 'RM', 'DERIVED',
                                                 'same flows with Stripe MY 3% + RM1.00 live fee (RM1.27/ticket)', fx, 2),
    }

    # realized parameter percentiles (for transparency)
    params_mc = {
        'conversion': _dist(conv, 'ratio', 'ASSUMPTION/SIMULATED',
                            'upload(visitors) x 60% report x 20% checkout, capped 7.5%', None, 4),
        'ticket_rm': _dist(ticket, 'RM', 'ASSUMPTION/SIMULATED',
                           'ticket distribution P10 7 / P50 9 / P90 12; correlated rho=-0.5 with conversion', None, 2),
        'fpr_not_allow': _dist(fpr, 'ratio', 'ASSUMPTION/SIMULATED',
                               'Uniform[0, 0.10]; M4 synthetic FPR 0.10 is upper bound, NOT field FPR', None, 4),
        'malicious_share': baseline_mal,
        'shelter_share_of_care_pool': shelter_share,
    }

    # ---------------------------------------------------------- split
    base_conv = ec['conversion_planning']
    base_ticket = ticket_rm
    base_fpr_mid = 0.5 * (fpr_lo + fpr_hi)  # midpoint of the uncertainty prior, not a field estimate
    base_match = sponsor['match_ratio']['p50']
    base_cap = sponsor['cap_rm_per_1000_mau']['p50']
    base_mal = baseline_mal

    def split_block(live_flag):
        f = money_flow(q, base_conv, base_ticket, base_fpr_mid, base_match, base_cap,
                       base_mal, care_day_cost, live=live_flag)
        # integer-cent closure so the published RM lines sum exactly to gross
        gross_c = int(round(f['gross_rm'] * 100))
        psp_c = int(round(f['lines']['psp_fee_rm'] * 100))
        reserve_c = int(round(f['lines']['reserve_rm'] * 100))
        review_c = int(round(f['lines']['review_rm'] * 100))
        net_c = gross_c - psp_c - reserve_c - review_c
        care_c = int(round(net_c * care_split))
        platform_c = net_c - care_c
        shelter_c = int(round(care_c * shelter_share))
        rescuer_c = care_c - shelter_c
        lines = {
            'psp_fee_rm': psp_c / 100.0,
            'reserve_rm': reserve_c / 100.0,
            'review_rm': review_c / 100.0,
            'shelter_rm': shelter_c / 100.0,
            'individual_rescuer_rm': rescuer_c / 100.0,
            'petfinder_rm': platform_c / 100.0,
        }
        net_r = net_c / 100.0
        pct_gross = _close_percentages(lines, gross_c / 100.0)
        recipients = {'shelter_rm': lines['shelter_rm'],
                      'individual_rescuer_rm': lines['individual_rescuer_rm'],
                      'petfinder_rm': lines['petfinder_rm']}
        pct_net = _close_percentages(recipients, net_r)
        total_check = sum(lines.values())
        return {
            'gross_rm': gross_c / 100.0,
            'psp_fee_rm': lines['psp_fee_rm'],
            'reserve_rm': lines['reserve_rm'],
            'review_rm': lines['review_rm'],
            'care_pool_rm': care_c / 100.0,
            'shelter_rm': lines['shelter_rm'],
            'individual_rescuer_rm': lines['individual_rescuer_rm'],
            'petfinder_rm': lines['petfinder_rm'],
            'net_distributable_rm': net_r,
            'pct_of_gross': pct_gross,
            'pct_of_net_distributable': pct_net,
            'gross_pct_sum': round(sum(pct_gross.values()), 6),
            'recipient_pct_sum': round(sum(pct_net.values()), 6),
            'gross_line_sum_rm': _round(total_check, 6),
            'closes_100pct': abs(total_check - gross_c / 100.0) < 1e-9 and abs(sum(pct_net.values()) - 100.0) < 1e-6,
            'scenario': ('v1_simulated: PSP fee RM0, fpr prior midpoint 0.05, match 0.5, cap RM50, baseline malicious 5%'
                         if not live_flag else
                         'if_live_stripe: Stripe MY 3% + RM1.00 per ticket'),
        }

    split = {'v1_simulated': split_block(False), 'if_live_stripe': split_block(True)}

    # ---------------------------------------------------------- tiers
    tiers = {}
    for key in ('1000', '10000', '500000'):
        t = ct['tiers'][key]
        factor = t['mau'] / 1000.0
        tiers[key] = {
            'mau': t['mau'],
            'sessions': t['sessions'],
            'requests': t['requests'],
            'transfer_gb': t['transfer_gb'],
            'hosting_inference_rm': t['costs_rm']['total_v1_simulated'],
            'gross_rm': _dist(gross * factor, 'RM', 'DERIVED',
                              'per-1,000 MAU distribution x tier/1,000 (linear step)', fx, 2),
            'net_delivered_rm': _dist(v1['care_pool'] * factor, 'RM', 'DERIVED',
                                      'per-1,000 MAU distribution x tier/1,000 (linear step)', fx, 2),
            'care_days_rm6': _dist(days6 * factor, 'days', 'DERIVED',
                                   'net_delivered_rm / RM6 care day, scaled by tier', None, 2),
            'sponsor_match_rm': _dist(v1['sponsor_match'] * factor, 'RM', 'ASSUMPTION/SIMULATED',
                                      'mock sponsor match scaled by tier cap', fx, 2),
            'first_paid_step': t['first_paid_step'],
            'price_url': t['price_url'],
            'checked_at': t['checked_at'],
            'note': ('PetFinder.my real monthly pet-lover base (500,000)' if key == '500000'
                     else 'linear step from the per-1,000 MAU model'),
        }

    # ------------------------------------------- daily cost sensitivity
    spca = uc['spca_anchors_rm']
    daily_sens = {}
    for daily in ml.DAILY_COST_SCENARIOS:
        key = f'{daily:g}'
        days_arr = v1['care_pool'] / daily
        d = _dist(days_arr, 'days', 'DERIVED',
                  f'net_delivered_rm / RM{daily:g} per care day (sensitivity 4/6/10)', None, 2)
        p50_rm = d['p50'] * daily
        daily_sens[key] = {
            'care_day_cost_rm': daily,
            'care_days': d,
            'spca_anchors_at_p50': {
                'care_pool_rm_at_p50': _round(p50_rm, 2),
                'cat_spay_equivalent': _round(p50_rm / spca['cat_spay'], 2),
                'dog_spay_equivalent': _round(p50_rm / spca['dog_spay'], 2),
                'vaccination_equivalent': _round(p50_rm / spca['vaccination'], 2),
                'deworming_equivalent': _round(p50_rm / spca['deworming'], 2),
                'note': spca['note'],
            },
        }

    # ------------------------------------------- variance attribution
    inputs_for_var = {
        'conversion_upload_given_visitor': p_upload,
        'ticket_rm': ticket,
        'fpr_not_allow': fpr,
        'match_ratio': match_ratio,
        'sponsor_cap_rm': sponsor_cap,
    }
    outputs_for_var = {
        'net_delivered_rm': v1['care_pool'],
        'net_delivered_incl_sponsor_rm': v1['care_pool'] + v1['sponsor_match'],
        'gross_rm': gross,
    }
    variance = {'method': 'first-order Spearman rank-correlation contribution (numpy only)',
                'note': 'squared Spearman rho divided by the sum of squared rho; not a Sobol index and not causal'}
    for out_name, arr in outputs_for_var.items():
        rows = []
        for pname, parr in inputs_for_var.items():
            rho = _spearman(parr, arr)
            rows.append({'parameter': pname, 'spearman_rho': round(rho, 4),
                         'rho_squared': round(rho * rho, 4)})
        tot = sum(r['rho_squared'] for r in rows)
        for r in rows:
            r['contribution_pct'] = round(100.0 * r['rho_squared'] / tot, 2) if tot > 0 else 0.0
        rows.sort(key=lambda r: r['contribution_pct'], reverse=True)
        variance[out_name] = {'top3': rows[:3], 'all': rows}
    variance['realized_correlations'] = {
        'conversion_vs_ticket_rho': round(_spearman(conv, ticket), 4),
        'target_conversion_ticket_rho': rho_ct,
        'match_ratio_vs_sponsor_cap_rho': round(_spearman(match_ratio, sponsor_cap), 4),
        'target_match_cap_rho': rho_mc,
    }

    # ------------------------------------------- kill case (PRD §11)
    kill_visitors = funnel['kill_case_verified_visitors']
    kill_min = funnel['kill_case_min_purchases']
    kill_days = funnel['kill_case_days']
    kill_cases = {}
    for purchases in (10, 14, 15):
        conv_k = purchases / float(kill_visitors)
        f = money_flow(q, conv_k, base_ticket, base_fpr_mid, base_match, base_cap,
                       base_mal, care_day_cost, live=False)
        fl = money_flow(q, conv_k, base_ticket, base_fpr_mid, base_match, base_cap,
                        base_mal, care_day_cost, live=True)
        kill_cases[str(purchases)] = {
            'conversion': conv_k,
            'purchases': purchases,
            'gross_rm': _round(f['gross_rm'], 2),
            'net_delivered_rm': _round(f['net_delivered_rm'], 2),
            'care_days_rm6': _round(f['care_days_at_6'], 2),
            'roi_operational': _round(f['roi_operational'], 2),
            'psp_fee_if_live_rm': _round(fl['psp_fee_rm'], 2),
            'net_delivered_if_live_rm': _round(fl['net_delivered_rm'], 2),
            'roi_if_live': _round(fl['roi_operational'], 2),
        }
    kill = {
        'verified_visitors': kill_visitors,
        'days': kill_days,
        'min_purchases_to_avoid_kill': kill_min,
        'prd_rule': 'fewer than 15 paid Care Passports per 1,000 verified visitors in 30 days kills PawPilot',
        'scenarios': kill_cases,
        'economy_survives_below_kill_threshold': all(c['net_delivered_rm'] > 0 and c['roi_operational'] > 1 for c in kill_cases.values()),
        'product_killed_by_prd_at_14_purchases': 14 < kill_min,
        'note': ('unit economics stays cash-positive below the kill threshold (hosting RM0, costs scale with revenue); '
                 'the pre-registered falsification still kills PawPilot and forces the CareDay/PawProof fallback'),
    }

    # ------------------------------------------- stress test
    base_flow = money_flow(q, base_conv, base_ticket, base_fpr_mid, base_match, base_cap,
                           base_mal, care_day_cost, live=False)
    legit_base = base_flow['legit_checkins']  # funded days at planning case, per 1,000 MAU
    fpr_synth = metrics['m4']['synthetic_suite']['fpr_not_ALLOW']      # 0.10 synthetic
    tpr_synth = metrics['m4']['synthetic_suite']['tpr_not_ALLOW']      # 1.0 synthetic
    fpr_target = uc['review']['fpr_target']  # PRD §6 M3 target FPR <= 2% (config)

    levels = {}
    for m in uc['malicious_traffic_levels']:
        before = stress_case(legit_base, m, 0.0, 0.0, care_day_cost, base_match,
                             base_cap, review_hourly, review_min, review_attack_share)
        after_s = stress_case(legit_base, m, tpr_synth, fpr_synth, care_day_cost, base_match,
                              base_cap, review_hourly, review_min, review_attack_share)
        after_t = stress_case(legit_base, m, tpr_synth, fpr_target, care_day_cost, base_match,
                              base_cap, review_hourly, review_min, review_attack_share)
        levels[f'{m:.2f}'] = {
            'malicious_share': m,
            'legit_checkins': _round(legit_base, 2),
            'before_motor_c': before,
            'after_motor_c_synthetic_fpr': after_s,
            'after_motor_c_target_fpr': after_t,
            'loss_blocked_synthetic_rm': _round(before['total_loss_rm'] - after_s['total_loss_rm'], 2),
            'loss_blocked_target_rm': _round(before['total_loss_rm'] - after_t['total_loss_rm'], 2),
        }

    curve = []
    points = int(uc['block_rate_curve_points'])
    curve_mal = max(uc['malicious_traffic_levels'])
    for i in range(points):
        b = round(i / (points - 1), 4)
        s10 = stress_case(legit_base, curve_mal, b, fpr_synth, care_day_cost, base_match,
                          base_cap, review_hourly, review_min, review_attack_share)
        s02 = stress_case(legit_base, curve_mal, b, fpr_target, care_day_cost, base_match,
                          base_cap, review_hourly, review_min, review_attack_share)
        curve.append({'block_rate': b,
                      'fpr_synthetic_0_10': {k: s10[k] for k in
                                             ('care_days_drained_rm', 'match_drained_rm', 'delayed_legit_rm',
                                              'review_hours_rm', 'total_loss_rm', 'approved_attacks', 'flags_for_review')},
                      'fpr_target_0_02': {k: s02[k] for k in
                                          ('care_days_drained_rm', 'match_drained_rm', 'delayed_legit_rm',
                                           'review_hours_rm', 'total_loss_rm', 'approved_attacks', 'flags_for_review')}})

    # M4 arithmetic anchor: 10,000 legit check-ins at synthetic FPR 0.10 -> RM6,000 delayed
    m4_checkins = metrics['m4']['false_positive_cost_illustration']['illustrative_legit_checkins']
    m4_scale = stress_case(float(m4_checkins), curve_mal, tpr_synth, fpr_synth, care_day_cost, base_match,
                           base_cap * (m4_checkins / max(legit_base, 1e-9)), review_hourly, review_min,
                           review_attack_share)
    m4_illustration = {
        'legit_checkins': m4_checkins,
        'fpr_synthetic': fpr_synth,
        'delayed_legit_rm': m4_scale['delayed_legit_rm'],
        'matches_metrics_json_potential_delayed_release_rm':
            abs(m4_scale['delayed_legit_rm'] - metrics['m4']['false_positive_cost_illustration']['potential_delayed_release_rm']) < 0.01,
        'note': 'reproduces M4 illustrative arithmetic (10,000 x 0.10 x RM6 = RM6,000); synthetic only',
    }

    stress = {
        'provenance': 'SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE',
        'warning': 'M4 is synthetic stress-test only; do not quote as field TPR/FPR',
        'scale': 'per 1,000 MAU monthly; legit check-ins fixed at planning care days and malicious traffic is incremental',
        'legit_checkins_per_1000_mau': _round(legit_base, 2),
        'synthetic_point': {'block_rate': tpr_synth, 'fpr': fpr_synth,
                            'total_loss_rm_at_50pct_malicious': levels[f'{curve_mal:.2f}']['after_motor_c_synthetic_fpr']['total_loss_rm'],
                            'warning': 'synthetic M4 point (TPR_not_ALLOW 1.0, FPR 0.10); not field performance'},
        'target_point': {'block_rate': tpr_synth, 'fpr': fpr_target,
                         'total_loss_rm_at_50pct_malicious': levels[f'{curve_mal:.2f}']['after_motor_c_target_fpr']['total_loss_rm'],
                         'warning': 'PRD target FPR <= 2% used as comparison only; not measured on real data'},
        'levels': levels,
        'block_rate_curve': curve,
        'm4_illustration_10000_checkins': m4_illustration,
        'protection_pays_off_at_or_above_malicious_share': next(
            (float(m) for m in sorted(levels) if levels[m]['after_motor_c_synthetic_fpr']['total_loss_rm']
             < levels[m]['before_motor_c']['total_loss_rm']), None),
        'crossover_note': ('per-test: at low malicious share the synthetic-FPR protection costs more in false '
                           'positives/review than the fraud it blocks; see levels and curve'),
    }

    # ------------------------------------------- attacker economics
    cost_id = attacker['cost_per_fake_identity_rm']
    attacker_rows = []
    for match_ratio_ in attacker['match_ratios_for_table']:
        mult = 1.0 + match_ratio_
        gross_payoff = care_day_cost * mult
        break_even = max(0.0, 1.0 - cost_id / gross_payoff) if gross_payoff > 0 else 1.0
        for block_rate_ in (0.0, 0.25, 0.5, 0.75, break_even, 1.0):
            payoff = gross_payoff * (1.0 - block_rate_)
            attacker_rows.append({
                'match_ratio': match_ratio_,
                'match_multiplier': mult,
                'block_rate': round(block_rate_, 4),
                'expected_payoff_rm': round(payoff, 2),
                'attacker_cost_rm': round(cost_id, 2),
                'attacker_profit_rm': round(payoff - cost_id, 2),
                'profitable': bool(payoff > cost_id),
            })
    attacker_econ = {
        'formula': 'expected_payoff = RM6 care day x (1 + match_ratio) x approval_rate; profit = payoff - cost_per_fake_identity',
        'cost_per_fake_identity_rm': cost_id,
        'cost_sensitivity_rm': attacker['cost_sensitivity_rm'],
        'claims_per_identity': attacker['claims_per_identity'],
        'break_even_block_rate': {
            f'match_{mr:g}': round(max(0.0, 1.0 - cost_id / (care_day_cost * (1.0 + mr))), 4)
            for mr in attacker['match_ratios_for_table']
        },
        'sensitivity_break_even_block_rate': {
            f'cost_{c:g}': {f'match_{mr:g}': round(max(0.0, 1.0 - c / (care_day_cost * (1.0 + mr))), 4)
                            for mr in attacker['match_ratios_for_table']}
            for c in attacker['cost_sensitivity_rm']
        },
        'rows': attacker_rows,
        'note': ('attacker must be blocked above the break-even rate for the attack to be unprofitable; '
                 'without protection a fake identity nets RM4-RM10 per claim at RM6/day and match 0.5-1.0'),
    }

    # ------------------------------------------- benchmarks with PPP
    ppp_factor = ppp['lcu_per_intl_usd']
    benchmarks_out = []
    usd_maps = {
        'mr_benchmarks_2025_website': {
            'desktop_avg_gift_usd': 145.0, 'mobile_avg_gift_usd': 76.0,
        },
        'mr_2025_conversion_summary': {
            'one_time_gift_usd': 126.0, 'monthly_gift_usd': 24.0,
            'animal_welfare_one_time_gift_usd': 61.0, 'animal_welfare_monthly_gift_usd': 18.0,
        },
    }
    discarded_maps = {
        'mr_benchmarks_2025_website': 'US nonprofit website/donation-page traffic; not a PWA signup-to-paid conversion',
        'mr_2025_conversion_summary': '11% desktop / 8% mobile donation-page CVR is warm nonprofit traffic, not a PWA visitor; discarded as direct conversion benchmark',
        'spca_selangor_spay_neuter': 'procedure prices already in MYR; no PPP conversion needed; used as care-day anchors',
        'fpx_card_gateway_comparison': 'fees are percentages/RM fixed; no PPP conversion; secondary source, headline Stripe MY quote kept',
        'toyyibpay_duitnow_qr': 'DuitNow QR fee is local MYR; no PPP conversion; low-end rail sensitivity only',
        'worldbank_ppp_my_2025': 'PPP factor itself; no conversion',
    }
    used_maps = {
        'mr_benchmarks_2025_website': 'upper-bound sanity check on mobile share and average gift (PPP-adjusted)',
        'mr_2025_conversion_summary': 'gift ceiling sanity check only; conversion discarded for PWA traffic',
        'spca_selangor_spay_neuter': 'care-day anchor equivalence (cat spay = 20 days, dog = 30 days, vaccine = 8.33, deworming = 0.83 at RM6/day)',
        'fpx_card_gateway_comparison': 'range sanity check for live PSP fee; Stripe MY 3% + RM1.00 used in model',
        'toyyibpay_duitnow_qr': 'local rail low-end fee sensitivity (1% or RM1)',
        'worldbank_ppp_my_2025': 'PPP factor for all USD gift benchmarks',
    }
    for b in q.get('benchmarks', []):
        entry = {
            'id': b['id'], 'provider': b['provider'], 'url': b['url'],
            'checked_at': b['checked_at'], 'excerpt': b['excerpt'],
            'classification': 'SOURCED',
            'ppp_factor_lcu_per_intl_usd': ppp_factor,
            'ppp_year': ppp['year'],
            'market_fx_rm_per_usd': fx,
            'used_for': used_maps.get(b['id'], ''),
            'discarded_for': discarded_maps.get(b['id'], ''),
        }
        if b['id'] in usd_maps:
            adj = {}
            for k, v in usd_maps[b['id']].items():
                adj[k] = {
                    'usd': v,
                    'ppp_adjusted_rm': round(v * ppp_factor, 2),
                    'market_fx_rm': round(v * fx, 2),
                    'ppp_over_market_ratio': round(ppp_factor / fx, 4),
                }
            entry['ppp_adjusted_values'] = adj
        benchmarks_out.append(entry)

    # ------------------------------------------- source bindings
    art = metrics['artifacts']
    m1_sha = art['m1']['sha256']
    bundle = art['m1']['compressed_bytes'] + art['m3']['compressed_bytes']
    pending = list(ml.PENDING_DATASET_FIELDS.values())
    pending_keys = list(ml.PENDING_DATASET_FIELDS.keys())

    source_bindings = {
        'provenance': metrics.get('provenance'),
        'quotes_sha256': quotes_sha,
        'model_sha256': m1_sha,
        'm1_compressed_bytes': art['m1']['compressed_bytes'],
        'm3_compressed_bytes': art['m3']['compressed_bytes'],
        'bundle_gzip9_bytes': bundle,
        'm3_status': metrics['m3']['status'],
        'm3_n_pos': metrics['m3']['n_pos'],
        'm3_n_neg': metrics['m3']['n_neg'],
        'm4_provenance': metrics['m4']['provenance'],
        'm4_synthetic_suite': {
            'n_attacks': metrics['m4']['synthetic_suite']['n_attacks'],
            'n_legit': metrics['m4']['synthetic_suite']['n_legit'],
            'tpr_not_ALLOW': metrics['m4']['synthetic_suite']['tpr_not_ALLOW'],
            'fpr_not_ALLOW': metrics['m4']['synthetic_suite']['fpr_not_ALLOW'],
            'recall_at_fpr_1pct_risk_score': metrics['m4']['synthetic_suite']['recall_at_fpr_1pct_risk_score'],
        },
        'm4_false_positive_cost_illustration': {
            'care_day_rm': metrics['m4']['false_positive_cost_illustration']['care_day_rm'],
            'illustrative_legit_checkins': metrics['m4']['false_positive_cost_illustration']['illustrative_legit_checkins'],
            'rule_fpr_on_synthetic_legit': metrics['m4']['false_positive_cost_illustration']['rule_fpr_on_synthetic_legit'],
            'potential_delayed_release_rm': metrics['m4']['false_positive_cost_illustration']['potential_delayed_release_rm'],
        },
        'ledger_bindings': {
            'fx_rm_per_usd': fx,
            'fx_sens': list(ml.FX_SENS),
            'ticket_rm': ticket_rm,
            'care_split': care_split,
            'care_day_cost_rm': care_day_cost,
            'reserve_rate': reserve_rate,
            'stripe_pct': ec['stripe_pct'],
            'stripe_fixed_rm': ec['stripe_fixed_rm'],
            'per_tx_fee_if_live_rm': round(per_tx, 2),
            'conversion_planning': ec['conversion_planning'],
            'conversion_upside': ec['conversion_upside'],
            'conversion_cap': cap,
            'hosting_inference_rm_1000': hosting_inf_1000,
            'hosting_inference_rm_10000': ct['tiers']['10000']['costs_rm']['total_v1_simulated'],
            'hosting_inference_rm_500000': ct['tiers']['500000']['costs_rm']['total_v1_simulated'],
            'first_paid_step_1000': ct['tiers']['1000']['first_paid_step'],
            'price_url_1000': ct['tiers']['1000']['price_url'],
            'checked_at_1000': ct['tiers']['1000']['checked_at'],
        },
        'ppp_lcu_per_intl_usd': ppp_factor,
        'ppp_year': ppp['year'],
    }

    prov = metrics.get('provenance', 'FIXTURE_SYNTHETIC')
    if prov == 'FIXTURE_SYNTHETIC':
        synthetic_notice = (
            'All model metrics come from the FIXTURE_SYNTHETIC run; M3 is '
            'INSUFFICIENT_POSITIVES_FIXTURE_DESCRIPTIVE_ONLY (n_pos=5) and M4 is '
            'SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE. No number here is a field TPR/FPR or real-market forecast.'
        )
        limitations = [
            'FIXTURE_SYNTHETIC training/eval metrics; M3 has n_pos=5; M4 is synthetic stress-test only',
            'M1 gate failed in fixture -> paid report fallback to photo/card + checklist; cost is an estimate with band',
            'no real fraud/payment data; no field TPR/FPR; attacker cost, review hourly cost and sponsor parameters are editable assumptions',
            'hosting/inference RM0 on Cloudflare Pages free static tier; first paid step (Workers Paid) price UNVERIFIED',
            'FPX-specific Stripe rate UNVERIFIED; live checkout not enabled in v1',
            'no tax receipts/LHDN status; clinic-direct settlement is simulated in v1',
        ]
    else:
        synthetic_notice = (
            f'Model metrics come from the {prov} mounted starter-dataset run (see artifacts/metrics.json); '
            f"M3 status is {metrics.get('m3', {}).get('status')} (n_pos={metrics.get('m3', {}).get('n_pos')}) "
            'and M4 is SYNTHETIC_STRESS_TEST_NOT_FIELD_PERFORMANCE. No number here is a field TPR/FPR or real-market forecast.'
        )
        limitations = [
            f'{prov} starter-dataset training/eval metrics; M3 status and n_pos copied from metrics.json; M4 is synthetic stress-test only',
            'M1 gate outcome is reported honestly in metrics.json; if failed, paid report falls back to photo/card + checklist and cost stays an estimate with band',
            'no real fraud/payment data; no field TPR/FPR; attacker cost, review hourly cost and sponsor parameters are editable assumptions',
            'hosting/inference RM0 on Cloudflare Pages free static tier; first paid step (Workers Paid) price UNVERIFIED',
            'FPX-specific Stripe rate UNVERIFIED; live checkout not enabled in v1',
            'no tax receipts/LHDN status; clinic-direct settlement is simulated in v1',
        ]

    doc = {
        'schema_version': '1.0.0',
        'provenance': prov,
        'synthetic_notice': synthetic_notice,
        'inputs': {
            'currency': {
                'fx_rm_per_usd': fx,
                'fx_sens': list(ml.FX_SENS),
                'ppp_lcu_per_intl_usd': ppp_factor,
                'ppp_year': ppp['year'],
                'ppp_url': ppp['url'],
                'ppp_note': ppp['note'],
            },
            'ticket_rm': ticket_rm,
            'care_split': care_split,
            'care_day_cost_rm': care_day_cost,
            'care_daily_sens_rm': list(ml.DAILY_COST_SCENARIOS),
            'reserve_rate': reserve_rate,
            'conversion_planning': ec['conversion_planning'],
            'conversion_upside': ec['conversion_upside'],
            'conversion_cap': cap,
            'funnel': funnel,
            'verified_visitors_per_mau': uc['verified_visitors_per_mau'],
            'review': uc['review'],
            'sponsor': sponsor,
            'attacker': attacker,
            'correlations': uc['correlations'],
            'malicious_traffic_levels': uc['malicious_traffic_levels'],
            'baseline_malicious_share': baseline_mal,
            'shelter_share_of_care_pool': shelter_share,
            'shelter_share_source': uc['shelter_share_source'],
            'spca_anchors_rm': uc['spca_anchors_rm'],
            'mc': {'n': n, 'seed': seed, 'rng': 'numpy.random.Generator(numpy.random.PCG64(seed))'},
            'stripe_live': {
                'pct': ec['stripe_pct'], 'fixed_rm': ec['stripe_fixed_rm'],
                'per_tx_fee_rm': round(per_tx, 2),
                'fpx_rate_status': 'UNVERIFIED (headline Stripe MY 3% + MYR 1.00 used conservatively)',
                'v1_simulated_psp_fee_rm': 0.0,
            },
            'params_mc': params_mc,
        },
        'per_1000_mau': per_1000,
        'split_gross': split,
        'tiers': tiers,
        'daily_cost_sensitivity': daily_sens,
        'variance_attribution': variance,
        'kill_case': kill,
        'stress_test': stress,
        'attacker_economics': attacker_econ,
        'benchmarks': benchmarks_out,
        'source_bindings': source_bindings,
        'pending_dataset': pending,
        'pending_dataset_keys': pending_keys,
        'figures': [
            'artifacts/figures/econ_sensitivity_tornado.png',
            'artifacts/figures/econ_monte_carlo.png',
            'artifacts/figures/econ_money_split.png',
            'artifacts/figures/econ_stress_antibot.png',
        ],
        'commands': [
            '.venv/bin/python -W error src/economics_sim.py --seed 42 --out artifacts/unit_economics.json',
            '.venv/bin/python -W error src/economics_sim.py --check-economics',
            '.venv/bin/python scripts/money_ledger.py --check-adr',
            '.venv/bin/python scripts/check_schemas.py',
            '.venv/bin/python -W error -m unittest discover -s tests -v',
        ],
        'limitations': limitations,
    }
    extras = {
        'q': q, 'metrics': metrics, 'arrays': {
            'gross_rm': gross, 'net_delivered_rm': v1['care_pool'],
            'net_delivered_incl_sponsor_rm': v1['care_pool'] + v1['sponsor_match'],
            'care_days_rm6': days6, 'sponsor_match_rm': v1['sponsor_match'],
            'conv': conv, 'ticket': ticket, 'fpr': fpr,
            'match_ratio': match_ratio, 'sponsor_cap': sponsor_cap,
            'p_upload': p_upload,
        },
        'base': {
            'conv': base_conv, 'ticket': base_ticket, 'fpr': base_fpr_mid,
            'match': base_match, 'cap': base_cap, 'mal': base_mal,
            'care_day': care_day_cost,
            'legit_base': legit_base,
        },
    }
    return doc, extras


# --------------------------------------------------------------- figures
def _figure_style(ax):
    ax.spines['top'].set_visible(False)
    ax.spines['right'].set_visible(False)
    ax.spines['left'].set_color('#999999')
    ax.spines['bottom'].set_color('#999999')
    ax.grid(axis='y', color='#e6e6e6', linewidth=0.7)
    ax.set_axisbelow(True)


def make_figures(doc, extras, fig_dir=DEFAULT_FIG_DIR):
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt

    os.makedirs(fig_dir, exist_ok=True)
    q = extras['q']
    ec, uc = q['economics'], q['unit_economics']
    base = extras['base']
    fx = q['fx_rm_per_usd']
    watermark = 'FIXTURE_SYNTHETIC'

    def finish(fig, name, tight=True):
        fig.text(0.995, 0.005, watermark, ha='right', va='bottom', fontsize=7, color='#b0b0b0')
        if tight:
            fig.tight_layout()
        path = os.path.join(fig_dir, name)
        fig.savefig(path, dpi=150)
        plt.close(fig)
        return os.path.relpath(path, ROOT)

    paths = []

    def flow_net(**over):
        p = dict(conv=base['conv'], ticket=base['ticket'], fpr=base['fpr'],
                 match=base['match'], cap=base['cap'], mal=base['mal'])
        p.update(over)
        f = money_flow(q, p['conv'], p['ticket'], p['fpr'], p['match'], p['cap'],
                       p['mal'], base['care_day'], live=False)
        return f['net_delivered_rm'], f['net_delivered_incl_sponsor_rm']

    # 1) tornado of one-at-a-time sensitivity around the P50 base
    upload_spec = uc['funnel']['upload_given_visitor']
    report, checkout = uc['funnel']['report_given_upload'], uc['funnel']['checkout_given_report']
    cap = ec['conversion_cap']
    p10_up = min(upload_spec['p10'] * report * checkout, cap)
    p90_up = min(upload_spec['p90'] * report * checkout, cap)
    base_net, base_net_s = flow_net()
    onion = [
        ('upload→checkout\n(p10→p90)', p10_up, p90_up, 'conv'),
        ('ticket RM\n(7→12)', uc['ticket_rm']['p10'], uc['ticket_rm']['p90'], 'ticket'),
        ('FPR prior\n(0→0.10)', uc['review']['fpr_not_allow']['low'], uc['review']['fpr_not_allow']['high'], 'fpr'),
        ('malicious share\n(0→50%)', 0.0, 0.5, 'mal'),
    ]
    sponsor_oats = [
        ('match ratio\n(0.25→1.0)', uc['sponsor']['match_ratio']['p10'], uc['sponsor']['match_ratio']['p90'], 'match'),
        ('sponsor cap RM\n(25→100)', uc['sponsor']['cap_rm_per_1000_mau']['p10'], uc['sponsor']['cap_rm_per_1000_mau']['p90'], 'cap'),
    ]

    fig, axes = plt.subplots(1, 2, figsize=(9.6, 3.8), sharey=False)
    for ax, items, use_sponsor, title in (
        (axes[0], onion, False, 'Payer-funded net delivered'),
        (axes[1], onion + sponsor_oats, True, 'Net delivered incl. mock sponsor'),
    ):
        labels, lows, highs = [], [], []
        for label, lo, hi, key in items:
            if key == 'conv':
                lo_v = flow_net(conv=lo)[1 if use_sponsor else 0]
                hi_v = flow_net(conv=hi)[1 if use_sponsor else 0]
            else:
                kw = {key: lo}
                lo_v = flow_net(**kw)[1 if use_sponsor else 0]
                kw = {key: hi}
                hi_v = flow_net(**kw)[1 if use_sponsor else 0]
            labels.append(label)
            lows.append(lo_v - (base_net_s if use_sponsor else base_net))
            highs.append(hi_v - (base_net_s if use_sponsor else base_net))
        y = np.arange(len(labels))
        ax.barh(y, lows, color='#a8dadc', edgecolor='none', label='P10')
        ax.barh(y, highs, color='#1d3557', edgecolor='none', label='P90')
        ax.axvline(0, color='#333333', lw=0.8)
        ax.set_yticks(y)
        ax.set_yticklabels(labels, fontsize=7)
        ax.set_title(title, fontsize=9)
        ax.set_xlabel('Δ net delivered RM / 1,000 MAU vs P50 base', fontsize=8)
        ax.tick_params(labelsize=7)
        _figure_style(ax)
    axes[0].legend(frameon=False, fontsize=7, loc='lower right')
    paths.append(finish(fig, 'econ_sensitivity_tornado.png'))

    # 2) Monte Carlo distribution
    arr = extras['arrays']
    fig, axes = plt.subplots(1, 2, figsize=(9.4, 3.5))
    for ax, vals, title, xlabel, unit in (
        (axes[0], arr['net_delivered_rm'], 'Net delivered (payer care pool)', 'RM / 1,000 MAU / month', 'RM'),
        (axes[1], arr['care_days_rm6'], 'Care days funded at RM6/day', 'care days / 1,000 MAU / month', 'days'),
    ):
        ax.hist(vals, bins=40, color='#457b9d', edgecolor='white', linewidth=0.4, alpha=0.9)
        for pct, color, ls in ((10, '#e76f51', '--'), (50, '#1b4332', '-'), (90, '#e9c46a', '--')):
            x = np.percentile(vals, pct)
            ax.axvline(x, color=color, ls=ls, lw=1.4)
            ax.text(x, ax.get_ylim()[1] * 0.95, f' P{pct}\n {x:.1f}', fontsize=6.5,
                    color=color, ha='left', va='top')
        ax.set_title(title, fontsize=9)
        ax.set_xlabel(xlabel, fontsize=8)
        ax.set_ylabel('MC draws (n=10,000)', fontsize=8)
        ax.tick_params(labelsize=7)
        _figure_style(ax)
    paths.append(finish(fig, 'econ_monte_carlo.png'))

    # 3) split of gross money (100% stacked) for v1 simulated and if live
    fig, ax = plt.subplots(figsize=(9.4, 3.4))
    scen = [('v1_simulated', 'v1 simulated\n(PSP RM0)'), ('if_live_stripe', 'if live Stripe MY\n(3% + RM1.00/ticket)')]
    keys = ['psp_fee_rm', 'reserve_rm', 'review_rm', 'shelter_rm',
            'individual_rescuer_rm', 'petfinder_rm']
    labels = ['PSP fee', 'Reserve 5%', 'REVIEW labour', 'Shelter', 'Individual rescuer', 'PetFinder.my']
    colors = ['#8d99ae', '#b56576', '#e07a5f', '#2a9d8f', '#457b9d', '#1d3557']
    left = np.zeros(len(scen))
    for k, lab, col in zip(keys, labels, colors):
        vals = np.array([doc['split_gross'][s][k] for s, _ in scen])
        widths = np.array([100.0 * doc['split_gross'][s]['pct_of_gross'][k] for s, _ in scen])
        ax.barh(range(len(scen)), widths, left=left, color=col, label=lab, edgecolor='white', height=0.55)
        for i, (w, v) in enumerate(zip(widths, vals)):
            if w >= 4.0:
                ax.text(left[i] + w / 2.0, i, f'{w:.1f}%\nRM{v:.2f}', ha='center', va='center',
                        fontsize=6.5, color='white')
        left += widths
    ax.set_yticks(range(len(scen)))
    ax.set_yticklabels([s[1] for s in scen], fontsize=8)
    ax.set_xlim(0, 100)
    ax.set_xlabel('% of gross RM135 at planning case (1.5% conversion, 1,000 MAU)', fontsize=8)
    ax.set_title('Gross split closes 100%: shelter + individual rescuer + PetFinder.my = 100% of net distributable', fontsize=9)
    ax.legend(ncol=3, frameon=False, fontsize=6.5, loc='upper center', bbox_to_anchor=(0.5, -0.25))
    ax.tick_params(labelsize=7)
    _figure_style(ax)
    fig.subplots_adjust(left=0.19, right=0.98, top=0.86, bottom=0.30)
    paths.append(finish(fig, 'econ_money_split.png', tight=False))

    # 4) stress test: loss vs block rate + before/after levels
    fig, axes = plt.subplots(1, 2, figsize=(9.8, 3.8))
    ax = axes[0]
    curve = doc['stress_test']['block_rate_curve']
    xs = [c['block_rate'] * 100 for c in curve]
    comps = [('care_days_drained_rm', 'care-day fraud drained', '#1d3557'),
             ('match_drained_rm', 'sponsor match drained', '#457b9d'),
             ('delayed_legit_rm', 'legit release delayed (FP)', '#e9c46a'),
             ('review_hours_rm', 'REVIEW labour hours', '#e76f51')]
    bottom = np.zeros(len(curve))
    for key, lab, col in comps:
        vals = np.array([c['fpr_synthetic_0_10'][key] for c in curve])
        ax.fill_between(xs, bottom, bottom + vals, color=col, label=lab, alpha=0.9)
        bottom += vals
    ax.plot(xs, bottom, color='#111111', lw=1.2)
    ax.plot(xs, [c['fpr_target_0_02']['total_loss_rm'] for c in curve], color='#2a9d8f',
            ls='--', lw=1.3, label='total, FPR 0.02 (PRD target)')
    sp = doc['stress_test']['synthetic_point']
    ax.scatter([sp['block_rate'] * 100], [sp['total_loss_rm_at_50pct_malicious']], color='#d62828',
               zorder=5, s=30)
    ax.annotate('M4 synthetic point\n(TPR 1.0 / FPR 0.10; not field)', xy=(100, sp['total_loss_rm_at_50pct_malicious']),
                xytext=(45, sp['total_loss_rm_at_50pct_malicious'] + 8), fontsize=6.5,
                arrowprops=dict(arrowstyle='->', lw=0.7, color='#555555'))
    ax.set_title('Loss curve vs block rate (50% malicious traffic)', fontsize=9)
    ax.set_xlabel('attack block rate (%)', fontsize=8)
    ax.set_ylabel('loss RM / 1,000 MAU / month', fontsize=8)
    ax.legend(frameon=False, fontsize=6, loc='upper right')
    ax.tick_params(labelsize=7)
    _figure_style(ax)

    ax = axes[1]
    lv = doc['stress_test']['levels']
    shares = list(lv.keys())
    before = [lv[s]['before_motor_c']['total_loss_rm'] for s in shares]
    after = [lv[s]['after_motor_c_synthetic_fpr']['total_loss_rm'] for s in shares]
    x = np.arange(len(shares))
    w = 0.36
    ax.bar(x - w / 2, before, width=w, color='#adb5bd', label='before Motor C')
    ax.bar(x + w / 2, after, width=w, color='#1d3557', label='after Motor C (synthetic FPR 0.10)')
    ax.set_xticks(x)
    ax.set_xticklabels([f'{100 * float(s):.0f}%' for s in shares], fontsize=7)
    ax.set_xlabel('malicious share of check-in traffic', fontsize=8)
    ax.set_ylabel('total loss RM / 1,000 MAU / month', fontsize=8)
    ax.set_title('Before vs after protection (decomposed in JSON)', fontsize=9)
    ax.legend(frameon=False, fontsize=6.5)
    ax.tick_params(labelsize=7)
    _figure_style(ax)
    paths.append(finish(fig, 'econ_stress_antibot.png'))
    return paths


# --------------------------------------------------------------- checks
def _sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def _gzip9_bytes(path):
    """Same measurement as src/export_model.py (`gzip -9 -c` bytes)."""
    proc = subprocess.run(['gzip', '-9', '-c', path], capture_output=True, check=True)
    return len(proc.stdout)


def check_economics(out_path=DEFAULT_OUT, metrics_path=DEFAULT_METRICS, quotes_path=ml.QUOTES_PATH):
    errors = []
    if not os.path.exists(out_path):
        return [f'missing artifact: {out_path}']
    with open(out_path, encoding='utf-8') as fh:
        doc = json.load(fh)
    q, quotes_sha = ml.load_quotes(quotes_path)
    with open(metrics_path, encoding='utf-8') as fh:
        metrics = json.load(fh)
    L = ml.ledger(quotes=q)
    ct = L['cost_tables']
    ec, uc = q['economics'], q['unit_economics']
    sb = doc.get('source_bindings', {})

    def eq(label, got, want):
        if got != want:
            errors.append(f'{label}: artifact={got!r} != source={want!r}')

    eq('quotes_sha256', sb.get('quotes_sha256'), quotes_sha)
    eq('model_sha256', sb.get('model_sha256'), metrics['artifacts']['m1']['sha256'])
    eq('m1_compressed_bytes', sb.get('m1_compressed_bytes'), metrics['artifacts']['m1']['compressed_bytes'])
    eq('m3_compressed_bytes', sb.get('m3_compressed_bytes'), metrics['artifacts']['m3']['compressed_bytes'])
    eq('bundle_gzip9_bytes', sb.get('bundle_gzip9_bytes'),
       metrics['artifacts']['m1']['compressed_bytes'] + metrics['artifacts']['m3']['compressed_bytes'])
    eq('m3_status', sb.get('m3_status'), metrics['m3']['status'])
    eq('m3_n_pos', sb.get('m3_n_pos'), metrics['m3']['n_pos'])
    eq('m4_provenance', sb.get('m4_provenance'), metrics['m4']['provenance'])
    for k in ('tpr_not_ALLOW', 'fpr_not_ALLOW', 'n_attacks', 'n_legit', 'recall_at_fpr_1pct_risk_score'):
        eq(f'm4.synthetic_suite.{k}', sb.get('m4_synthetic_suite', {}).get(k),
           metrics['m4']['synthetic_suite'][k])
    for k in ('care_day_rm', 'illustrative_legit_checkins', 'rule_fpr_on_synthetic_legit',
              'potential_delayed_release_rm'):
        eq(f'm4.false_positive_cost_illustration.{k}',
           sb.get('m4_false_positive_cost_illustration', {}).get(k),
           metrics['m4']['false_positive_cost_illustration'][k])

    lb = sb.get('ledger_bindings', {})
    want_lb = {
        'fx_rm_per_usd': q['fx_rm_per_usd'],
        'fx_sens': list(ml.FX_SENS),
        'ticket_rm': ec['ticket_rm'],
        'care_split': ec['care_split'],
        'care_day_cost_rm': ec['care_day_cost_rm'],
        'reserve_rate': uc['reserve_rate'],
        'stripe_pct': ec['stripe_pct'],
        'stripe_fixed_rm': ec['stripe_fixed_rm'],
        'per_tx_fee_if_live_rm': round(ml.per_tx_fee_rm(q), 2),
        'conversion_planning': ec['conversion_planning'],
        'conversion_upside': ec['conversion_upside'],
        'conversion_cap': ec['conversion_cap'],
        'hosting_inference_rm_1000': ct['tiers']['1000']['costs_rm']['total_v1_simulated'],
        'hosting_inference_rm_10000': ct['tiers']['10000']['costs_rm']['total_v1_simulated'],
        'hosting_inference_rm_500000': ct['tiers']['500000']['costs_rm']['total_v1_simulated'],
        'first_paid_step_1000': ct['tiers']['1000']['first_paid_step'],
        'price_url_1000': ct['tiers']['1000']['price_url'],
        'checked_at_1000': ct['tiers']['1000']['checked_at'],
    }
    for k, v in want_lb.items():
        eq(f'ledger_bindings.{k}', lb.get(k), v)
    eq('ppp_lcu_per_intl_usd', sb.get('ppp_lcu_per_intl_usd'), q['ppp']['lcu_per_intl_usd'])
    eq('pending_dataset_keys', doc.get('pending_dataset_keys'), list(ml.PENDING_DATASET_FIELDS.keys()))
    eq('pending_dataset', doc.get('pending_dataset'), list(ml.PENDING_DATASET_FIELDS.values()))

    # file-level model hash / bundle size recomputed from disk
    m1_path = os.path.join(ROOT, metrics['artifacts']['m1']['path'])
    m3_path = os.path.join(ROOT, metrics['artifacts']['m3']['path'])
    if not os.path.exists(m1_path) or not os.path.exists(m3_path):
        errors.append('model artifacts missing on disk')
    else:
        with open(m1_path, 'rb') as fh:
            disk_sha = _sha256_bytes(fh.read())
        eq('model file sha256', disk_sha, metrics['artifacts']['m1']['sha256'].replace('sha256:', ''))
        eq('model file sha256 artifact', sb.get('model_sha256'), 'sha256:' + disk_sha)
        disk_bundle = _gzip9_bytes(m1_path) + _gzip9_bytes(m3_path)
        eq('disk gzip-9 bundle bytes', disk_bundle, sb.get('bundle_gzip9_bytes'))
        if metrics.get('provenance') == 'FIXTURE_SYNTHETIC' and disk_bundle != 17991:
            errors.append(f'expected frozen fixture bundle 17991 B, got {disk_bundle}')

    # split closes 100% in every scenario
    for scen, block in doc.get('split_gross', {}).items():
        if not block.get('closes_100pct'):
            errors.append(f'split_gross.{scen} closes_100pct is false')
        lines = [block.get(k, 0.0) for k in ('psp_fee_rm', 'reserve_rm', 'review_rm',
                                             'shelter_rm', 'individual_rescuer_rm', 'petfinder_rm')]
        if abs(sum(lines) - block.get('gross_rm', -1)) > 0.02:
            errors.append(f'split_gross.{scen} line sum {sum(lines)} != gross {block.get("gross_rm")}')
        if abs(sum(block.get('pct_of_gross', {}).values()) - 100.0) > 1e-4:
            errors.append(f'split_gross.{scen} pct_of_gross does not sum to 100')
        rec = ['shelter_rm', 'individual_rescuer_rm', 'petfinder_rm']
        if abs(sum(block.get('pct_of_net_distributable', {}).get(k, 0.0) for k in rec) - 100.0) > 1e-4:
            errors.append(f'split_gross.{scen} recipient pct does not sum to 100')

    # deterministic re-run with artifact seed must reproduce the numeric blocks
    mc = doc.get('inputs', {}).get('mc', {})
    seed = mc.get('seed')
    n = mc.get('n')
    if seed is None or n is None:
        errors.append('inputs.mc.seed/n missing')
    else:
        recomputed, _ = run(seed=seed, n=n, quotes_path=quotes_path, metrics_path=metrics_path)
        for key in ('per_1000_mau', 'split_gross', 'tiers', 'daily_cost_sensitivity',
                    'kill_case', 'stress_test', 'attacker_economics', 'variance_attribution'):
            if recomputed[key] != doc.get(key):
                errors.append(f'deterministic re-run diverges on {key} (seed={seed}, n={n})')
    return errors


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seed', type=int, default=None)
    ap.add_argument('--n', type=int, default=None)
    ap.add_argument('--out', default=DEFAULT_OUT)
    ap.add_argument('--fig-dir', default=DEFAULT_FIG_DIR)
    ap.add_argument('--metrics', default=DEFAULT_METRICS)
    ap.add_argument('--quotes', default=ml.QUOTES_PATH)
    ap.add_argument('--no-figures', action='store_true')
    ap.add_argument('--check-economics', action='store_true')
    a = ap.parse_args()
    if a.check_economics:
        errs = check_economics(a.out, a.metrics, a.quotes)
        if errs:
            print('ECONOMICS CHECK FAILED:', file=sys.stderr)
            for e in errs:
                print('  -', e, file=sys.stderr)
            return 1
        with open(a.out, encoding='utf-8') as fh:
            art_doc = json.load(fh)
        sb = art_doc.get('source_bindings', {})
        sha_short = str(sb.get('model_sha256', '')).split(':', 1)[-1][:8]
        bundle = sb.get('bundle_gzip9_bytes')
        print(f'economics check OK: {os.path.relpath(a.out, ROOT)} matches money_ledger --json, '
              f'metrics.json (model sha {sha_short}..., bundle {bundle:,} B gzip-9) and split=100%')
        return 0
    q, _ = ml.load_quotes(a.quotes)
    seed = a.seed if a.seed is not None else q['unit_economics']['mc']['seed']
    n = a.n if a.n is not None else q['unit_economics']['mc']['n']
    doc, extras = run(seed=seed, n=n, quotes_path=a.quotes, metrics_path=a.metrics)
    if not a.no_figures:
        make_figures(doc, extras, a.fig_dir)
    text = json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + '\n'
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, 'w', encoding='utf-8') as fh:
        fh.write(text)
    sha = _sha256_bytes(text.encode('utf-8'))
    print(f'wrote {os.path.relpath(a.out, ROOT)} sha256={sha} seed={seed} n={n}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
