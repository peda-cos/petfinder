import { h, badge, icon, fmtRM } from '../dom.js';

function heroArt() {
  const wrap = h('div', { class: 'hero-art', 'aria-hidden': 'true' });
  wrap.innerHTML = `
  <svg viewBox="0 0 520 420" role="img" aria-label="Illustration of a cat and dog beside a Care Passport card">
    <defs>
      <linearGradient id="heroBg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#f3e3c8"/><stop offset="1" stop-color="#e3cfae"/>
      </linearGradient>
      <linearGradient id="cardGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#f7f1e5"/>
      </linearGradient>
    </defs>
    <rect x="14" y="18" width="492" height="384" rx="36" fill="url(#heroBg)"/>
    <circle cx="410" cy="92" r="46" fill="#f6c98b" opacity=".7"/>
    <path d="M0 340 Q130 300 260 342 T520 330 L520 420 L0 420 Z" fill="#d9c4a2" opacity=".65"/>
    <!-- cat -->
    <g transform="translate(74 120)">
      <path d="M34 66 L48 16 L78 52 Z" fill="#c97b43"/>
      <path d="M128 66 L114 16 L84 52 Z" fill="#c97b43"/>
      <path d="M42 60 L50 30 L67 52 Z" fill="#f0c7a2"/>
      <path d="M120 60 L112 30 L95 52 Z" fill="#f0c7a2"/>
      <ellipse cx="81" cy="96" rx="68" ry="60" fill="#d98b4f"/>
      <ellipse cx="81" cy="112" rx="35" ry="28" fill="#f4d3b0"/>
      <path d="M70 54 v24 M81 50 v28 M92 54 v24" stroke="#a4572d" stroke-width="5" stroke-linecap="round" fill="none"/>
      <ellipse cx="57" cy="88" rx="8" ry="10" fill="#2a2119"/>
      <ellipse cx="105" cy="88" rx="8" ry="10" fill="#2a2119"/>
      <circle cx="59" cy="85" r="2.4" fill="#fff"/><circle cx="107" cy="85" r="2.4" fill="#fff"/>
      <path d="M75 104 Q81 100 87 104 Q84 112 81 112 Q78 112 75 104Z" fill="#b44a4a"/>
      <path d="M81 112 q-9 9 -18 3 M81 112 q9 9 18 3" stroke="#7c4a2d" stroke-width="3" fill="none" stroke-linecap="round"/>
    </g>
    <!-- dog -->
    <g transform="translate(300 150)">
      <ellipse cx="86" cy="92" rx="72" ry="62" fill="#b98a5c"/>
      <ellipse cx="32" cy="72" rx="20" ry="42" fill="#8d6642" transform="rotate(-12 32 72)"/>
      <ellipse cx="140" cy="72" rx="20" ry="42" fill="#8d6642" transform="rotate(12 140 72)"/>
      <ellipse cx="86" cy="108" rx="38" ry="30" fill="#e7c9a6"/>
      <ellipse cx="60" cy="84" rx="8" ry="10" fill="#241c15"/>
      <ellipse cx="112" cy="84" rx="8" ry="10" fill="#241c15"/>
      <circle cx="62" cy="81" r="2.4" fill="#fff"/><circle cx="114" cy="81" r="2.4" fill="#fff"/>
      <ellipse cx="86" cy="100" rx="10" ry="7" fill="#3d2a1f"/>
      <path d="M86 107 q-8 10 -18 4 M86 107 q8 10 18 4" stroke="#6e4a31" stroke-width="3" fill="none" stroke-linecap="round"/>
      <path d="M48 142 q38 18 76 0" stroke="#2f5e45" stroke-width="10" fill="none" stroke-linecap="round"/>
      <circle cx="86" cy="154" r="8" fill="#e4b23c"/>
    </g>
    <!-- passport card -->
    <g transform="translate(258 40) rotate(4)">
      <rect x="0" y="0" width="220" height="132" rx="16" fill="url(#cardGrad)" stroke="#c9b797" stroke-width="2"/>
      <rect x="16" y="16" width="48" height="8" rx="4" fill="#1d5b3a"/>
      <rect x="16" y="34" width="128" height="12" rx="6" fill="#1b2a20" opacity=".85"/>
      <rect x="16" y="58" width="88" height="8" rx="4" fill="#8a8578" opacity=".55"/>
      <rect x="16" y="92" width="188" height="10" rx="5" fill="#e2d3b7"/>
      <rect x="16" y="92" width="124" height="10" rx="5" fill="#1d5b3a"/>
      <circle cx="188" cy="42" r="16" fill="#b4440c"/>
      <path d="M181 42 l5 5 9 -10" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
  </svg>`;
  return wrap;
}

export function renderHome(ctx) {
  const { data, store } = ctx;
  const ent = store.entitlement();
  const fx = data.unitEconomics?.inputs?.currency?.fx_rm_per_usd;
  const ticket = data.unitEconomics?.inputs?.ticket_rm;
  const el = h('div', { class: 'view view-home' });

  el.appendChild(h('section', { class: 'hero' },
    h('div', { class: 'hero-grid wrap' },
      h('div', { class: 'hero-copy' },
        h('p', { class: 'eyebrow' }, 'PetFinder.my AI Fur Good · product demo'),
        h('h1', {}, 'Know the cost.', h('br'), 'Fund the care.'),
        h('p', { class: 'lede' },
          `A Care Passport for rescue pets: a private photo check, an honest cost band, and a simulated ${fmtRM(ticket, 0)} way to fund care days.`),
        h('div', { class: 'cta-row' },
          h('a', { class: 'btn btn-primary', href: '#/passport' }, 'Start a Care Passport ', icon('arrow')),
          h('a', { class: 'btn btn-secondary', href: '#/transparency' }, 'See the numbers')),
        h('div', { class: 'chip-row' },
          badge('Photos stay in your browser', 'ok', '✓'),
          badge('Checkout simulated — no real charges', 'warn', '!'),
          badge('FIXTURE_SYNTHETIC metrics', 'neutral', 'i')),
        ent ? h('div', { class: 'callout callout-ok', role: 'status' },
          h('span', { class: 'status-icon', 'aria-hidden': 'true' }, '✓'),
          h('div', {}, h('strong', {}, `Local entitlement active: ${ent.receipt_id}`),
            h('div', { class: 'small muted' }, 'Stored on this device only. SIMULATED / SANDBOX — No real charges.'))) : null),
      heroArt())),
    h('section', { class: 'wrap section-tight', 'aria-label': 'How it works' },
      h('div', { class: 'grid-3' },
        h('article', { class: 'card card-pad' },
          h('div', { class: 'card-kicker' }, '01 · Photo check'),
          h('h2', {}, 'A useful look at the photo'),
          h('p', { class: 'muted' }, 'Deterministic brightness, contrast, sharpness and dHash diagnostics run on-device. Three concrete fixes, no “cuteness” promise.')),
        h('article', { class: 'card card-pad' },
          h('div', { class: 'card-kicker' }, '02 · Care estimate'),
          h('h2', {}, 'A band, not a fake promise'),
          h('p', { class: 'muted' }, 'A real JSON-GBDT model runs in your browser. Because the fixture gate failed, cost is shown as an estimate with a P10–P90 band and a care checklist.')),
        h('article', { class: 'card card-pad' },
          h('div', { class: 'card-kicker' }, '03 · Simulated funding'),
          h('h2', {}, 'Transparent to the last sen'),
          h('p', { class: 'muted' }, 'RM9 simulated checkout, an idempotent hash-chained ledger and a split that closes 100% — clearly labelled SIMULATED / SANDBOX.'))),
      h('div', { class: 'real-strip card card-pad' },
        h('div', { class: 'real-strip-head' },
          h('h2', {}, 'What is actually running'),
          h('a', { class: 'text-link', href: '#/model' }, 'Model & Trust card ', icon('arrow'))),
        h('div', { class: 'grid-4' },
          h('div', { class: 'real-item' }, h('strong', {}, 'M1 cost model'), h('span', { class: 'small muted' }, 'JSON-GBDT, 24 contract features, real inference')),
          h('div', { class: 'real-item' }, h('strong', {}, 'M3 / dHash'), h('span', { class: 'small muted' }, 'Same-pet verifier from 64-bit perceptual hash')),
          h('div', { class: 'real-item' }, h('strong', {}, 'M4 rules'), h('span', { class: 'small muted' }, 'Deterministic ALLOW / REVIEW / BLOCK')),
          h('div', { class: 'real-item' }, h('strong', {}, 'Simulated money'), h('span', { class: 'small muted' }, 'Checkout + ledger never move real money'))))),
  );
  return el;
}
