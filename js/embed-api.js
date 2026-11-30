import { loadPlayerModel, clearPlayerModelCache } from './player-model.js';

// Embedding API: a page that shows the city in an <iframe> sets & reads the player's model with postMessage, and
// hears when the city is ready and how the model's download is going. The same model can be given in the page's URL
// as ?player=<model url> (&playerYaw=<radians>, &playerHeight=<m>).
//
//   parent -> city  { target: 'slop-miami', type: 'setPlayerModel', url, height?, yaw?, requestId? }   url '' or null:
//                   back to the built-in person
//                   { target: 'slop-miami', type: 'key', code, key?, down, repeat? }   a key pressed while the parent
//                   page has the keyboard, played into the city (so it plays without a click into the frame)
//                   { target: 'slop-miami', type: 'getPlayerModel', requestId? }
//   city -> parent  { source: 'slop-miami', type: 'ready', playerModel }                once the city is playable
//                   { source: 'slop-miami', type: 'playerModel', requestId?, url, status, progress, error, ... }
//                   on every change of the model (status 'default' | 'loading' | 'loaded' | 'error') and in reply
//
// A model asked for while the city is still loading downloads alongside it and goes on as soon as the city is ready
// (the last request wins), so a parent can send the model URL right after creating the iframe. ?embedOrigin=<origin>[,<origin>...] limits which
// parent pages may set the model and where the city's messages go; without it any embedding page may.

const params = new URLSearchParams(location.search);
const ALLOWED = (params.get('embedOrigin') || '').split(',').map((s) => s.trim()).filter(Boolean);
const embedded = window.parent !== window;

const state = { url: null, status: 'default', progress: null, error: null, clips: [], yaw: null, cached: false };
let controllers = null;
let pendingModel = null; // a model (or null: the built-in person) downloaded before the city was ready, applied by attach
let request = 0;
let lastProgressPost = 0;
let keysForwarded = false; // the embedding page passes its key presses on ('key' messages)

function snapshot(extra = {}) {
  return { source: 'slop-miami', type: 'playerModel', ...state, ...extra };
}
function post(message, target = window.parent, origin = null) {
  if (!embedded && target === window.parent) return;
  const targets = origin ? [origin] : ALLOWED.length ? ALLOWED : ['*'];
  for (const o of targets) {
    try { target.postMessage(message, o); } catch { /* a closed or cross-origin-mismatched parent */ }
  }
}
// In-game: a small panel under the brand while the model downloads, and briefly if it fails
let hideTimer = 0;
function renderStatus() {
  const el = document.getElementById('hud-player-model');
  if (!el) return;
  const text = document.getElementById('hud-player-model-text');
  const fill = document.getElementById('hud-player-model-fill');
  clearTimeout(hideTimer);
  el.classList.toggle('error', state.status === 'error');
  if (state.status === 'loading') {
    el.hidden = false;
    const pct = state.progress != null ? Math.round(state.progress * 100) : null;
    text.textContent = pct != null ? `Loading your character… ${pct}%` : 'Loading your character…';
    fill.style.width = `${pct ?? 5}%`;
  } else if (state.status === 'error') {
    el.hidden = false;
    text.textContent = 'Character model could not be loaded';
    hideTimer = setTimeout(() => (el.hidden = true), 6000);
  } else {
    el.hidden = true;
  }
}
const notify = () => {
  renderStatus();
  post(snapshot());
};

function validUrl(url) {
  try {
    const u = new URL(url, location.href);
    return ['http:', 'https:', 'blob:', 'data:'].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/** Load `url` as the player's model (or the built-in person for an empty url). Resolves to the new state. */
// The download starts at once, even while the city is still being built, so the two load side by side; the model goes
// on the player when both are done (attachEmbedApi)
function applyModel(model) {
  if (controllers) controllers.setPlayerModel(model);
  else pendingModel = model;
}
async function setPlayerModel(url, { height, yaw, rig } = {}) {
  const id = ++request;
  if (!url) {
    applyModel(null);
    Object.assign(state, { url: null, status: 'default', progress: null, error: null, clips: [], yaw: null });
    notify();
    return { ...state };
  }
  const href = validUrl(url);
  if (!href) {
    Object.assign(state, { url, status: 'error', progress: null, error: 'not an http(s), blob or data URL' });
    notify();
    return { ...state };
  }
  Object.assign(state, { url: href, status: 'loading', progress: 0, error: null, cached: false });
  notify();
  try {
    const model = await loadPlayerModel(href, {
      height: Number.isFinite(+height) && +height > 0 ? +height : undefined,
      yaw: yaw === undefined || yaw === null || yaw === 'auto' ? 'auto' : +yaw,
      rig: !(rig === false || rig === 0 || rig === '0' || rig === 'false'),
      onProgress: (loaded, total) => {
        if (id !== request) return;
        // (a compressed download reports its compressed size as the total: cap below 100% until it's parsed)
        state.progress = total ? Math.min(0.99, Math.round((loaded / total) * 1000) / 1000) : null;
        const now = performance.now();
        if (now - lastProgressPost > 250) {
          lastProgressPost = now;
          notify();
        }
      }
    });
    if (id !== request) {
      model.dispose(); // a newer request took over while this one downloaded
      return { ...state };
    }
    applyModel(model);
    Object.assign(state, { status: 'loaded', progress: 1, clips: model.clips, yaw: model.yaw, triangles: model.triangles, cached: model.cached, rigged: model.rigged });
    console.info(`[player] model loaded from ${href}${model.cached ? ' (from the cache)' : ''} (${model.triangles.toLocaleString()} triangles${model.castShadow ? '' : ', no sun shadow'}, ${model.clips.length} clips, yaw ${model.yaw.toFixed(2)})`);
  } catch (e) {
    if (id !== request) return { ...state };
    Object.assign(state, { status: 'error', error: String(e?.message || e) });
    console.warn(`[player] could not load the model from ${href}: ${state.error}`);
  }
  notify();
  return { ...state };
}

function onMessage(e) {
  const d = e.data;
  if (!d || typeof d !== 'object' || d.target !== 'slop-miami') return;
  if (ALLOWED.length && !ALLOWED.includes(e.origin)) return;
  const replyTo = e.source || window.parent;
  const origin = e.origin && e.origin !== 'null' ? e.origin : '*';
  if (d.type === 'setPlayerModel') {
    setPlayerModel(d.url, d).then((s) => post({ ...snapshot(), ...s, requestId: d.requestId }, replyTo, origin));
  } else if (d.type === 'key') {
    // A key pressed while the embedding page has the keyboard, played into the city as if it were pressed here
    if (typeof d.code !== 'string') return;
    keysForwarded = true;
    const hint = document.querySelector('.focus-hint');
    if (hint) hint.hidden = true;
    window.dispatchEvent(new KeyboardEvent(d.down === false ? 'keyup' : 'keydown', {
      code: d.code, key: typeof d.key === 'string' ? d.key : '', repeat: !!d.repeat,
      shiftKey: !!d.shiftKey, altKey: !!d.altKey, ctrlKey: !!d.ctrlKey, metaKey: !!d.metaKey
    }));
  } else if (d.type === 'clearModelCache') {
    clearPlayerModelCache().then((removed) => post({ source: 'slop-miami', type: 'modelCacheCleared', removed, requestId: d.requestId }, replyTo, origin));
  } else if (d.type === 'getPlayerModel') {
    post(snapshot({ requestId: d.requestId, ready: !!controllers }), replyTo, origin);
  }
}
// ?player=<url> (or ?model=) starts downloading right away too (a later message from the embedding page takes over)
const queryModel = params.get('player') || params.get('model');
if (queryModel) setPlayerModel(queryModel, { height: params.get('playerHeight'), yaw: params.get('playerYaw'), rig: params.get('playerRig') ?? undefined });
// Messages that came in before the modules had loaded (kept by the inline script in index.html), then live ones
const early = window.__slopEarlyMessages || [];
window.__slopEarlyMessages = null;
for (const e of early) onMessage(e);
window.addEventListener('message', onMessage);

/** Called by main.js once the player controllers exist: puts on a model that finished downloading in the meantime */
function attachEmbedApi(controllerManager) {
  controllers = controllerManager;
  if (pendingModel) controllers.setPlayerModel(pendingModel);
  pendingModel = null;
}
function announceReady() {
  post({ source: 'slop-miami', type: 'ready', playerModel: { ...state } });
}

// Same-origin parents (and the console) can also call these directly: iframe.contentWindow.slopMiami.setPlayerModel(url)
window.slopMiami = { setPlayerModel, getPlayerModel: () => ({ ...state }), clearModelCache: clearPlayerModelCache };

// Embedded, the keyboard reaches the city only while its frame has focus: say so when it doesn't (the embedding page's
// own inputs took it), and hide the hint again once the player clicks into the city
if (embedded) {
  const hint = document.createElement('div');
  hint.className = 'panel focus-hint';
  hint.textContent = 'Click the city to use the keyboard';
  hint.hidden = true;
  const update = () => { hint.hidden = keysForwarded || document.hasFocus(); };
  window.addEventListener('focus', update);
  window.addEventListener('blur', update);
  document.body.appendChild(hint); // (module scripts run once the body is parsed)
  update();
}

export { attachEmbedApi, announceReady, setPlayerModel };
