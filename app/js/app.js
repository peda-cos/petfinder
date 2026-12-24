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

function renderError(err) {
  clear(root);
  const el = h('div', { class: 'wrap stack' },
    h('div', { class: 'card card-pad callout-danger-border', role: 'alert' },
      h('h1', {}, 'Could not load the demo data'),
      h('p', { class: 'muted' }, err.message || 'Unknown loading error.'),
      h('p', { class: 'small muted' }, 'Serve the built site over HTTP (node app/scripts/serve.mjs) so the JSON artifacts can be fetched.')));
  root.appendChild(el);
}

function render() {
  setActiveNav();
  if (!artifacts) return;
  if (currentEl?._cleanup) {
    try { currentEl._cleanup(); } catch { /* ignore */ }
  }
  const [, , view] = currentRoute();
  const ctx = {
    data: artifacts, store,
    navigate: hash => { window.location.hash = hash; },
  };
  clear(root);
  currentEl = view(ctx);
  root.appendChild(currentEl);
  if (!window.location.hash) window.location.hash = '#/';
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
  if ('serviceWorker' in navigator && !document.documentElement.dataset.embed) {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* offline is progressive */ });
  }
}

boot();
