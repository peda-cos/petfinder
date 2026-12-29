import { h, clear } from './dom.js';
import { loadArtifacts } from './data-loader.js';
import { createStore } from './state.js';
import { renderHome } from './views/home.js';
import { renderPassport } from './views/passport.js';
import { renderTransparency } from './views/transparency.js';
import { renderAntibot } from './views/antibot.js';
import { renderModel } from './views/model.js';
import { renderEmbed } from './views/embed.js';

const ROUTES = [
  ['#/', 'Home', renderHome],
  ['#/passport', 'Care Passport', renderPassport],
  ['#/transparency', 'Transparency', renderTransparency],
  ['#/anti-abuse', 'Anti-abuse', renderAntibot],
  ['#/embed', 'Embed demo', renderEmbed],
  ['#/model', 'Model & Trust', renderModel],
];

const root = document.getElementById('app');
const store = createStore();
let artifacts = null;
let currentEl = null;

function currentRoute() {
  const hash = window.location.hash || '#/';
  return ROUTES.find(r => r[0] === hash) || ROUTES[0];
}

function setActiveNav() {
  const hash = currentRoute()[0];
  document.querySelectorAll('.nav-link').forEach(a => {
    if (a.getAttribute('href') === hash) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

function renderLoading() {
  clear(root);
  const el = h('div', { class: 'wrap loading-wrap', role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'spinner', 'aria-hidden': 'true' }),
    h('p', {}, 'Loading the model bundle and artifacts from this site…'));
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
}

function render() {
  setActiveNav();
  if (!artifacts) return;
  const prev = currentEl;
  currentEl = null;
  if (prev?._cleanup) {
    try { prev._cleanup(); } catch (err) { console.warn('view cleanup failed:', err?.name || 'error'); }
  }
  const [, , view] = currentRoute();
  const ctx = {
    data: artifacts, store,
    navigate: hash => { window.location.hash = hash; },
  };
  clear(root);
  try {
    currentEl = view(ctx);
  } catch (err) {
    currentEl = null;
    renderError(err, 'Could not render this view');
    return;
  }
  root.appendChild(currentEl);
  if (!window.location.hash) history.replaceState(null, '', '#/');
}

async function boot() {
  renderLoading();
  try {
    artifacts = await loadArtifacts();
  } catch (err) {
    renderError(err);
    return;
  }
  render();
  window.addEventListener('hashchange', render);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(err => { console.warn('service worker registration skipped:', err?.name || 'error'); });
  }
}

boot();
