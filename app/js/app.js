import { h, clear } from './dom.js';
import { loadArtifacts } from './data-loader.js';
import { createStore } from './state.js';

const HOME_TITLE = 'PawPilot + CareDay — Care Passport for rescue pets';
const HOME_DESC = 'PawPilot + CareDay: private photo check in your browser, a P10–P90 care-cost band from a JSON-GBDT model, and simulated RM9 care-day ledger (FIXTURE_SYNTHETIC).';

const ROUTES = [
  {
    hash: '#/', label: 'Home', title: HOME_TITLE, desc: HOME_DESC,
    keys: ['unitEconomics'],
    loadView: () => import('./views/home.js').then(m => m.renderHome),
  },
  {
    hash: '#/passport', label: 'Care Passport',
    title: 'Care Passport: Photo Cost Band & Ledger | PawPilot',
    desc: 'Check photo lighting and sharpness locally, estimate care cost with a P10–P90 band from a JSON-GBDT model, and try simulated RM9 checkout. FIXTURE_SYNTHETIC.',
    keys: store => (store.passport?.result
      ? ['contract', 'model', 'modelM3', 'metadata', 'metrics', 'unitEconomics', 'parity']
      : ['contract', 'metrics', 'unitEconomics']),
    loadView: () => import('./views/passport.js').then(m => m.renderPassport),
  },
  {
    hash: '#/transparency', label: 'Transparency',
    title: 'Care-Day Economics & Cost Split | PawPilot + CareDay',
    desc: 'Inspect how a simulated RM9 care-day ticket splits across shelter, rescuer, platform, reserve and fees, and adjust assumptions live. FIXTURE_SYNTHETIC.',
    keys: ['unitEconomics'],
    loadView: () => import('./views/transparency.js').then(m => m.renderTransparency),
  },
  {
    hash: '#/anti-abuse', label: 'Anti-abuse',
    title: 'Deterministic Anti-Abuse Rules & Verdicts | PawPilot',
    desc: 'Test deterministic anti-abuse rules on synthetic profiles, replayed nonces and Sybil bursts, and inspect the protection cost crossover. FIXTURE_SYNTHETIC demo.',
    keys: ['metrics', 'unitEconomics'],
    loadView: () => import('./views/antibot.js').then(m => m.renderAntibot),
  },
  {
    hash: '#/embed', label: 'Embed demo',
    title: 'Sandboxed Care Passport Embed | PawPilot + CareDay',
    desc: 'Embed a sandboxed Care Passport card with one iframe and postMessage resize and receipt events, with no script injection or shared cookies. FIXTURE_SYNTHETIC.',
    keys: [],
    loadView: () => import('./views/embed.js').then(m => m.renderEmbed),
  },
  {
    hash: '#/model', label: 'Model & Trust',
    title: 'Model & Trust Evidence and Limits | PawPilot + CareDay',
    desc: 'Audit model hashes, Python and JS parity, failed cost and photo gates, fixture metrics and data limits behind this synthetic care estimate. FIXTURE_SYNTHETIC.',
    keys: ['contract', 'metrics', 'metadata', 'unitEconomics', 'parity'],
    loadView: () => import('./views/model.js').then(m => m.renderModel),
  },
];

const root = document.getElementById('app');
const mainEl = document.getElementById('main');
const footerEl = document.querySelector('.site-footer');
const descEl = document.querySelector('meta[name="description"]');
const store = createStore();
let mountedEl = null;
let renderSeq = 0;
let lastRouteHash = null;

function currentRoute() {
  const hash = window.location.hash || '#/';
  return ROUTES.find(r => r.hash === hash) || ROUTES[0];
}

function setActiveNav(route) {
  document.querySelectorAll('.nav-link').forEach(a => {
    if (a.getAttribute('href') === route.hash) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

function renderLoading() {
  clear(root);
  const el = h('div', { class: 'wrap loading-wrap', role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'spinner', 'aria-hidden': 'true' }),
    h('p', {}, 'Loading PawPilot…'));
  root.appendChild(el);
}

function renderError(err, title = 'Could not load the demo data') {
  clear(root);
  const el = h('div', { class: 'wrap stack' },
    h('div', { class: 'card card-pad callout-danger-border', role: 'alert' },
      h('h1', {}, title),
      h('p', { class: 'muted' }, (err && err.message) || 'Unknown loading error.'),
      h('p', { class: 'small muted' }, 'Serve the built site over HTTP (node app/scripts/serve.mjs) so the JSON artifacts can be fetched.')));
  root.appendChild(el);
  footerEl?.removeAttribute('hidden');
}

function cleanupMounted() {
  if (mountedEl?._cleanup) {
    try { mountedEl._cleanup(); } catch (err) { console.warn('view cleanup failed:', err?.name || 'error'); }
  }
  mountedEl = null;
}

async function render() {
  const seq = ++renderSeq;
  const route = currentRoute();
  setActiveNav(route);
  document.title = route.title;
  descEl?.setAttribute('content', route.desc);
  if (!mountedEl) renderLoading();
  let view, data;
  try {
    [view, data] = await Promise.all([route.loadView(), loadArtifacts(typeof route.keys === 'function' ? route.keys(store) : route.keys)]);
  } catch (err) {
    if (seq !== renderSeq) return;
    cleanupMounted();
    renderError(err);
    return;
  }
  if (seq !== renderSeq) return;
  cleanupMounted();
  clear(root);
  let next;
  try {
    next = view({
      data, store,
      navigate: hash => { window.location.hash = hash; },
    });
  } catch (err) {
    renderError(err, 'Could not render this view');
    return;
  }
  root.appendChild(next);
  mountedEl = next;
  footerEl?.removeAttribute('hidden');
  if (!window.location.hash || !window.location.hash.startsWith('#/')) {
    history.replaceState(null, '', route.hash);
  }
  if (lastRouteHash !== null && lastRouteHash !== route.hash) {
    window.scrollTo(0, 0);
    mainEl?.focus({ preventScroll: true });
  }
  lastRouteHash = route.hash;
}

function onHashChange() {
  const hash = window.location.hash;
  if (hash && !hash.startsWith('#/')) return; // in-page fragment (e.g. #main), not a route
  render();
}

function bindSkipLink() {
  document.querySelector('.skip-link')?.addEventListener('click', event => {
    event.preventDefault();
    if (!mainEl) return;
    mainEl.focus({ preventScroll: true });
    mainEl.scrollIntoView();
  });
}

async function boot() {
  window.addEventListener('hashchange', onHashChange);
  bindSkipLink();
  if (!window.location.hash) history.replaceState(null, '', '#/');
  await render();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(err => { console.warn('service worker registration skipped:', err?.name || 'error'); });
  }
}

boot();
