import { MapView, DEFAULT_BG } from './mapview.js';
import { store, setStoreGame, requestPersistence, storageEstimate } from './store.js';
import { LayerStack, BASE_LAYER_ID, MAX_LAYERS, MIN_DETAIL, fogKey, pinLayer } from './layers.js';
import { locate, detectPlayerMarker, MARKER_MAP_HEIGHT, refinePlacement } from './match.js';
import { ocrLocate, loadLabels } from './ocr.js';
import { PinManager, SVG, fixedAnchor } from './pins.js';
import {
  categories, catById, customCategories, currentOrder, isCustom,
  setCustomCategories, addCustomCategory, removeCustomCategory, updateCustomCategory, setOrder,
} from './categories.js';
import {
  BUILTIN_GAME, START_SIZE, allGames, gameById, loadGames,
  createGame, updateGame, removeGame, currentGameId, setCurrentGameId,
} from './games.js';
import {
  loadLayouts, layouts, saveLayout, deleteLayout, setLayoutOn, replaceLayouts,
  forgetGameLayouts, layoutForSize, cutBitmap, makeSample, newLayoutId, LayoutEditor,
  playerMarker, savePlayerMarker, deletePlayerMarker,
} from './screenlayouts.js';
import { findMarker, prepareMarker, cropMarker } from './marker.js';
import { MAP_LOOK, mapLookOf } from './pastekind.js';

const $ = s => document.querySelector(s);

let view, explored, pins;
let layers = null;        // the stack of map layers; `explored` is the open one
let booted = false;       // init has finished — see the layers' onChange
let mapImage = null;      // reference world map — only games that ship one
let world = null;         // { width, height } of this game's map space
let game = BUILTIN_GAME;  // which game is open
// A game without a reference map can't be matched against anything, so its
// pastes are positioned by hand (and its player pin is clicked, not detected).
const handPlaced = () => !game.builtin;
let newPinPending = null; // freshly created pin waiting for its area screenshot
let lastUndo = null;      // { snap, pinId } — one level of paste undo
let learnedScale = null;  // map-px per screenshot-px from past successes
let scaleTrusted = false; // learnedScale was verified against reference content
let scaleSamples = [];    // recent content-verified scales; learnedScale = median
// Every size a placement has actually ended up at, and how often — [{ k, n }].
// A game with more than one map view (a full map and a minimap, say) has more
// than one right answer for the size, and each of them comes up again and
// again. See scaleShortlist.
let scaleHistory = [];

// Placement is all-or-nothing: a paste is either confident enough to apply
// on its own, or it fails outright — no "does this look right?" middle step
// (if the match needs a human to vouch for it, it isn't good enough). A match
// is `certain` when it stands well clear of its runner-up (ratio, calibrated
// on real screenshots: correct 0.44-0.92, wrong 0.90-0.98). `plausible` is a
// looser gate used only internally to decide whether a wider re-search is
// worth trying.
const AUTO_RATIO = 0.85;
const MAX_RATIO = 0.985;
const MIN_SCORE = 0.15;
const certain = rect => rect && rect.score >= MIN_SCORE && (rect.ratio ?? 1) <= AUTO_RATIO;
const plausible = rect => rect && rect.score >= MIN_SCORE && (rect.ratio ?? 1) <= MAX_RATIO;

// ---------------------------------------------------------------- utilities

function toast(msg, kind = '', action = null) {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.className = 'btn';
    b.textContent = action.label;
    b.addEventListener('click', () => { el.remove(); action.fn(); });
    el.appendChild(b);
  }
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), action ? 8000 : 4200);
}

function spinner(show, msg) {
  $('#spinner').classList.toggle('hidden', !show);
  if (msg) $('#spinner-msg').textContent = msg;
}

// dock the spinner to the bottom so it clears the floating paste ghost
function dockSpinner(on) { $('#spinner').classList.toggle('docked', on); }

// in-app confirm dialog (replaces the browser's confirm()). Resolves true/false.
function confirmDialog(text, { title = 'Are you sure?', okLabel = 'Delete', danger = true } = {}) {
  const dlg = $('#dlg-confirm');
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  const ok = $('#btn-confirm-yes'), no = $('#btn-confirm-no');
  ok.textContent = okLabel;
  ok.classList.toggle('danger', danger);
  ok.classList.toggle('primary', !danger);
  return new Promise(resolve => {
    const done = v => {
      ok.removeEventListener('click', onOk);
      no.removeEventListener('click', onNo);
      dlg.removeEventListener('cancel', onCancel);
      closeDialog(dlg);
      resolve(v);
    };
    const onOk = () => done(true);
    const onNo = () => done(false);
    const onCancel = e => { e.preventDefault(); done(false); };
    ok.addEventListener('click', onOk);
    no.addEventListener('click', onNo);
    dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}

// close a <dialog> with a brief out-animation instead of snapping shut
function closeDialog(dlg) {
  if (typeof dlg === 'string') dlg = $(dlg);
  if (!dlg || !dlg.open) return;
  dlg.classList.remove('from-pin');
  if ((view && view.reduceMotion) || dlg.classList.contains('closing')) {
    dlg.classList.remove('closing');
    dlg.close();
    return;
  }
  dlg.classList.add('closing');
  const finish = () => {
    dlg.removeEventListener('animationend', finish);
    clearTimeout(timer);
    dlg.classList.remove('closing');
    dlg.close();
  };
  const timer = setTimeout(finish, 240);
  dlg.addEventListener('animationend', finish);
}

// float the just-pasted screenshot on the map while it's being located
function showPasteGhost(bitmap) {
  const cw = view.canvas.clientWidth, ch = view.canvas.clientHeight;
  const ar = bitmap.width / bitmap.height;
  const screenW = Math.min(cw * 0.44, ch * 0.5 * ar);
  view.showGhost(bitmap, screenW);
  dockSpinner(true);
  // a screenshot is on its way in — drop the "paste your first map" prompt now,
  // not only once it's composited (matching can take a moment)
  $('#empty-hint').classList.add('hidden');
}

// a zoom level that frames a pasted rect nicely — so a full-map paste that
// only covers a corner zooms to that corner instead of the whole world. A
// low frac leaves comfortable margin around the paste rather than filling
// the screen edge-to-edge.
function fitRectScale(rect, frac = 0.6) {
  const cw = view.canvas.clientWidth, ch = view.canvas.clientHeight;
  const s = Math.min(cw * frac / rect.w, ch * frac / rect.h);
  return Math.min(view.maxScale, Math.max(view.minScale, s));
}

// fly a just-attached screenshot from where it dropped into its pin, then
// flash the pin. Resolves when the animation finishes (or immediately if
// motion is reduced).
function flyImageToPin(blob, entry, fromRect = null) {
  return new Promise(resolve => {
    if (view.reduceMotion || !entry) { pins.flashPin(entry?.data.id); resolve(); return; }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.className = 'attach-fly';
    const done = () => { img.remove(); URL.revokeObjectURL(url); pins.flashPin(entry.data.id); resolve(); };
    img.onerror = done;
    img.onload = () => {
      const pr = entry.el.getBoundingClientRect();
      const tx = pr.left + pr.width / 2, ty = pr.top + pr.height / 2;
      let start = fromRect;
      if (!start) {
        const w = Math.min(300, window.innerWidth * 0.5);
        const h = w * (img.naturalHeight / img.naturalWidth);
        start = { left: innerWidth / 2 - w / 2, top: innerHeight / 2 - h / 2, width: w };
      }
      img.style.left = (start.left ?? start.x) + 'px';
      img.style.top = (start.top ?? start.y) + 'px';
      img.style.width = start.width + 'px';
      document.body.appendChild(img);
      const fw = img.offsetWidth, fh = img.offsetHeight;
      const dx = tx - ((start.left ?? start.x) + fw / 2);
      const dy = ty - ((start.top ?? start.y) + fh / 2);
      requestAnimationFrame(() => {
        img.style.transform = `translate(${dx}px, ${dy}px) scale(.05)`;
        img.style.opacity = '.1';
      });
      let fired = false;
      const finish = () => { if (fired) return; fired = true; done(); };
      img.addEventListener('transitionend', finish, { once: true });
      setTimeout(finish, 720); // safety if transitionend is missed
    };
    img.src = url;
  });
}

function showAwaitDialog(title, sub, skipLabel) {
  $('#await-title').textContent = title;
  $('#await-sub').innerHTML = sub;
  $('#btn-await-skip').textContent = skipLabel;
  $('#dlg-await').showModal();
}

// one-level undo of the last paste (explored composite + created pin);
// the scale calibration is snapshotted too so undoing also restores it
// `snap` lets a caller hand in a snapshot it already took (the lasso cuts the
// composite before you decide where the piece goes, so its "before" is older
// than the moment the move is applied).
function snapshotForUndo(pinId = null, snap = null, layerId = null) {
  const layer = layerId || workLayerId();
  lastUndo = {
    snap: snap || layers.exploredOf(layer).snapshot(), pinId, pinMoves: null,
    // which map layer this was, so undoing after switching layers still puts
    // the pixels back where they came from
    layer,
    scaleState: { learnedScale, scaleTrusted, scaleSamples: [...scaleSamples] },
  };
}

function undoLast() {
  if (!lastUndo) { toast('Nothing to undo.'); return; }
  layers.exploredOf(lastUndo.layer).restore(lastUndo.snap);
  if (lastUndo.scaleState) {
    ({ learnedScale, scaleTrusted } = lastUndo.scaleState);
    scaleSamples = [...lastUndo.scaleState.scaleSamples];
    store.putMeta('scale', learnedScale);
    store.putMeta('scaleTrusted', scaleTrusted);
    store.putMeta('scaleSamples', scaleSamples);
  }
  if (lastUndo.pinId) {
    pins.remove(lastUndo.pinId);
    store.deletePin(lastUndo.pinId);
    if (newPinPending && newPinPending.id === lastUndo.pinId) newPinPending = null;
    closeDialog('#dlg-await');
  }
  // pins that rode along with a lassoed piece go back where they were
  if (lastUndo.pinMoves) {
    for (const p of lastUndo.pinMoves) {
      const e = pins.pins.get(p.id);
      if (!e) continue;
      e.data.x = p.x; e.data.y = p.y;
      persistPin(e.data);
    }
    pins.syncPositions();
  }
  // pins removed by a lasso delete come back
  if (lastUndo.deletedPins) {
    for (const d of lastUndo.deletedPins) {
      store.putPin(d);
      if (!pins.pins.has(d.id)) pins.add({ ...d });
    }
    pins.applyFilter();
  }
  lastUndo = null;
  toast('Undone.', 'ok');
}

function debounce(fn, ms) {
  let t;
  const run = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  // a debounced write to something that is about to stop existing (a deleted
  // layer's map) has to be droppable, or it lands after the delete and puts it
  // straight back
  run.cancel = () => clearTimeout(t);
  return run;
}

function blobToDataURL(blob) {
  return new Promise(res => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.readAsDataURL(blob);
  });
}

async function dataURLToBlob(url) {
  return (await fetch(url)).blob();
}

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('Could not load ' + src));
    img.src = src;
  });
}

function showLightbox(url) {
  // one at a time; a modal <dialog> lands in the top layer so it sits above
  // the pin editor (also a modal dialog) instead of underneath it
  document.getElementById('lightbox')?.remove();
  const box = document.createElement('dialog');
  box.id = 'lightbox';
  const img = document.createElement('img');
  img.src = url;
  box.appendChild(img);
  box.addEventListener('click', () => box.close());
  box.addEventListener('close', () => box.remove());
  document.body.appendChild(box);
  box.showModal();
}

// ------------------------------------------------------------- persistence

// One debounced writer per layer — they change independently, and a single
// shared one would drop whichever layer wasn't the last to be touched.
const fogSavers = new Map();
// stop a layer's pending write and forget it — for a layer being deleted, or
// one about to be replaced wholesale by an import or a reset
function dropFogSaver(id) {
  fogSavers.get(id)?.cancel();
  fogSavers.delete(id);
}
function dropAllFogSavers() {
  for (const id of [...fogSavers.keys()]) dropFogSaver(id);
}
function saveFogOf(layer) {
  let fn = fogSavers.get(layer.id);
  if (!fn) {
    fn = debounce(async () => store.putMeta(fogKey(layer.id), await layer.explored.toBlob()), 1500);
    fogSavers.set(layer.id, fn);
  }
  fn();
}

const saveView = debounce(() => {
  store.putMeta('view', { scale: view.scale, ox: view.ox, oy: view.oy });
}, 800);

function persistPin(data) {
  store.putPin(data);
}

// ---------------------------------------------------------------- keyboard

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && placing) { stopPlacing(); return; }
  if (e.key === 'Escape' && view && view.lasso) { view.cancelLasso(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z'
      && !document.querySelector('dialog[open]')) {
    // a screenshot being positioned has its own undo (see positionPaste) —
    // undoing the PREVIOUS paste from under it would be a nasty surprise
    if (view && view.placement) return;
    e.preventDefault();
    // a pending or just-confirmed pin move takes priority over a paste undo
    if (!pins.undoLastMove()) undoLast();
  }
});
$('#btn-await-skip').addEventListener('click', () => skipAwaitingEnv());
$('#dlg-await').addEventListener('cancel', e => { e.preventDefault(); skipAwaitingEnv(); });

// ------------------------------------------------------------------- games

// everything on screen that depends on which game is open
function applyGameChrome() {
  document.title = `${game.name} — Map Companion`;
  $('.game-ico').textContent = game.icon || '🎮';
  $('.game-name').textContent = game.name;
  // a game placed by hand never asks what you pasted (see routePaste), and it
  // gets the "picture for the next pin" slot in place of the Ctrl+V pill
  document.body.classList.toggle('custom-game', handPlaced());
  // "Reveal map" lays the real world map over yours — there isn't one here.
  // "Clean map" is the same Silksong-tuned background fade, so it goes too.
  $('#btn-reveal').classList.toggle('hidden', handPlaced());
  $('#btn-clean').classList.toggle('hidden', handPlaced());
  if (handPlaced()) {
    $('#empty-hint h2').textContent = 'Paste your first screenshot';
    $('#empty-hint p').innerHTML =
      'Snip your in-game map with <span class="kbd">Shift + Win + S</span>, '
      + 'then paste it here and drag it into place.';
  }
}

function closeGameMenu() {
  $('#game-menu').classList.add('hidden');
  document.removeEventListener('pointerdown', onGameMenuOutside, true);
}
function onGameMenuOutside(e) {
  if (!e.target.closest('#game-menu, #btn-game')) closeGameMenu();
}

function openGameMenu() {
  const menu = $('#game-menu');
  menu.innerHTML = '<div class="gm-head">GAMES</div>';
  for (const g of allGames()) {
    const row = document.createElement('button');
    row.className = 'gm-row' + (g.id === game.id ? ' on' : '');
    row.innerHTML =
      `<span class="gm-ico">${g.icon || '🎮'}</span>`
      + `<span class="gm-name">${escapeHtml(g.name)}</span>`;
    if (!g.builtin) {
      const tools = document.createElement('span');
      tools.className = 'gm-tools';
      const edit = document.createElement('button');
      edit.className = 'gm-tool';
      edit.textContent = '✎';
      edit.title = 'Rename this game';
      edit.addEventListener('click', e => { e.stopPropagation(); closeGameMenu(); openGameDialog(g); });
      const del = document.createElement('button');
      del.className = 'gm-tool del';
      del.textContent = '🗑';
      del.title = 'Delete this game';
      del.addEventListener('click', e => { e.stopPropagation(); closeGameMenu(); deleteGame(g); });
      tools.append(edit, del);
      row.appendChild(tools);
    } else {
      row.insertAdjacentHTML('beforeend', '<span class="gm-sub">auto&#8209;placed</span>');
    }
    row.addEventListener('click', () => switchGame(g.id));
    menu.appendChild(row);
  }
  menu.insertAdjacentHTML('beforeend', '<div class="gm-sep"></div>');
  // a setting of the game that's open: how its full-screen screenshots look
  const lay = document.createElement('button');
  lay.className = 'gm-row gm-layouts';
  const nl = layouts().length;
  lay.title = game.builtin
    ? 'Mark the parts of a full-screen screenshot that are not map (HUD, legend, prompts) — they are cut out of every map screenshot that size'
    : 'Cut the UI out of full-screen screenshots, and show the app your player marker so pins drop onto it by themselves';
  lay.innerHTML = '<span class="gm-ico">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M3 9h18" stroke-dasharray="2 2"/><path d="M16 9v10" stroke-dasharray="2 2"/></svg></span>'
    + '<span class="gm-name">Screenshot setup…</span>'
    + `<span class="gm-sub">${[nl ? `${nl} size${nl === 1 ? '' : 's'}` : '',
      !game.builtin && playerMarker() ? 'marker' : ''].filter(Boolean).join(' · ') || 'none yet'}</span>`;
  lay.addEventListener('click', () => openLayoutDialog());
  menu.appendChild(lay);
  const add = document.createElement('button');
  add.className = 'gm-row gm-new';
  add.innerHTML = '<span class="gm-ico">＋</span><span class="gm-name">New game…</span>';
  add.addEventListener('click', () => { closeGameMenu(); openGameDialog(null); });
  menu.appendChild(add);

  menu.classList.remove('hidden');
  document.addEventListener('pointerdown', onGameMenuOutside, true);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Switching game reloads the page: every game has its own map canvas, pins,
// pin types and calibration, and a reload is the one way to be certain none
// of the previous game's state leaks into the next one. Nothing is lost —
// the pending saves are flushed first.
async function switchGame(id) {
  closeGameMenu();
  if (id === game.id) return;
  spinner(true, 'Opening ' + gameById(id).name + '…');
  await flushSaves();
  await setCurrentGameId(id);
  location.reload();
}

// write the debounced state out now (a reload is coming)
async function flushSaves() {
  try {
    for (const l of layers.list) await store.putMeta(fogKey(l.id), await l.explored.toBlob());
    await store.putMeta('view', { scale: view.scale, ox: view.ox, oy: view.oy });
  } catch (e) {
    console.warn('[map] could not flush state:', e.message);
  }
}

let gameEditing = null;   // the custom game being edited, or null when creating

function openGameDialog(g) {
  gameEditing = g;
  $('#game-dlg-title').textContent = g ? 'Edit game' : 'New game';
  $('#btn-game-save').textContent = g ? 'Save changes' : 'Create game';
  $('#game-intro').classList.toggle('hidden', !!g);
  $('#game-icon').value = g ? (g.icon || '') : '';
  $('#game-name').value = g ? g.name : '';
  $('#dlg-game').showModal();
  $('#game-name').focus();
}

async function saveGameDialog() {
  const name = $('#game-name').value.trim();
  if (!name) { $('#game-name').focus(); return; }
  const icon = $('#game-icon').value.trim() || '🎮';
  if (gameEditing) {
    await updateGame(gameEditing.id, { name, icon });
    const edited = gameEditing.id;
    gameEditing = null;
    closeDialog('#dlg-game');
    if (edited === game.id) { game = gameById(game.id); applyGameChrome(); }
    toast('Game updated.', 'ok');
    return;
  }
  const g = await createGame({ name, icon });
  closeDialog('#dlg-game');
  await switchGame(g.id);
}

async function deleteGame(g) {
  if (!await confirmDialog(
    `“${g.name}” and everything in it — its map, its pins, their pictures and notes — is erased. This cannot be undone.`,
    { title: 'Delete this game?', okLabel: 'Delete game' })) return;
  const wasCurrent = g.id === game.id;
  await removeGame(g.id);
  await forgetGameLayouts(g.id);
  if (wasCurrent) { await setCurrentGameId(BUILTIN_GAME.id); location.reload(); return; }
  toast(`“${g.name}” deleted.`, 'ok');
}

// ------------------------------------------------------------- map layers

// The layer an operation in flight belongs to.
//
// A screenshot lands on the layer you were on when you PASTED it, not on
// whichever one you happen to be looking at when you press Place. Those are
// usually the same layer — but the useful thing about a stack of maps is being
// able to bring the one underneath forward while you drag the new screenshot
// over it, and having that quietly retarget the paste would make the feature
// unusable. So the target is fixed at the start of the flow and the layer bar
// only changes what you can see.
let workLayer = null;
const workLayerId = () => workLayer || layers.currentId;
const work = () => layers.exploredOf(workLayerId());
function beginWork() { workLayer = layers.currentId; return workLayer; }
function endWork() { workLayer = null; }

// keep the layer panel clear of the pin sidebar. Dragging it wider already
// re-read it, but the sidebar also narrows by itself on a small window, and
// that width was measured only once at boot — so on any window that had been
// resized since, the layer panel sat ON the sidebar instead of just outside it.
function syncCatBarVar() {
  document.documentElement.style.setProperty('--cat-w', $('#cat-bar').offsetWidth + 'px');
}
function watchCatBarWidth() {
  syncCatBarVar();
  window.addEventListener('resize', syncCatBarVar);
}

// everything that has to follow the open layer: what's drawn on top, which
// composite the app works on, and which pins are dimmed
function applyCurrentLayer() {
  explored = layers.explored;
  view.explored = explored;
  view.layers = layers.list;
  view.currentLayerId = layers.currentId;
  pins.currentLayer = layers.count > 1 ? layers.currentId : null;
  pins.applyFilter();
  view.requestRender();
  updateEmptyHint();
  renderLayerBar();
  // a screenshot in hand names the layer it will land on — which just changed
  // meaning, if you switched to look at a different one
  rebuildPlaceTools?.();
}

function selectLayer(id) {
  if (id === layers.currentId || !layers.select(id)) return;
  applyCurrentLayer();
}

function renderLayerBar() {
  const bar = $('#layer-bar');
  const list = $('#layer-list');
  const many = layers.count > 1;
  bar.classList.toggle('solo', !many);
  list.innerHTML = '';
  if (many) {
    layers.list.forEach((l, i) => {
      const row = document.createElement('div');
      row.className = 'lb-row' + (l.id === layers.currentId ? ' on' : '');
      row.title = `Bring “${l.name}” to the front — the other layers dim behind it`;
      const num = document.createElement('span');
      num.className = 'lb-num';
      num.textContent = String(i + 1);
      const name = document.createElement('span');
      name.className = 'lb-name';
      name.textContent = l.name;
      const tools = document.createElement('span');
      tools.className = 'lb-tools';
      const edit = document.createElement('button');
      edit.className = 'lb-tool';
      edit.textContent = '✎';
      edit.title = 'Rename this layer';
      edit.addEventListener('click', e => { e.stopPropagation(); openLayerDialog(l); });
      tools.appendChild(edit);
      // the base layer is the map every save has always been — there is no
      // version of this app without it, so it can't be removed
      if (l.id !== BASE_LAYER_ID) {
        const del = document.createElement('button');
        del.className = 'lb-tool del';
        del.textContent = '🗑';
        del.title = 'Delete this layer';
        del.addEventListener('click', e => { e.stopPropagation(); deleteLayer(l); });
        tools.appendChild(del);
      }
      row.append(num, name, tools);
      row.addEventListener('click', () => selectLayer(l.id));
      list.appendChild(row);
    });
  }
  const add = $('#btn-add-layer');
  $('.lb-add-txt').textContent = many ? 'Add layer' : 'Add map layer';
  add.disabled = layers.count >= MAX_LAYERS;
  if (add.disabled) add.title = `${MAX_LAYERS} layers is as many as one game gets.`;
}

async function addLayer() {
  if (layers.count >= MAX_LAYERS) {
    toast(`${MAX_LAYERS} layers is as many as one game gets.`);
    return;
  }
  const l = await layers.add();
  layers.select(l.id);
  applyCurrentLayer();
  toast(`“${l.name}” added — paste onto it, and the layers below it dim behind.`, 'ok');
}

let layerEditing = null;

function openLayerDialog(l) {
  layerEditing = l;
  $('#layer-name').value = l.name;
  $('#dlg-layer').showModal();
  $('#layer-name').select();
}

async function saveLayerDialog() {
  const name = $('#layer-name').value.trim();
  if (!name || !layerEditing) { $('#layer-name').focus(); return; }
  await layers.rename(layerEditing.id, name);
  layerEditing = null;
  closeDialog('#dlg-layer');
  renderLayerBar();
}

// A layer takes its map AND its pins with it — the pins were placed on that
// floor and mean nothing on another one, so silently moving them down to the
// base layer would be worse than saying what happens.
async function deleteLayer(l) {
  const mine = [...pins.pins.values()].filter(e => pinLayer(e.data) === l.id);
  const what = mine.length
    ? `Everything pasted onto “${l.name}”, and the ${mine.length} pin${mine.length > 1 ? 's' : ''} on it, `
    : `Everything pasted onto “${l.name}” `;
  if (!await confirmDialog(`${what}is erased. This cannot be undone.`,
    { title: 'Delete this layer?', okLabel: 'Delete layer' })) return;
  for (const e of mine) { pins.remove(e.data.id); store.deletePin(e.data.id); }
  dropFogSaver(l.id);
  // an undo pointing at a layer that no longer exists has nothing to restore
  if (lastUndo && lastUndo.layer === l.id) lastUndo = null;
  await layers.remove(l.id);
  applyCurrentLayer();
  toast(`“${l.name}” deleted.`, 'ok');
}

// --------------------------------------------------------- detail (halving)

// How finely the map is kept: canvas pixels per map pixel. A map remembered at
// half detail takes a QUARTER of the memory, which is the whole point — the
// composite is a real canvas and there is a ceiling on how big one may get, so
// a map that has run out of room to grow gets four times the ground back for
// one press, and every frame has four times less to push around.
//
// The map coordinates never move, so this changes nothing else: pins stay
// where they are, sizes still mean what they meant, and a screenshot pasted
// afterwards is composited at the same reduced detail — which is what keeps
// auto-align working exactly as before, since it lines the new shot up against
// the map in map units either way.
function detailLabel(d) {
  if (d >= 1) return 'full detail';
  const n = Math.round(1 / d);
  return n === 2 ? 'half detail' : `1/${n} detail`;
}

function syncDetailButton() {
  const btn = $('#btn-halve');
  if (!btn) return;
  const d = layers.detail;
  const spent = d <= MIN_DETAIL;
  btn.disabled = spent;
  btn.title = spent
    ? `The map is already at ${detailLabel(d)}, which is as coarse as it goes.`
    : `Redraw the whole map at half its current detail (now ${detailLabel(d)}). `
      + 'Frees room for it to grow and makes it quicker to draw. Cannot be undone.';
}

async function halveDetail() {
  const now = layers.detail;
  const next = now / 2;
  if (next < MIN_DETAIL) {
    toast(`The map is already at ${detailLabel(now)} — that is as coarse as it goes.`);
    return;
  }
  const many = layers.count > 1;
  if (!await confirmDialog(
    `Every screenshot on ${many ? 'all ' + layers.count + ' layers' : 'the map'} is redrawn at half its size, `
      + `leaving the map at ${detailLabel(next)}. It keeps its shape and everything stays where it is — `
      + 'pins included — and screenshots you paste afterwards are stored the same way, so lining them up '
      + 'works exactly as it does now. The detail thrown away cannot be got back.',
    { title: 'Halve the map’s detail?', okLabel: 'Halve it', danger: false })) return;

  spinner(true, 'Redrawing the map at half detail…');
  // let the spinner paint before the synchronous canvas work blocks the thread
  await new Promise(r => setTimeout(r, 30));
  try {
    if (!layers.setDetail(next)) { toast('Nothing to change.'); return; }
    // an undo snapshot is of a canvas that is no longer this size
    lastUndo = null;
    await store.putMeta('detail', next);
    view.requestRender();
    syncDetailButton();
    toast(`Map redrawn at ${detailLabel(next)} — room to grow, and quicker to draw.`, 'ok');
  } catch (e) {
    console.error(e);
    toast('Could not halve the detail: ' + e.message, 'error');
  } finally {
    spinner(false);
  }
}

// ------------------------------------------------------------- pin editing

// while the pin editor is open, its empty picture slot claims a paste (set in
// openPinEditor, read by routePaste) so Ctrl+V fills it just like an empty pin
let pinEditorAttach = null;

function openPinEditor(data, isNew) {
  const dlg = $('#dlg-pin');
  $('#pin-dlg-title').textContent = isNew ? 'New pin — what is here?' : 'Edit pin';
  const cats = $('#pin-cats');
  let selected = data.cat || 'other';

  const shot = $('#pin-shot');
  // reuse the pin's cached object URL (pins.update revokes/recreates it) so we
  // don't leak or double-decode the blob
  function shotUrl() {
    if (!data.img) return null;
    const entry = pins.pins.get(data.id);
    if (entry) {
      if (!entry.imgUrl) entry.imgUrl = URL.createObjectURL(data.img);
      return entry.imgUrl;
    }
    return URL.createObjectURL(data.img);
  }
  function renderShot() {
    const cat = catById(selected);
    shot.style.setProperty('--pc', cat.color || '#9e2b25');
    if (data.img) {
      // the attached area screenshot — cover-cropped preview, click to zoom,
      // corner ✕ to drop the picture (falls back to the empty well)
      shot.className = 'pin-shot';
      shot.innerHTML = '<div class="pc-img has-env"><img class="env" alt="">'
        + '<button type="button" class="pc-shot-x" title="Remove picture" aria-label="Remove picture">'
        + '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>'
        + '</button></div>';
      const img = shot.querySelector('img.env');
      img.src = shotUrl();
      img.addEventListener('click', () => showLightbox(shotUrl()));
      shot.querySelector('.pc-shot-x').addEventListener('click', () => {
        data.img = null;
        if (pins.pins.has(data.id)) { pins.update(data); persistPin(data); }
        renderShot();
      });
    } else {
      // no picture yet — the same paste well an empty pin shows, same hover
      shot.className = 'pin-shot';
      shot.innerHTML =
        '<div class="pc-img no-env">'
        + '<div class="pc-well">'
        + `<span class="wc">${SVG.camBig}</span>`
        + '<span class="wt"><b>No picture yet</b><br>'
        + 'Paste with <span class="pc-kbd">Ctrl</span> <span class="pc-kbd">V</span></span>'
        + '</div></div>';
    }
  }
  renderShot();
  // a Ctrl+V while the editor is open lands here (via routePaste)
  pinEditorAttach = blob => {
    data.img = blob;
    if (pins.pins.has(data.id)) { pins.update(data); persistPin(data); }
    renderShot();
    toast('Screenshot attached.', 'ok');
  };

  function renderCats() {
    cats.innerHTML = '';
    for (const c of categories()) {
      const b = document.createElement('button');
      b.className = 'cat-btn' + (c.id === selected ? ' on' : '');
      b.style.setProperty('--pc', c.color || '#9e2b25');
      b.innerHTML = `<span class="cb-ico">${c.icon}</span><span>${c.label}</span>`;
      b.addEventListener('click', () => {
        selected = c.id;
        cats.querySelectorAll('.cat-btn').forEach(x => x.classList.remove('on'));
        b.classList.add('on');
        shot.style.setProperty('--pc', c.color || '#9e2b25');
      });
      cats.appendChild(b);
    }
    // inline "create a new type" — opens the type dialog on top and selects
    // it; styled like the sidebar's "New type" row so it reads as "add"
    const add = document.createElement('button');
    add.className = 'cat-btn cat-btn-new';
    add.innerHTML =
      '<span class="cat-new-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg></span>'
      + '<span class="cat-new-name">New type…</span>';
    add.addEventListener('click', () => {
      catTypeCreatedCb = cat => { selected = cat.id; renderCats(); };
      openCatTypeDialog();
    });
    cats.appendChild(add);
  }
  renderCats();
  $('#pin-note').value = data.note || '';
  $('#pin-keep').checked = !!data.fixed;
  syncKeepRow();

  return new Promise(resolve => {
    const done = save => {
      pinEditorAttach = null;
      closeDialog(dlg);
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onDlgCancel);
      resolve(save
        ? { cat: selected, note: $('#pin-note').value.trim(), fixed: $('#pin-keep').checked }
        : null);
    };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onDlgCancel = e => { e.preventDefault(); done(false); };
    const okBtn = $('#btn-pin-save'), cancelBtn = $('#btn-pin-cancel');
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onDlgCancel);
    // grow the dialog out of the pin it belongs to, then settle to centre
    if (data.fixed || (data.x != null && data.y != null)) {
      const sp = pins.screenPos(data);
      dlg.style.setProperty('--fx', (sp.x - window.innerWidth / 2) + 'px');
      dlg.style.setProperty('--fy', (sp.y - window.innerHeight / 2) + 'px');
      dlg.classList.add('from-pin');
    } else {
      dlg.classList.remove('from-pin');
    }
    dlg.showModal();
    $('#pin-note').focus();
  });
}

// the "keep on screen" row lights up with its checkbox
function syncKeepRow() {
  $('#pin-keep').closest('.pin-keep').classList.toggle('on', $('#pin-keep').checked);
}

// Move a pin between the two worlds when the editor's "keep on screen" switch
// is flipped. A pin only ever holds one pair of coordinates — a spot on the
// map, or a fraction of the window — so the other pair is dropped, and the
// position is carried across through where the pin is on screen right now:
// turning the switch on takes it to the nearest free cell on the edge grid,
// turning it off leaves it on whatever part of the map it was covering.
function setPinFixed(data, fixed) {
  if (!!data.fixed === !!fixed) return;
  const p = pins.screenPos(data);
  if (fixed) {
    // fresh, since the window (and the chrome on it) may have changed since
    // the grid was last drawn
    pins.grid.build();
    const cell = pins.snapCell(p.x, p.y, data.id);
    delete data.x; delete data.y;
    data.fixed = true;
    Object.assign(data, fixedAnchor(cell ? cell.x : p.x, cell ? cell.y : p.y));
  } else {
    const m = view.screenToMap(p.x, p.y);
    delete data.fixed; delete data.fx; delete data.fy;
    data.x = m.x; data.y = m.y;
  }
}

// everything the pin editor can change, applied in one place
function applyPinEdit(data, edit) {
  data.cat = edit.cat;
  data.note = edit.note;
  setPinFixed(data, edit.fixed);
}

// ------------------------------------------------------------- paste flows

// Final alignment, in the background: the placement that just landed is good
// to a couple of pixels / a fraction of a percent of scale (the fast refine
// paths quantize their search). While the user is already editing the pin, a
// slower sub-pixel pass aligns the shot's room outlines to the reference
// exactly; if it finds a meaningfully better fit, the paste is silently
// re-composited on the corrected rect and its pin carried along. The
// pre-paste undo snapshot doubles as the base to re-composite from — if
// anything else touched the composite meanwhile (another paste, an undo, a
// clear), lastUndo has changed and the correction is dropped. Takes over
// ownership of `bitmap` and closes it when done.
// `ex` is the layer's composite the paste landed on — captured by the caller,
// because this runs on in the background and the user is free to switch layers
// while the pin editor is open.
async function finalizeAlignment(bitmap, rect, mode, pinId, ex) {
  const undoRef = lastUndo;
  try {
    const r = await refinePlacement(bitmap, mapImage, rect, mode);
    console.log('[silksong-map] final align:', r && JSON.stringify(
      r.fail ? r : { moved: r.moved, dScale: r.dScale, startPx: r.startPx, dPx: r.dPx, inlier: r.inlier }));
    if (window.__ssmc) window.__ssmc.lastAlign = { rect, r }; // debug/testing hook
    if (!r || r.fail || lastUndo !== undoRef || undoRef === null) return;
    // apply only a real improvement that is actually visible
    const worthIt = r.startPx - r.dPx > 0.02
      && (r.moved > 0.6 || Math.abs(r.dScale) > 0.0015);
    if (!worthIt) return;
    ex.restore(undoRef.snap);
    ex.paste(bitmap, r.x, r.y, r.w, r.h);
    const entry = pinId && pins.pins.get(pinId);
    if (entry) {
      const s = r.w / rect.w;
      entry.data.x = r.x + (entry.data.x - rect.x) * s;
      entry.data.y = r.y + (entry.data.y - rect.y) * s;
      pins.syncPositions();
      persistPin(entry.data);
    }
    // a sub-pixel reference fit is the best scale measurement there is —
    // but only area screenshots share the one global zoom; a full-map
    // paste's scale says nothing about it
    if (mode === 'map') adoptScale({ ...r, refined: true, scaleMeasured: true }, bitmap);
  } catch (e) {
    console.warn('[silksong-map] final align failed:', e.message);
  } finally {
    bitmap.close?.();
  }
}

async function applyMapPlacement(bitmap, rect, marker) {
  // the layer this paste belongs to, held for the rest of the flow — the pin
  // editor is about to open and the user may well switch layers behind it
  const layerId = workLayerId();
  const explored = layers.exploredOf(layerId);
  if (rect.via === 'ocr' || rect.via === 'label') {
    // OCR/label placements align to the reference map itself — trust them,
    // pin them to the one global scale, then allow only a few-pixel nudge
    // onto already-pasted content so overlaps stitch without a visible seam.
    adoptScale(rect, bitmap);
    rect = forceGlobalScale(rect, bitmap);
    rect = explored.refineAlignment(bitmap, rect, { maxShift: 8 });
  } else {
    // shape-matched pastes lock to the first paste's scale so overlapping
    // shots line up by translation
    if (learnedScale) {
      const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
      const nw = bitmap.width * learnedScale, nh = bitmap.height * learnedScale;
      rect = { ...rect, x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh };
    }
    rect = explored.refineAlignment(bitmap, rect);
    if (!learnedScale) {
      learnedScale = rect.w / bitmap.width;
      store.putMeta('scale', learnedScale);
    }
  }
  // bring the spot into view, then fly the floating ghost onto its home rect
  // before compositing so the paste visibly lands where it belongs. Preserve
  // the ghost's on-screen spot across the recenter so it doesn't jump first.
  const held = view.ghostScreenRect();
  view.centerOn(rect.x + rect.w / 2, rect.y + rect.h / 2,
    Math.min(1, (window.innerWidth * 0.6) / rect.w));
  view.setGhostFromScreenRect(held);
  await view.flyGhostTo(rect);

  snapshotForUndo(null, null, layerId);
  explored.paste(bitmap, rect.x, rect.y, rect.w, rect.h);
  view.settleGhost();   // flash over the composite, then clears itself

  const data = {
    id: crypto.randomUUID(),
    x: rect.x + (marker ? marker.fx : 0.5) * rect.w,
    y: rect.y + (marker ? marker.fy : 0.5) * rect.h,
    layer: layerId,             // it stands on the map that just landed
    cat: 'other', note: '', done: false,
    // a picture pasted before this pin existed comes along automatically
    img: takeHeldShot(),
    created: Date.now(),
  };
  lastUndo.pinId = data.id;
  pins.add(data, { select: true, pop: true });
  pins.lastPlacedId = data.id; // don't let a paste right after placing attach to it
  persistPin(data);
  if (data.img) toast('The picture you kept earlier is on this pin.', 'ok');

  // sub-pixel polish runs in the background while the pin editor is open;
  // it re-composites (and nudges the pin) if it beats this placement, and
  // closes the bitmap when done
  finalizeAlignment(bitmap, rect, 'map', data.id, explored);

  // straight to the editor — its picture slot takes the paste, so there's no
  // separate "add a picture" step
  const edit = await openPinEditor(data, true);
  if (edit) {
    applyPinEdit(data, edit);
    pins.update(data);
    persistPin(data);
    ensureCatVisible(data.cat);
  }
  // no player marker found means the pin is only a guess at the area's centre
  // — tell them to drag it onto where they actually are
  if (!marker) {
    toast("Couldn't find your player — drag the pin onto your actual spot.",
      'error', { label: 'Got it', fn: () => {} });
  }
}

// Read the area name(s) first — reliable even when the surrounding area is
// unexplored (black). Returns a plausible rect or null (then we shape-match).
async function tryOcr(bitmap, full, scaleHint, markerBox = null) {
  let r = null;
  try {
    spinner(true, 'Reading the area name…');
    r = await ocrLocate(bitmap, { full, scaleHint, lockedScale: learnedScale, onStatus: m => spinner(true, m) });
    if (r) console.log('[silksong-map] OCR match:', r.names, r);
  } catch (e) {
    console.warn('[silksong-map] OCR unavailable:', e.message);
    return null;
  }
  if (!r || !plausible(r)) return null;

  // overlay ink (matched name labels, the player marker) is drawn ON the map,
  // not part of it — the content verifier must not demand it lands on rooms.
  // On a small cropped shot these overlays dominate the drawn strokes and,
  // uncorrected, sank a perfectly placed shot below the fill-sanity gate.
  // 'text' still aligns with the reference's own label text, so it only
  // leaves the fill check; the marker exists nowhere on the reference, so
  // its edges are noise for the position search too
  const exclude = [
    ...(r.textBoxes || []).map(b => ({ ...b, kind: 'text' })),
    ...(markerBox ? [{ ...markerBox, kind: 'marker' }] : []),
  ];

  // OCR gives identity + a rough spot, but its bounding boxes are only
  // approximate (dropped words, names cut off at the edge) — snap the
  // prediction onto the reference's room structure to get exact position
  // AND scale. In unexplored (black) areas there is nothing to snap to;
  // the raw OCR rect is the best we have then.
  try {
    const prog = f => spinner(true, `Fine-tuning the position… ${Math.round(f * 100)}%`);
    const mode = full ? 'full' : 'map';
    const spread = r.scaleSource === 'locked' && scaleTrusted ? 'narrow'
      : r.scaleSource === 'height' ? 'wide' : 'normal';
    // an unexplored (near-black) area has no room structure to snap to, so a
    // confident name is the only signal there — trust it alone; a weak lone
    // name isn't enough, fall through so shape matching gets a try
    const sparseResult = () =>
      (r.names?.length >= 2 || r.score >= 0.72) ? { ...r, ratio: 0.4 } : null;

    let snapped = await locate(bitmap, mapImage, mode, prog, { rect: r, spread, exclude });
    let usedSpread = spread;
    if (snapped && snapped.sparse) return sparseResult();
    if (!snapped) {
      // one retry. With a content-verified scale the failure is almost
      // always POSITION (an imprecise OCR anchor), so widen the search
      // window and keep the scale pinned; without a trusted scale, widen
      // the scale band instead (stale save, resolution change).
      const retry = scaleTrusted
        ? { rect: r, spread: 'narrow', wideWindow: true, exclude }
        : { rect: r, spread: 'wide', exclude };
      if (!(spread === retry.spread && !retry.wideWindow)) {
        spinner(true, scaleTrusted ? 'Searching a wider area…' : 'Searching nearby scales…');
        snapped = await locate(bitmap, mapImage, mode, prog, retry);
        usedSpread = retry.spread;
        if (snapped && snapped.sparse) return sparseResult();
      }
    }
    if (snapped) {
      console.log('[silksong-map] OCR refined:', snapped);
      return {
        ...snapped, score: Math.max(r.score, snapped.score), names: r.names,
        via: 'ocr', refined: true,
        // a narrow search only re-found the locked scale — not a measurement
        scaleMeasured: usedSpread !== 'narrow',
      };
    }
    // a name was read but nothing under it matched the reference — the name
    // match is probably wrong. Give shape matching a chance instead of
    // applying an unverified guess.
    console.log('[silksong-map] OCR unverified, falling through:', r.names);
    return null;
  } catch (e) {
    console.warn('[silksong-map] OCR refine failed:', e.message);
  }
  return r;
}

// Keep the single global scale in sync. Content-verified placements (room
// structure matched against the reference) each contribute a sample and the
// global scale is their median — individual refinements jitter by ~1% and
// the median keeps every future paste locked to one consistent zoom. A raw
// OCR guess only seeds the scale while nothing better is known.
function adoptScale(rect, bitmap) {
  const verified = rect.refined || (rect.via === 'label' && !rect.unverified);
  if (verified) {
    // only genuine measurements feed the median — a narrow re-find of the
    // locked scale carries no new information
    const measured = rect.via === 'label' || rect.scaleMeasured !== false;
    if (measured || !scaleSamples.length) {
      scaleSamples.push(rect.w / bitmap.width);
      if (scaleSamples.length > 9) scaleSamples.shift();
      const s = [...scaleSamples].sort((a, b) => a - b);
      learnedScale = s[s.length >> 1];
      store.putMeta('scale', learnedScale);
      store.putMeta('scaleSamples', scaleSamples);
    }
    scaleTrusted = true;
    store.putMeta('scaleTrusted', true);
  } else if (rect.via === 'ocr' && rect.establishScale && !learnedScale) {
    learnedScale = rect.establishScale;
    scaleTrusted = false;
    store.putMeta('scale', learnedScale);
    store.putMeta('scaleTrusted', false);
  }
}

// Every screenshot is taken at the same in-game zoom, so once the global
// scale is trusted there is exactly ONE correct scale. Forcing it (about the
// placement's centre) makes overlapping pastes differ by translation only,
// which the stitch nudge then closes seamlessly.
function forceGlobalScale(rect, bitmap) {
  if (!(scaleTrusted && learnedScale)) return rect;
  const k = rect.w / bitmap.width;
  if (Math.abs(k / learnedScale - 1) >= 0.025) return rect; // too far off — keep measured
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  const nw = bitmap.width * learnedScale, nh = bitmap.height * learnedScale;
  return { ...rect, x: cx - nw / 2, y: cy - nh / 2, w: nw, h: nh };
}

async function handleMapScreenshot(blob) {
  const bitmap = await mapBitmap(blob);
  const marker = detectPlayerMarker(bitmap);
  const markerScale = marker ? MARKER_MAP_HEIGHT / marker.h : null;

  showPasteGhost(bitmap); // float it on the map while we work out where it goes

  let rect = await tryOcr(bitmap, false, markerScale, marker && marker.box);

  if (!rect) {
    // fall back to shape matching. Every screenshot is at the same in-game
    // zoom, so once the first paste has fixed the scale, lock ALL later pastes
    // to that exact scale; before that, seed it from the player marker.
    spinner(true, 'Locating screenshot on the map…');
    const hint = learnedScale
      ? { k: learnedScale, tight: true }
      : (marker ? { k: MARKER_MAP_HEIGHT / marker.h, tight: true } : null);
    try {
      const prog = f => spinner(true, `Locating screenshot on the map… ${Math.round(f * 100)}%`);
      rect = await locate(bitmap, mapImage, 'map', prog, hint);
      if (hint && !(certain(rect) || rect?.via === 'label')) {
        spinner(true, 'Double-checking across all scales…');
        const wide = await locate(bitmap, mapImage, 'map', prog, null);
        if (wide && (!rect || wide.via === 'label' || wide.ratio < rect.ratio)) rect = wide;
      }
    } catch (err) {
      console.error(err);
      toast('Locating failed: ' + err.message, 'error');
    }
  }

  // a shape match whose scale disagrees with the established global scale
  // (all screenshots share one zoom) or with the player marker's size is
  // suspect — treat it as a non-match. Without this, a cold start with a
  // junk first match can seed a poisoned scale that breaks every paste.
  if (rect && !rect.via) {
    const k = rect.w / bitmap.width;
    const offLearned = learnedScale && Math.abs(k / learnedScale - 1) > 0.08;
    const offMarker = markerScale && Math.abs(k / markerScale - 1) > 0.15;
    if (offLearned || offMarker) rect = { ...rect, ratio: Math.max(rect.ratio ?? 1, 0.9) };
  }

  spinner(false);
  dockSpinner(false);
  console.log('[silksong-map] map locate:', rect, 'marker:', marker);

  if (!certain(rect)) {
    await view.rejectGhost();
    bitmap.close?.();
    updateEmptyHint(); // nothing landed — bring the prompt back if still blank
    toast("Couldn't place this screenshot confidently — nothing was revealed. Try one that clearly shows the area name, or a bit more of the map.", 'error');
    return;
  }

  // applyMapPlacement flies the ghost into place, composites, then closes the
  // bitmap once the fly is done
  await applyMapPlacement(bitmap, rect, marker);
}

// a paste while a pin is awaiting its screenshot attaches directly — no dialog
async function attachToAwaiting(blob) {
  const entry = pins.pins.get(pins.attachTarget());
  if (!entry) return;
  entry.data.img = blob;
  pins.update(entry.data);
  persistPin(entry.data);
  pins.setAwaiting(null);
  closeDialog('#dlg-await');
  // let the screenshot fly into the pin before anything else pops up
  await flyImageToPin(blob, entry);
  if (newPinPending && newPinPending.id === entry.data.id) {
    newPinPending = null;
    const edit = await openPinEditor(entry.data, true);
    if (edit) {
      applyPinEdit(entry.data, edit);
      pins.update(entry.data);
      persistPin(entry.data);
    }
    toast('Pin complete — hover it to see the area.', 'ok');
  } else {
    toast('Screenshot attached — hover the pin to see it.', 'ok');
  }
}

// Esc skips the "waiting for area screenshot" step
function skipAwaitingEnv() {
  const wasNew = newPinPending;
  pins.setAwaiting(null);
  closeDialog('#dlg-await');
  if (wasNew) {
    newPinPending = null;
    openPinEditor(wasNew, true).then(edit => {
      if (!edit) return;
      applyPinEdit(wasNew, edit);
      pins.update(wasNew);
      persistPin(wasNew);
    });
  }
}

async function handleEnvScreenshot(blob) {
  const targetId = pins.attachTarget();
  const entry = targetId && pins.pins.get(targetId);
  if (!entry) {
    toast('No pin selected — click a pin (or its 📷 button) first.', 'error');
    return;
  }
  entry.data.img = blob;
  pins.update(entry.data);
  persistPin(entry.data);
  pins.setAwaiting(null);
  flyImageToPin(blob, entry);
  toast('Screenshot attached — hover the pin to see it.', 'ok');
}

async function handleFullMap(blob) {
  const bitmap = await mapBitmap(blob);
  const marker = detectPlayerMarker(bitmap);
  const markerScale = marker ? MARKER_MAP_HEIGHT / marker.h : null;

  showPasteGhost(bitmap);

  // read area names first — a big zoomed-out map has several, which pins the
  // scale from the distances between them (no per-paste drift)
  let rect = await tryOcr(bitmap, true, markerScale, marker && marker.box);

  if (!rect) {
    spinner(true, 'Aligning your map…');
    const hint = marker ? { k: MARKER_MAP_HEIGHT / marker.h, tight: true } : null;
    try {
      const prog = f => spinner(true, `Aligning your map… ${Math.round(f * 100)}%`);
      rect = await locate(bitmap, mapImage, 'full', prog, hint);
      if (!plausible(rect) && hint) {
        const wide = await locate(bitmap, mapImage, 'full', prog, null);
        if (wide && (!rect || wide.ratio < rect.ratio)) rect = wide;
      }
    } catch (err) {
      console.error(err);
      toast('Aligning failed: ' + err.message, 'error');
    }
  }

  spinner(false);
  dockSpinner(false);
  console.log('[silksong-map] full locate:', rect);

  if (!certain(rect)) {
    await view.rejectGhost();
    bitmap.close?.();
    updateEmptyHint(); // nothing landed — bring the prompt back if still blank
    toast("Couldn't align this map confidently — nothing was changed. Make sure an area name is visible, or zoom out a little more.", 'error');
    return;
  }

  // the layer it lands on, held past the awaits below
  const targetLayer = workLayerId();
  const target = layers.exploredOf(targetLayer);
  if (rect.via === 'ocr' || rect.via === 'label') {
    // reference-aligned — trust it, pin to the global scale, then a tiny
    // stitch nudge onto what's already pasted
    adoptScale(rect, bitmap);
    rect = forceGlobalScale(rect, bitmap);
    rect = target.refineAlignment(bitmap, rect, { maxShift: 8 });
  } else {
    rect = target.refineAlignment(bitmap, rect);
  }
  // frame the update by how much it actually covers — a partial map zooms to
  // its region, a whole-world screenshot zooms right out
  const held = view.ghostScreenRect();
  view.centerOn(rect.x + rect.w / 2, rect.y + rect.h / 2, fitRectScale(rect));
  view.setGhostFromScreenRect(held);
  await view.flyGhostTo(rect);
  snapshotForUndo(null, null, targetLayer);
  target.paste(bitmap, rect.x, rect.y, rect.w, rect.h);
  view.settleGhost();
  finalizeAlignment(bitmap, rect, 'full', null, target); // background; closes the bitmap
  toast('Map updated with everything you have explored.', 'ok', { label: 'Undo', fn: undoLast });
}

// ------------------------------------------- hand-placed pastes (custom games)

// Icons for the floating align toolbar — a compact icon-forward set, so the
// controls read at a glance without a wall of instructions.
const TOOL_SVG = {
  diff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="12" height="12" rx="1.5"/><rect x="8.5" y="8.5" width="12" height="12" rx="1.5" fill="currentColor" fill-opacity=".22"/></svg>',
  align: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>',
  // a double-headed diagonal — "auto-align may change the size too"
  scale: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20L20 4"/><path d="M14 4h6v6"/><path d="M10 20H4v-6"/></svg>',
  // the two sides of the align button — shrink it, or grow it
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M6 13l6 6 6-6"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>',
  // a camera — "this is a picture of the place"
  picture: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
};

// The floating align toolbar. `groups` is an array of button groups (thin
// dividers between them); each button is { icon?, label?, title?, primary?,
// danger?, size?, id?, fn }. It hovers just above the screenshot being placed
// and is repositioned whenever the placement or the view moves.
function showPlaceTools(groups) {
  const tools = $('#place-tools');
  tools.innerHTML = '';
  groups.forEach((group, gi) => {
    if (gi) { const sep = document.createElement('span'); sep.className = 'pt-sep'; tools.appendChild(sep); }
    const g = document.createElement('div');
    g.className = 'pt-group';
    for (const a of group) {
      if (a.size) {
        const s = document.createElement('span');
        s.className = 'pt-size'; s.id = 'place-size';
        g.appendChild(s);
        continue;
      }
      // a plain read-out, not a control (which layer this is landing on)
      if (a.note) {
        const s = document.createElement('span');
        s.className = 'pt-note' + (a.warn ? ' warn' : '');
        if (a.title) s.title = a.title;
        s.innerHTML = a.note;
        g.appendChild(s);
        continue;
      }
      // A split button: one action with a side to either hand of it. They are
      // drawn joined, because they ARE one thing — the sides only say which
      // way to lean. `merged` drops the dividers and fades the sides, so when
      // they have nothing to offer the whole control reads as the single
      // button it then behaves as.
      if (a.split) {
        const wrap = document.createElement('div');
        wrap.className = 'pt-split' + (a.merged ? ' merged' : '');
        if (a.id) wrap.id = a.id;
        const part = (spec, cls) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = cls;
          if (spec.title) b.title = spec.title;
          b.innerHTML = (spec.icon || '') + (spec.label ? `<span>${spec.label}</span>` : '');
          b.addEventListener('click', spec.fn);
          return b;
        };
        wrap.appendChild(part(a.left, 'pt-split-side'));
        wrap.appendChild(part(a.main, 'pt-split-main'));
        wrap.appendChild(part(a.right, 'pt-split-side'));
        // A setting that belongs to this button but isn't wanted often enough
        // to spend toolbar width on: rest on the button for a moment and it
        // appears. It hangs off the button in the DOM as well as on screen, so
        // reaching for it never counts as leaving the button.
        if (a.panel) {
          const pop = document.createElement('div');
          pop.className = 'pt-pop';
          pop.appendChild(a.panel());
          wrap.appendChild(pop);
          let timer = null;
          wrap.addEventListener('pointerenter', () => {
            clearTimeout(timer);
            timer = setTimeout(() => wrap.classList.add('pop-open'), 900);
          });
          wrap.addEventListener('pointerleave', () => {
            clearTimeout(timer);
            wrap.classList.remove('pop-open');
          });
        }
        g.appendChild(wrap);
        continue;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pt-btn'
        + (a.primary ? ' primary' : '') + (a.danger ? ' danger' : '')
        + (a.active ? ' active' : '')
        + (a.icon && !a.label ? ' icon' : '');
      if (a.id) b.id = a.id;
      if (a.title) b.title = a.title;
      b.innerHTML = (a.icon || '') + (a.label ? `<span>${a.label}</span>` : '');
      b.addEventListener('click', a.fn);
      g.appendChild(b);
    }
    tools.appendChild(g);
  });
  tools.classList.remove('hidden');
  document.body.classList.add('placing-paste'); // clears the bottom paste pill
  // while you're positioning something, the top action buttons (Add pin,
  // Lasso) don't apply and would just clutter the view above the screenshot
  document.body.classList.add('moving');
  positionPlaceTools();
}

function hidePlaceTools() {
  $('#place-tools').classList.add('hidden');
  document.body.classList.remove('placing-paste');
  document.body.classList.remove('moving');
}

// keep the toolbar hovering just above the top edge of the screenshot, moving
// with it as it's dragged, resized or the map is panned. Clamped to stay on
// screen and clear of the app toolbar.
function positionPlaceTools() {
  const tools = $('#place-tools');
  if (tools.classList.contains('hidden')) return;
  const r = view.placementRect();
  if (!r) return;
  const top = view.mapToScreen(r.x + r.w / 2, r.y);
  const tw = tools.offsetWidth, th = tools.offsetHeight, margin = 10, gap = 14, minTop = 54;
  let x = top.x - tw / 2;
  x = Math.max(margin, Math.min(window.innerWidth - tw - margin, x));
  let y = top.y - gap - th;
  if (y < minTop) y = minTop; // never above the app toolbar
  tools.style.left = x + 'px';
  tools.style.top = y + 'px';
}

// The step bar at the bottom of the map — now only the "click your player"
// step (Step 2). Aligning the screenshot uses the floating toolbar above.
function showPlaceBar(step, msgHtml, actions) {
  $('#place-step').textContent = step;
  $('#place-msg').innerHTML = msgHtml;
  const wrap = $('#place-actions');
  wrap.innerHTML = '';
  for (const a of actions) {
    if (a.el) { wrap.appendChild(a.el); continue; }
    const b = document.createElement('button');
    b.className = 'btn' + (a.primary ? ' primary' : '') + (a.icon ? ' icon' : '');
    b.textContent = a.label;
    if (a.title) b.title = a.title;
    b.addEventListener('click', a.fn);
    wrap.appendChild(b);
  }
  $('#place-bar').classList.remove('hidden');
  document.body.classList.add('placing-paste'); // clears the bottom paste pill
}
function hidePlaceBar() {
  $('#place-bar').classList.add('hidden');
  document.body.classList.remove('placing-paste');
}

// rebuilds the floating toolbar for whatever is being positioned right now,
// or null when nothing is — the Resize toggle changes which buttons exist
let rebuildPlaceTools = null;

// live size readout while the screenshot is being sized (MapView calls this)
let placeBaseWidth = 0;
let placementMoveCb = null;   // set per session: the lasso carries pins along
function updatePlaceSize(rect) {
  const el = document.getElementById('place-size');
  if (el && rect && placeBaseWidth) el.textContent = Math.round(rect.w / placeBaseWidth * 100) + '%';
}

// Position something on the map by hand — a pasted screenshot, or a piece of
// the map lifted out with the lasso. Resolves with the chosen map rect, or
// null if it was cancelled. `mask` makes an irregular piece grabbable only by
// its own shape; `onMove` is called on every change (the lasso carries the
// pins along with it).
// `asPicture`, for a pasted screenshot: offers "Picture" — it isn't map at all
// but a picture of the place. Called just before the placement is dropped.
let endPlacement = null;   // ends the placement in progress from outside: endPlacement(false)
function positionPaste(bitmap, rect, {
  undoBase = null, mask = null, onMove = null, okLabel = 'Place it',
  resizable = true, aids = !work().isBlank(), deletable = false, deleteLabel = 'Delete',
  noPin = false, asPicture = null,
} = {}) {
  return new Promise(resolve => {
    placeBaseWidth = bitmap.width;
    placementMoveCb = onMove;
    // no pin cards popping open while you're dragging a screenshot over them
    const hoverWas = pins.suppressHover;
    pins.suppressHover = true;
    // `exact` rides along: a rect the aligner measured to a fraction of a
    // pixel keeps that fraction through the confirm step, and any nudge or
    // drag clears it (see MapView)
    view.setPlacement({ img: bitmap, x: rect.x, y: rect.y, w: rect.w, mask, exact: !!rect.exact });

    // Ctrl+Z steps back through where the screenshot has been: each drag,
    // nudge, resize or auto-align records where it was first. When the paste
    // was lined up automatically, the spot it actually landed on is the
    // bottom of the stack — so an unwanted auto-align is one undo away.
    const history = undoBase ? [undoBase] : [];
    let lastKind = null, lastAt = 0;
    view.onPlacementEdit = (kind, at) => {
      const now = performance.now();
      // a scroll-resize fires per wheel tick — that's one gesture, one step
      if (kind === 'resize' && lastKind === 'resize' && now - lastAt < 500) { lastAt = now; return; }
      history.push(at);
      if (history.length > 60) history.shift();
      lastKind = kind; lastAt = now;
    };
    const undoMove = () => {
      if (!history.length) { toast('Nothing to undo — it hasn’t moved yet.'); return; }
      view.setPlacementRect(history.pop(), { record: false });
      lastKind = null;
    };

    const finish = ok => {
      document.removeEventListener('keydown', onKey, true);
      if (endPlacement === finish) endPlacement = null;
      view.onPlacementEdit = null;
      placementMoveCb = null;
      rebuildPlaceTools = null;
      pins.suppressHover = hoverWas;
      const r = view.placementRect();
      view.setPlacement(null);
      hidePlaceTools();
      if (ok === 'delete') { resolve('delete'); return; }
      // placed, but the "where are you?" step is not wanted — the flag rides
      // on the rect, which is what the caller already carries around
      if (ok === 'nopin') { if (r) r.noPin = true; resolve(r); return; }
      resolve(ok ? r : null);
    };

    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); return; }
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finish(true); return; }
      // while a screenshot is being placed, undo means "put it back where it
      // was", not "undo the previous paste"
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault(); e.stopPropagation();
        undoMove();
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      const nudge = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      // one map pixel per press, on the map's own pixel grid — the finest
      // step that can actually land the screenshot exactly
      if (nudge) { e.preventDefault(); view.nudgePlacement(nudge[0], nudge[1]); return; }
      else if (e.key === 'd' || e.key === 'D') { e.preventDefault(); $('#pt-diff')?.click(); }
      else if (deletable && (e.key === 'Delete')) { e.preventDefault(); e.stopPropagation(); finish('delete'); }
    };
    document.addEventListener('keydown', onKey, true);
    endPlacement = finish;

    // groups: [size readout] · [align aids] · [confirm], each shown when useful.
    // Rebuilt rather than restyled when the Resize toggle flips, because the
    // two direction buttons only exist while resizing is allowed.
    const buildGroups = () => {
      const groups = [];
      // Which layer this is going onto. It was fixed when the paste started, so
      // say so — and say it loudly once you've brought a different one to the
      // front, which is the one moment you could reasonably expect otherwise.
      if (layers.count > 1) {
        const dest = layers.find(workLayerId());
        const elsewhere = workLayerId() !== layers.currentId;
        groups.push([{
          note: `Onto <b>${escapeHtml(dest ? dest.name : 'this layer')}</b>`,
          warn: elsewhere,
          title: elsewhere
            ? `This lands on “${dest.name}” — the layer you pasted it on. Switching layers only changes what you can see.`
            : 'The layer this lands on',
        }]);
      }
      // Resizing is done by dragging the screenshot's corners; this is just
      // the live percentage so you can see how big it's getting.
      if (resizable) groups.push([{ size: true }]);
      // the alignment aids need something already on the map to align to
      if (aids) {
        const aidGroup = [
          { id: 'pt-diff', icon: TOOL_SVG.diff, label: 'Difference', active: !!view.placement?.diff,
            title: 'Compare against the map underneath — nudge until the overlap goes black (D)',
            fn: () => $('#pt-diff').classList.toggle('active', view.togglePlacementDiff()) },
          // Auto-align with a side to each hand: shrink on the left, grow on
          // the right, drawn joined because they are one function. Naming the
          // direction is worth doing whenever you can see which way the size
          // is wrong — it halves the sizes to search and rules out every
          // answer that goes the wrong way.
          //
          // With Resize off the sides have no direction to offer, so the three
          // merge into a plain Auto-align button — but they stay the same size
          // and stay pressable, and press the plain align. A control that
          // moves under the cursor, or has dead corners, is worse than one
          // that quietly does the obvious thing.
          (() => {
            const canDirect = resizable && alignCanScale;
            const plain = 'Snap it onto the screenshots already on the map';
            const side = (icon, aimed) => ({
              icon,
              title: canDirect ? aimed : `${plain} — turn on Resize to aim it smaller or bigger`,
              fn: () => runAutoAlign(canDirect ? (icon === TOOL_SVG.down ? -1 : 1) : 0),
            });
            return {
              split: true, id: 'pt-align', merged: !canDirect,
              left: side(TOOL_SVG.down,
                'Auto-align, trying smaller sizes only — for a screenshot that is too big'),
              main: { icon: TOOL_SVG.align, label: 'Auto-align', title: plain, fn: () => runAutoAlign(0) },
              right: side(TOOL_SVG.up,
                'Auto-align, trying bigger sizes only — for a screenshot that is too small'),
              panel: buildMatchBar,
            };
          })(),
        ];
        // Only worth offering on something that can be resized at all. Sticky
        // per game: whether the map zoom can change is a fact about the game,
        // not about this one paste.
        if (resizable) {
          aidGroup.push({
            id: 'pt-scale', icon: TOOL_SVG.scale, active: alignCanScale,
            title: 'Let auto-align resize it too — slower, for games whose map zoom can change. '
              + 'Leave off when every screenshot is at the same zoom.',
            fn: () => setAlignCanScale(!alignCanScale),
          });
        }
        groups.push(aidGroup);
      }
      const confirm = [
        { id: 'pt-place', icon: TOOL_SVG.check, label: okLabel, primary: true, fn: () => finish(true) },
      ];
      // The same button minus the pin, for a screenshot that is only more map:
      // no player in it, nothing to mark. Otherwise every such paste ends in
      // skipping a step you were never going to use.
      if (noPin) confirm.push({
        id: 'pt-place-nopin', icon: TOOL_SVG.check, label: 'No pin', primary: true,
        title: 'Place it and stop there — no pin, no “click your player” step',
        fn: () => finish('nopin'),
      });
      // Not map at all: it was the picture of the place. With a picture
      // already waiting, that one was the map — so it is the swap.
      if (asPicture) confirm.push({
        id: 'pt-picture', icon: TOOL_SVG.picture, label: heldShot ? 'Swap' : 'Picture',
        title: heldShot
          ? 'Wrong way round: this is the picture of the place, and the picture waiting for its pin is the map'
          : 'This isn’t the map — it’s a picture of the place. Keep it for the next pin instead',
        fn: () => { asPicture(); finish(false); },
      });
      if (deletable) confirm.push({ icon: TOOL_SVG.trash, label: deleteLabel, danger: true,
        title: `${deleteLabel} (Del)`, fn: () => finish('delete') });
      confirm.push({ icon: TOOL_SVG.x, danger: true, title: 'Cancel (Esc)', fn: () => finish(false) });
      groups.push(confirm);
      return groups;
    };

    rebuildPlaceTools = () => showPlaceTools(buildGroups());
    rebuildPlaceTools();
    updatePlaceSize(view.placementRect());
  });
}

// ------------------------------------------------- move a part of the map

// is (x, y) inside the lasso loop? (ray casting, so concave loops work)
function pointInPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x, yi = pts[i].y, xj = pts[j].x, yj = pts[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Draw a loop around part of the map and move the whole thing — the pasted
// screenshots inside the loop AND the pins standing on them. Two areas of a
// game that turn out to connect (or a chunk that went down in the wrong
// place) need the map to be rearrangeable, not just addable-to.
async function startRegionMove() {
  if (view.placement || view.lasso) return;
  if (explored.isBlank() && !pins.pins.size) { toast('Nothing on the map to move yet.'); return; }
  if (placing) stopPlacing();   // can't be dropping a pin and lassoing at once

  const btn = $('#btn-region');
  btn.classList.add('active');
  // the piece comes out of the layer you're on and goes back into it, however
  // the layer bar is used while it's in the air
  beginWork();
  try {
    pins.suppressHover = true;
    document.body.classList.add('lasso-mode');
    showPlaceBar('Lasso', 'Loop around the map or pins you want to move — then drag, or delete.',
      [{ label: 'Cancel', fn: () => view.cancelLasso() }]);
    const pts = await view.captureLasso();
    document.body.classList.remove('lasso-mode');
    pins.suppressHover = false;
    hidePlaceBar();
    if (!pts) return;

    // Pins standing inside the loop always come along — but a persistent pin
    // isn't standing on the map at all, so the lasso never picks one up, and
    // neither are the pins belonging to another layer: the loop is drawn on
    // one map and moves that map, not the floor showing faintly through it.
    const here = work();
    const riding = [...pins.pins.values()]
      .filter(e => !e.data.fixed && pinLayer(e.data) === workLayerId()
        && pointInPolygon(e.data.x, e.data.y, pts));

    // cut whatever map content is inside out of the composite; coverage tells
    // us whether there was any (a loop around only pins leaves it near zero)
    const before = here.snapshot();
    const lift = here.liftRegion(pts);
    if (lift.coverage > 0.002) {
      await moveOrDeleteRegion(before, lift, riding);
    } else {
      here.restore(before); // the empty cut leaves nothing behind
      if (!riding.length) { toast('Nothing inside that loop — draw around some map or a few pins.'); return; }
      await moveOrDeletePins(before, riding);
    }
  } finally {
    endWork();
    btn.classList.remove('active');
    pins.suppressHover = false;
    document.body.classList.remove('lasso-mode');
  }
}

// remove the pins that were in the selection (undoable via lastUndo.deletedPins)
function deleteRidingPins(riding) {
  for (const e of riding) { pins.remove(e.data.id); store.deletePin(e.data.id); }
}

// record one undoable step: the composite before + what happened to the pins
function finishRegionUndo(before, { pinMoves = null, deletedPins = null } = {}) {
  snapshotForUndo(null, before);
  if (pinMoves) lastUndo.pinMoves = pinMoves;
  if (deletedPins) lastUndo.deletedPins = deletedPins;
}

// a lassoed piece of map (plus any pins on it): drag it somewhere, or delete it
async function moveOrDeleteRegion(before, lift, riding) {
  const home = riding.map(e => ({ id: e.data.id, x: e.data.x, y: e.data.y }));
  const rect0 = { ...lift.rect };
  const carryPins = rect => {
    const k = rect.w / rect0.w;
    riding.forEach((e, i) => {
      e.data.x = rect.x + (home[i].x - rect0.x) * k;
      e.data.y = rect.y + (home[i].y - rect0.y) * k;
    });
    pins.syncPositions();
  };
  const n = riding.length;
  if (n) toast(`${n} pin${n > 1 ? 's' : ''} in the selection.`);
  const res = await positionPaste(lift.canvas, lift.rect, {
    mask: lift.mask, onMove: carryPins, okLabel: 'Put it here', deletable: true,
  });

  if (res === 'delete') {
    // keep the hole the lift left; drop the pins that were on it
    deleteRidingPins(riding);
    finishRegionUndo(before, { deletedPins: riding.map(e => ({ ...e.data })) });
    toast(n ? `Deleted this part and ${n} pin${n > 1 ? 's' : ''}.` : 'Deleted this part of the map.',
      'ok', { label: 'Undo', fn: undoLast });
    return;
  }
  if (!res) { work().restore(before); carryPins(rect0); toast('Left where it was.'); return; }
  // whole pixels, so the piece goes back down exactly as it was lifted
  const at = { ...res, x: Math.round(res.x), y: Math.round(res.y) };
  // it can be dropped past any edge, so make room — and bring everything this
  // step still refers to along with the shift: where the piece goes, where it
  // came from, and the undo state, which predates the growth
  const shift = await ensureRoom(at);
  if (shift.dx || shift.dy) {
    at.x += shift.dx; at.y += shift.dy;
    rect0.x += shift.dx; rect0.y += shift.dy;
    for (const h of home) { h.x += shift.dx; h.y += shift.dy; }
    before = work().shiftSnapshot(before, shift.dx, shift.dy);
  }
  work().stamp(lift.canvas, at.x, at.y, at.w, at.h);
  carryPins(at);
  for (const e of riding) persistPin(e.data);
  finishRegionUndo(before, { pinMoves: home });
  toast(n ? `Moved, with ${n} pin${n > 1 ? 's' : ''}.` : 'Moved.', 'ok', { label: 'Undo', fn: undoLast });
}

// a loop around only pins: move just those pins, or delete them. There's no
// map to lift, so a light ghost of the pins is what you drag.
async function moveOrDeletePins(before, riding) {
  const home = riding.map(e => ({ id: e.data.id, x: e.data.x, y: e.data.y }));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of riding) {
    x0 = Math.min(x0, e.data.x); y0 = Math.min(y0, e.data.y);
    x1 = Math.max(x1, e.data.x); y1 = Math.max(y1, e.data.y);
  }
  const pad = 46;
  const rect0 = { x: x0 - pad, y: y0 - pad, w: (x1 - x0) + 2 * pad, h: (y1 - y0) + 2 * pad };
  const ghost = renderPinsGhost(riding, rect0);
  const carryPins = rect => {
    const k = rect.w / rect0.w;
    riding.forEach((e, i) => {
      e.data.x = rect.x + (home[i].x - rect0.x) * k;
      e.data.y = rect.y + (home[i].y - rect0.y) * k;
    });
    pins.syncPositions();
  };
  const n = riding.length;
  toast(`Moving ${n} pin${n > 1 ? 's' : ''}.`);
  const res = await positionPaste(ghost, rect0, {
    onMove: carryPins, okLabel: 'Move here', deletable: true, deleteLabel: 'Delete pins',
    resizable: false, aids: false,
  });

  if (res === 'delete') {
    deleteRidingPins(riding);
    finishRegionUndo(before, { deletedPins: riding.map(e => ({ ...e.data })) });
    toast(`Deleted ${n} pin${n > 1 ? 's' : ''}.`, 'ok', { label: 'Undo', fn: undoLast });
    return;
  }
  if (!res) { carryPins(rect0); toast('Pins left where they were.'); return; }
  carryPins({ ...res });
  for (const e of riding) persistPin(e.data);
  finishRegionUndo(before, { pinMoves: home });
  toast(`Moved ${n} pin${n > 1 ? 's' : ''}.`, 'ok', { label: 'Undo', fn: undoLast });
}

// a draggable stand-in for a pins-only selection: a faint framed panel with
// each pin drawn as its coloured, icon'd marker at its relative spot
function renderPinsGhost(riding, rect) {
  const S = 2; // render at 2× map px so the icons stay crisp when scaled up
  const W = Math.max(1, Math.round(rect.w * S)), H = Math.max(1, Math.round(rect.h * S));
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const rr = (x, y, w, h, r) => {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
    else ctx.rect(x, y, w, h);
  };
  ctx.fillStyle = 'rgba(224,195,126,.10)';
  rr(1, 1, W - 2, H - 2, 10 * S); ctx.fill();
  for (const e of riding) {
    const cat = catById(e.data.cat);
    const px = (e.data.x - rect.x) * S, py = (e.data.y - rect.y) * S, r = 13 * S;
    ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = cat.color || '#9e2b25'; ctx.globalAlpha = .92; ctx.fill(); ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5 * S; ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.stroke();
    ctx.font = `${15 * S}px serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(cat.icon || '📌', px, py + S);
  }
  return c;
}

// Is an alignment good enough to act on? `cover` — of the map that was under
// the screenshot, how much of it agreed — is the deciding signal.
//
// Calibrated on REAL pairs of screenshots placed at offsets taken from the
// Silksong reference matcher, which is the honest test: two separate captures
// of the same ground agree far less than a synthetic crop of one image does,
// and an earlier bar set on synthetic data (0.75) rejected genuinely correct
// alignments at 0.73. Correct fits across those pairs run 0.73-0.87 — down to
// 16% overlap, where the rest of the screenshot is newly explored ground with
// nothing to match against — while wrong answers sat at 0.14-0.25 (0.585 for
// one pathological sliver). 0.64 cleared both sides.
//
// Now 0.50, deliberately below that. Those numbers came from Silksong, where
// the reference matcher supplies the offsets; hand-placed pastes in a custom
// game are a harder case that the calibration never saw, and it was refusing
// alignments that were visibly right. The cost is real and known: the one
// pathological sliver that scored 0.585 would now be let through. That is the
// trade — a wrong answer costs a single Ctrl+Z, a refusal costs the whole
// point of the button.
//
// The raw overlap score can't make this call on its own — it falls with the
// overlap AREA, so a correct fit that mostly covers new ground scores no
// better than junk. It stays on as one of two ways past the floor, guarding
// against "four pixels matched perfectly"; `evidence` — was there simply
// enough existing map under this to judge at all — is the other, and it does
// the same job without caring how much brand-new ground the screenshot
// brought with it. Either is enough, so a screenshot showing far more of the
// map than the canvas has yet is no longer turned away for that alone.
//
// One bar for both the button and the move tried on paste. A stricter bar for
// the automatic one sounds prudent and isn't: correct fits on real pairs sit
// close enough to it that the extra margin mostly rejects good alignments,
// while a wrong one costs a single Ctrl+Z (and near-ties already keep the
// placement the user made).
// The one place the bar is written down — the refusal message quotes it, and a
// message that disagrees with the check is worse than no message. Adjustable
// (the slider behind the Auto-align button) and remembered per game, because
// how much of a screenshot overlaps what is already down is a fact about the
// game's map, not a universal one: 50% suits most, a map of long thin
// corridors wants less, a dense one can afford more.
const ALIGN_MIN_COVER_DEFAULT = 0.5;
let alignMinCover = ALIGN_MIN_COVER_DEFAULT;

function setAlignMinCover(v) {
  alignMinCover = Math.min(0.95, Math.max(0.2, v));
  store.putMeta('alignMinCover', alignMinCover);
}

// The slider that hides behind the Auto-align button. Says what the number
// means in both directions, because "50%" on its own tells you nothing about
// which way to move it when a placement you know is right keeps being refused.
function buildMatchBar() {
  const box = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'pt-pop-title';
  title.textContent = 'Accept a fit that matches';

  const row = document.createElement('div');
  row.className = 'pt-pop-row';
  const input = document.createElement('input');
  input.type = 'range';
  input.min = '20'; input.max = '95'; input.step = '5';
  input.value = String(Math.round(alignMinCover * 100));
  input.setAttribute('aria-label', 'Match threshold');
  const val = document.createElement('span');
  val.className = 'pt-pop-val';
  const show = () => { val.textContent = input.value + '%'; };
  show();
  input.addEventListener('input', () => { show(); setAlignMinCover(input.value / 100); });
  row.append(input, val);

  const hint = document.createElement('div');
  hint.className = 'pt-pop-hint';
  hint.textContent = 'of the map under it. Lower it when placements you know are '
    + 'right get refused; raise it if it snaps to the wrong spot.';

  box.append(title, row, hint);
  return box;
}

// `sharp` is the guard against agreeing by accident: how much worse the fit
// gets a stride away. A real screenshot's lines stop meeting the moment it is
// moved, so the difference jumps; a photo of a room is a wash of texture that
// covers whatever is under it wherever it lands, so moving it changes nothing.
// Every other measure asks how GOOD the fit is, and answers well for both.
const ALIGN_MIN_SHARP = 0.15;

function alignAccepted(r) {
  return !!r && r.cover >= alignMinCover && (r.sharp ?? 1) >= ALIGN_MIN_SHARP
    && (r.score >= 0.03 || r.evidence >= 0.5);
}

// Every search goes through here, so it is told the bar it will be judged by
// and can skip polishing an answer that is going to be turned away anyway.
function alignOnto(onto, img, rect, opts = {}) {
  return onto.autoAlign(img, rect, { ...opts, minCover: alignMinCover });
}

// Why it refused, in words. A bare "couldn't line it up" leaves you guessing
// between "move it closer", "there is nothing here to match" and "it looked
// but disagreed" — which are three different things to do next, and the
// numbers already know which one it was.
function alignRefusal(r) {
  if (!r) return 'there is nothing on the map near it to compare against';
  const pct = n => Math.round(n * 100) + '%';
  if (r.cover < alignMinCover) {
    return `the closest fit only matched ${pct(r.cover)} of the map underneath `
      + `(it wants ${pct(alignMinCover)}), so it is probably not the right spot`;
  }
  if ((r.sharp ?? 1) < ALIGN_MIN_SHARP) {
    return 'it fits that spot no better than the ones beside it — this looks '
      + 'like a picture rather than a screenshot of the map, so there is '
      + 'nothing in it to line up';
  }
  return `there was too little map under it to be sure — ${pct(r.evidence)} `
    + 'of the overlap it wants, and too small a share of the screenshot to judge by';
}

// May auto-align change the SIZE as well as the position? Off by default:
// most games have one map zoom, so every screenshot is already the right size
// and searching sizes only costs time and invites a wrong answer. Games whose
// map can be zoomed need it, so it's a per-game switch (the Resize toggle).
// While it is off the align button's two sides have nothing to offer and the
// control merges into one plain button.
let alignCanScale = false;

// Sizes to try, as multiples of the size you set: half to double, in even
// geometric steps. Wide on purpose — a game that lets you change the map
// zoom changes it in big steps, so "a bit off" is the wrong assumption — and
// coarse on purpose, since autoAlign probes these cheaply and then settles
// the winner's size finely. Centred on 1 so leaving the size alone stays the
// natural answer.
const ALIGN_SCALES = [0.5, 0.58, 0.67, 0.77, 0.88, 1, 1.15, 1.32, 1.52, 1.74, 2];

// One-sided ladders, for when you tell it which way the size is wrong: the
// halves of the ladder above, at the SAME spacing. Halving the rungs is the
// point — the search only looks properly at the few sizes that seem most
// promising, so a shorter ladder means those few cover far more of the range.
// Packing in extra rungs instead was measurably worse: they crowd the
// shortlist with near-identical sizes and squeeze the right one out.
//
// Both keep 1: "it was already the right size" has to stay reachable, or the
// button could only ever make things worse.
const ALIGN_SCALES_DOWN = ALIGN_SCALES.filter(k => k <= 1).reverse();
const ALIGN_SCALES_UP = ALIGN_SCALES.filter(k => k >= 1);

// which sizes a click is allowed to try (null = don't touch the size).
// `dir`: -1 only smaller, +1 only bigger, 0 either way.
function scalesForDir(dir) {
  if (!alignCanScale) return null;
  return dir < 0 ? ALIGN_SCALES_DOWN : dir > 0 ? ALIGN_SCALES_UP : ALIGN_SCALES;
}

// ---- sizes this game has used before ------------------------------------
//
// A game with two ways of looking at the map — the full map and a minimap,
// say — has two right answers for the size, not one, and it alternates between
// them. The ladder finds either eventually, but it pays the full search every
// time it switches, when the answer is a size this game has already used a
// dozen times.
//
// So every placement that gets committed is remembered, and sizes that have
// come up MORE THAN ONCE are tried before the ladder. Once is a coincidence
// (any one-off drag lands at some size); twice is a map mode.

// how close two sizes must be to count as the same one. Loose enough to
// absorb the fraction of a percent the fine climb leaves behind, tight enough
// that two genuine map zooms never merge — they differ by tens of percent.
const SCALE_SAME = 0.015;

function rememberScale(k) {
  if (!(k > 0) || !isFinite(k)) return;
  const hit = scaleHistory.find(e => Math.abs(k / e.k - 1) < SCALE_SAME);
  if (hit) {
    // the running mean converges on the true size as the same mode recurs
    hit.k = (hit.k * hit.n + k) / (hit.n + 1);
    hit.n++;
  } else {
    scaleHistory.push({ k, n: 1 });
  }
  // keep the well-used ones; a long tail of one-offs is noise
  scaleHistory.sort((a, b) => b.n - a.n);
  if (scaleHistory.length > 8) scaleHistory.length = 8;
  store.putMeta('scaleHistory', scaleHistory);
}

// The sizes worth trying before the ladder, as multiples of the size set now,
// most-used first. Capped at two: each one costs a search of its own, so the
// bet has to stay small enough that being wrong is cheap.
function scaleShortlist(rect, img, dir) {
  const now = rect.w / (img.width || 1);
  if (!(now > 0)) return [];
  const out = [];
  for (const e of scaleHistory.filter(s => s.n >= 2).sort((a, b) => b.n - a.n)) {
    const m = e.k / now;
    // Deliberately NOT held to the ladder's half-to-double reach. These are
    // absolute sizes this game is known to use, and the ones the ladder cannot
    // reach are precisely the ones worth trying — a minimap is easily three
    // times the zoom of the full map. Only nonsense is filtered out.
    if (!(m > 0.05) || m > 20) continue;
    if (Math.abs(m - 1) < 0.02) continue;           // that IS the size set now, already tried
    if (dir < 0 && m > 1) continue;
    if (dir > 0 && m < 1) continue;
    if (out.some(o => Math.abs(o / m - 1) < 0.05)) continue;
    out.push(m);
    if (out.length === 2) break;
  }
  return out;
}

function setAlignCanScale(on) {
  alignCanScale = !!on;
  store.putMeta('alignScale', alignCanScale);
  // the align button's sides light up or fade back with it
  if (rebuildPlaceTools) rebuildPlaceTools();
}

// Run the alignment again from its own answer, until the answer stops moving.
//
// This is a local search: it answers better the closer it starts, which is why
// pressing the button a second time used to improve on the first. Measured on
// a screenshot dropped off in both size and position, one press left the size
// 1.6% out and the position ~2px off, and the next press came back exact —
// then nothing changed however many more times it ran. That second press is
// not the user's job.
//
// Later rounds never re-run the wide ladder. By then the size is settled to
// within a few percent, which autoAlign's own climb covers, at a fraction of
// what a ladder costs. Nor do they widen what was allowed: a press with the
// size locked stays locked, and a direction keeps its bound.
function alignSettled(img, rect, first, { scales, bound }) {
  let out = first;
  if (!alignAccepted(out)) return out;    // nothing worth refining
  let cur = { x: out.x, y: out.y, w: out.w, h: out.h };
  for (let i = 0; i < 3; i++) {
    // The direction you pressed is a limit on the size relative to the size YOU
    // SET — not relative to whatever the last round came back with. Re-applying
    // it against the previous answer is what made the button oscillate: press
    // smaller, overshoot to 80%, and every round after that was capped at 80%
    // and could not climb back, so it took a press of the other side to
    // recover, which overshot the other way. Measured against the original, a
    // round that overshot is free to come back towards it — and still cannot
    // cross it, which is all the press actually asked for.
    const b = bound && { lo: bound.lo * rect.w / cur.w, hi: bound.hi * rect.w / cur.w };
    const r = alignOnto(work(), img, cur, { scales: scales ? [1] : null, bound: b });
    // a round that comes back refused says the previous answer was the good
    // one — keep it rather than trading down
    if (!r || !alignAccepted(r)) break;
    const moved = Math.hypot(r.x - cur.x, r.y - cur.y);
    const resized = Math.abs(r.w / cur.w - 1);
    out = r;
    cur = { x: r.x, y: r.y, w: r.w, h: r.h };
    if (moved < 0.75 && resized < 0.002) break;   // settled
  }
  return out;
}

// Image-only alignment against what's already pasted — no reference map, so
// it works for any game. What it may do to the size is whatever the Size
// picker says; on 'keep' it only MOVES the placement, taking the size you set
// as correct (one in-game zoom per game) and searching around where you
// dropped it.
function runAutoAlign(dir = 0) {
  const rect = view.placementRect();
  const p = view.placement;
  if (!rect || !p) return;
  const scales = p.locked ? null : scalesForDir(dir);
  spinner(true,
    !scales ? 'Lining it up with your map…'
    : dir < 0 ? 'Lining it up, trying smaller sizes…'
    : dir > 0 ? 'Lining it up, trying bigger sizes…'
    : 'Lining it up and sizing it…');
  // let the spinner paint before the synchronous search blocks the thread
  setTimeout(() => {
    let r = null;
    try {
      // Try the size you set FIRST, even when allowed to change it. A game's
      // map zoom holds for a run of screenshots and only then changes, so the
      // current size is usually still right — and settling for it is both far
      // quicker and safer than searching sizes that cannot be wrong. Only when
      // that comes back refused is the ladder worth the time.
      //
      // Not when a direction was asked for, though: pressing "smaller" says
      // the size IS wrong, and taking a same-size answer would ignore you.
      // Then the sizes this game has settled at before, one at a time and
      // most-used first. Each is a single-size search — no ladder, no probe
      // stage — so a game that alternates between two map views answers in two
      // cheap searches instead of an eleven-rung one, every time it switches.
      // Being wrong costs two more searches before the ladder runs anyway.
      const known = scales ? scaleShortlist(rect, p.img, dir) : [];
      // Pressing a side says which way the size is wrong, and that has to hold
      // all the way to the answer — the one-sided ladder only covers the rungs,
      // and the fine climb after it reaches ±25% either way on its own.
      const bound = dir < 0 ? { lo: 0, hi: 1 } : dir > 0 ? { lo: 1, hi: Infinity } : null;
      // against the layer the screenshot is going ONTO, which is not
      // necessarily the one on top right now
      const onto = work();
      if (scales && dir === 0) {
        r = alignOnto(onto, p.img, rect);
        for (const k of known) {
          if (alignAccepted(r)) break;
          r = alignOnto(onto, p.img, rect, { scales: [k] });
        }
        if (!alignAccepted(r)) r = alignOnto(onto, p.img, rect, { scales });
      } else if (scales) {
        for (const k of known) {
          if (alignAccepted(r)) break;
          r = alignOnto(onto, p.img, rect, { scales: [k], bound });
        }
        if (!alignAccepted(r)) r = alignOnto(onto, p.img, rect, { scales, bound });
      } else {
        r = alignOnto(onto, p.img, rect);
      }
      r = alignSettled(p.img, rect, r, { scales, bound });
    } catch (e) {
      console.error(e);
    }
    spinner(false);
    console.log('[map] auto-align:', r);
    if (!alignAccepted(r)) {
      // one compact line, easy to copy out of the console when it gets this
      // wrong and the reason isn't obvious from the map
      if (r) {
        console.log('[map] auto-align REFUSED: ' + JSON.stringify({
          cover: +r.cover.toFixed(3), evidence: +r.evidence.toFixed(3),
          score: +r.score.toFixed(4), scale: +r.scale.toFixed(3),
          movedPx: Math.round(Math.hypot(r.x - rect.x, r.y - rect.y)),
          shot: [Math.round(rect.w), Math.round(rect.h)],
          dir, scaling: !!scales, cands: (r.cands || []).slice(0, 6),
        }));
      }
      toast(`Couldn't line it up — ${alignRefusal(r)}. `
        + 'Try moving it closer to where it belongs, or place it by eye.', 'error');
      return;
    }
    // `exact`: the last pass measured this down to a fraction of a pixel, so
    // the paste keeps the fraction instead of rounding it away
    view.setPlacementRect(r, { exact: true });
    const moved = Math.hypot(r.x - rect.x, r.y - rect.y);
    const resized = Math.abs(r.w - rect.w) > rect.w * 0.005;
    toast(
      resized ? `Lined up and resized to ${Math.round(r.w / rect.w * 100)}% of what you set.`
        // asked for a size change and it kept the size: say so, or it reads
        // as if the button did nothing
        : dir ? `Lined up — no ${dir < 0 ? 'smaller' : 'bigger'} size fitted better than this one.`
        : moved < 0.6 ? 'Already lined up.'
        : 'Lined up with the map you already have.', 'ok');
  }, 30);
}

// A custom game's world grows to fit whatever you put in it, so a screenshot
// can be placed past any edge. Growing at the left or the top moves everything
// already on the canvas, so the pins and the view move with it: the map stays
// where it looks like it is, and pin coordinates stay in the one system the
// rest of the app already speaks. Returns the shift, which the caller adds to
// whatever it was about to put down.
async function ensureRoom(rect, pad = 400) {
  if (game.builtin) return { dx: 0, dy: 0 };
  // every layer at once — they share one coordinate space
  const shift = layers.grow(rect, pad);
  if (shift.capped) {
    // the one moment this is the obvious thing to do, so offer it here rather
    // than leave it to be found in the toolbar
    toast('This map has grown as far as it can.', 'error',
      layers.detail > MIN_DETAIL ? { label: 'Halve its detail', fn: halveDetail } : null);
  }
  if (!shift.grew) return { dx: 0, dy: 0 };
  if (shift.dx || shift.dy) {
    for (const e of pins.pins.values()) {
      if (e.data.fixed) continue;   // nailed to the screen — the ground moving under it changes nothing
      e.data.x += shift.dx;
      e.data.y += shift.dy;
      persistPin(e.data);
    }
    pins.syncPositions();
    // the ground moved under the map's coordinates, so move the view the other
    // way and the same pixels stay under the same part of the screen
    view.ox -= shift.dx * view.scale;
    view.oy -= shift.dy * view.scale;
  }
  world = { width: layers.explored.mapW, height: layers.explored.mapH };
  view.setWorld(world.width, world.height);
  await updateGame(game.id, { w: world.width, h: world.height });
  game = gameById(game.id);
  return shift;
}

// Custom-game paste: you place it, then you mark where you are.
// Where a fresh paste starts out: the size the last one ended up — every
// screenshot from the same game is normally taken at the same zoom, so usually
// there's nothing to resize — centred on the pointer, so pointing at roughly
// where it belongs both puts it there and gives the aligner its best hint.
function startRectFor(bitmap) {
  const k = learnedScale || Math.min(
    1, (view.canvas.clientWidth * 0.45) / (bitmap.width * view.scale));
  const w = bitmap.width * k, h = bitmap.height * k;
  const c = dropPoint();
  return { x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2), w, h };
}

// Put a placed screenshot down for good: make room, composite it, remember the
// size, then ask where you are. Shared by the hand-placed flow and by a paste
// that lined itself up well enough not to need one.
async function commitPaste(bitmap, rect, baseWidth) {
  // make room for it first — this can move everything else, and the snapshot
  // undo restores from has to be of the world as it ends up
  const shift = await ensureRoom(rect);
  rect.x += shift.dx; rect.y += shift.dy;

  snapshotForUndo();
  // A drag ends on whatever fraction of a pixel the mouse happened to stop at,
  // which means nothing and only costs sharpness — the screenshot gets
  // resampled and the next paste's stitch lands half a pixel out. So a
  // hand-placed paste snaps to the map's pixel grid.
  //
  // A fraction the aligner MEASURED is the opposite: it is the difference
  // between a seam you can see and one you can't, and rounding it away undoes
  // the last thing the alignment did. That one is kept.
  const px = rect.exact ? rect.x : Math.round(rect.x);
  const py = rect.exact ? rect.y : Math.round(rect.y);
  // your player marker, if you've shown the app what it looks like — looked
  // for now, while the screenshot is still in hand (it is closed below)
  let marker = null;
  if (!rect.noPin && preparedMarker) {
    try { marker = findMarker(bitmap, preparedMarker); } catch (e) { console.warn('[map] marker search failed:', e.message); }
    console.log('[map] player marker:', marker);
  }
  const shotW = bitmap.width, shotH = bitmap.height;
  work().paste(bitmap, px, py, rect.w, rect.h);
  // flash over what just landed, then clear itself. A no-op when the paste was
  // placed by hand — there is no ghost floating in that case.
  view.settleGhost();
  bitmap.close?.();
  learnedScale = rect.w / (baseWidth || 1);
  store.putMeta('scale', learnedScale);
  // a size that got committed is a size this game really uses — the next
  // auto-align tries it before working through the ladder
  rememberScale(learnedScale);

  // "No pin": the screenshot was the whole point, so it ends here
  if (rect.noPin) {
    toast('Screenshot added.', 'ok', { label: 'Undo', fn: undoLast });
    return;
  }

  // step 2 — where are you? Found on the screenshot, or asked.
  let spot;
  if (marker && marker.found) {
    spot = { x: px + marker.x * rect.w / shotW, y: py + marker.y * rect.h / shotH };
    toast('Pin dropped on your player marker.', 'ok');
  } else {
    spot = await askPlayerLocation(preparedMarker
      ? (marker && marker.why === 'ambiguous'
        ? 'Your marker looks like it’s in more than one place — click the right one to drop a pin there, or right-click to skip.'
        : 'Couldn’t spot your player marker — click your player’s spot to drop a pin there, or right-click to skip.')
      : undefined);
  }
  if (!spot) {
    toast('Screenshot added.', 'ok', { label: 'Undo', fn: undoLast });
    return;
  }
  const data = await createManualPin(spot.x, spot.y);
  if (data && lastUndo) lastUndo.pinId = data.id; // undo takes the pin with it
}

// The quick searches, cheapest first: the size the last paste ended up — a
// game's zoom usually holds for a run of screenshots — and then, when resizing
// is allowed, the other sizes this game keeps coming back to (see the same
// reasoning, at more length, in runAutoAlign). The full size ladder is not in
// here: it costs seconds, and only runs once these have come back empty.
function alignQuick(onto, img, start) {
  let r = alignOnto(onto, img, start);
  if (scalesForDir(0)) {
    for (const k of scaleShortlist(start, img, 0)) {
      if (alignAccepted(r)) break;
      r = alignOnto(onto, img, start, { scales: [k] });
    }
  }
  return r;
}

// Before a paste is handed over to be placed by hand, see whether it simply
// belongs somewhere. A screenshot that lines up with what is already down
// arrives already positioned — flown into place, and still waiting on your
// confirmation, exactly as if you had dragged it there and pressed Auto-align.
//
// The quick searches only (see alignQuick). When they find nothing, what was
// tried goes along with the decoded image, so the place flow carries on from
// here instead of decoding the same image and running the same searches again
// before it reaches the size ladder.
async function tryPlaceOnPaste(blob, opts) {
  beginWork();
  try {
    return await placeOnPaste(blob, opts);
  } finally {
    endWork();
  }
}

// Resolves with null once the paste has been dealt with, or with
// { bitmap, start, tried } for the place flow to carry on from.
//
// `unsure`: it looks more like a picture of the place than a map (see
// sortPaste), so this is asked first whether it is a map at all. It is when it
// lines up with the map, or shows your player marker; otherwise it resolves
// with { picture: true } and nothing on the map has moved.
async function placeOnPaste(blob, { unsure = false } = {}) {
  const bitmap = await mapBitmap(blob, { quiet: unsure });
  const start = startRectFor(bitmap);
  // float it over the map while we look, the same as a screenshot being
  // located in Silksong — so it never just appears somewhere; you watch it
  // arrive and settle onto the spot it found. Not while it may not be a map.
  if (!unsure) showPasteGhost(bitmap);
  spinner(true, unsure ? 'Map, or a picture of the place?' : 'Seeing where this goes…');
  await new Promise(r => setTimeout(r, 30));   // let the spinner paint
  let r = null;
  try {
    if (!work().isBlank()) r = alignQuick(work(), bitmap, start);
  } catch (e) {
    console.warn('[map] paste pre-align failed:', e.message);
  }
  spinner(false);
  dockSpinner(false);
  console.log('[map] paste pre-align:', r);
  if (alignAccepted(r)) {
    if (unsure) { lastMapShot = blob; showPasteGhost(bitmap); }
    const rect = { x: r.x, y: r.y, w: r.w, h: r.h, exact: true };
    await view.flyGhostTo(rect);               // ...and lands on its spot
    // then hand it over: the ghost becomes the placement you confirm, so it
    // is never composited on the strength of the aligner's word alone
    view.clearGhost();
    await placeAndCommit(bitmap, rect, { snapped: true, dropped: start, blob });
    return null;
  }
  if (unsure) {
    // no spot of its own on the map — but a map of somewhere new still has
    // you on it
    let m = null;
    if (preparedMarker) {
      try { m = findMarker(bitmap, preparedMarker); } catch (e) { console.warn('[map] marker search failed:', e.message); }
    }
    console.log('[map] unsure paste, player marker:', m);
    if (!(m && m.found)) { bitmap.close?.(); return { picture: true }; }
    lastMapShot = blob;
  }
  // Nothing failed — it just didn't find its own spot, so no shake. It goes
  // quietly on to be placed by hand.
  view.clearGhost();
  return { bitmap, start, tried: r };
}

// `pre` is what placeOnPaste already tried, when the paste came that way.
async function handleManualPlace(blob, pre = null) {
  beginWork();
  try {
    return await manualPlace(blob, pre);
  } finally {
    endWork();
  }
}

async function manualPlace(blob, pre = null) {
  const bitmap = pre ? pre.bitmap : await mapBitmap(blob);
  $('#empty-hint').classList.add('hidden');
  let start = pre ? pre.start : startRectFor(bitmap);

  // Give auto-align first crack at it: if the screenshot lands anywhere near
  // where it belongs, it arrives already lined up and there's nothing to do
  // but confirm. The bar is the same one the button uses (see alignAccepted),
  // and a wrong guess is one Ctrl+Z back to where it dropped.
  let snapped = false;
  const dropped = { ...start };   // where it landed before we moved it for them
  if (!work().isBlank()) {
    const ladder = scalesForDir(0);   // no direction to go on yet
    let r = pre ? pre.tried : null;
    // A paste that came through placeOnPaste has had the quick searches
    // already, so all that is left for it is the ladder — and that only when
    // resizing is allowed. Nothing left to try means no spinner either.
    if (!pre || ladder) {
      spinner(true, ladder ? 'Lining it up and sizing it…' : 'Lining it up with your map…');
      await new Promise(res => setTimeout(res, 30)); // let the spinner paint first
      try {
        const onto = work();
        if (!pre) r = alignQuick(onto, bitmap, start);
        if (ladder && !alignAccepted(r)) r = alignOnto(onto, bitmap, start, { scales: ladder });
      } catch (e) {
        console.warn('[map] auto-align on paste failed:', e.message);
      }
      spinner(false);
    }
    console.log('[map] auto-align on paste:', r);
    // when it may resize, the size it found is part of the answer
    if (alignAccepted(r)) { start = { ...start, x: r.x, y: r.y, w: r.w, h: r.h }; snapped = true; }
  }

  await placeAndCommit(bitmap, start, { snapped, dropped, blob });
}

// Hand it to you to confirm, then put it down. Nothing is composited until you
// say so — a paste that lined itself up still gets the same last look as one
// you dragged there, because "it found a spot" and "that is the right spot"
// are not the same claim.
//
// `blob` is the pasted file. While it is out, the screenshot can still turn
// out to be the picture of the place rather than the map — by the "Picture"
// button, or by a second paste that is more map-like (see pairWithPlacing).
async function placeAndCommit(bitmap, start, { snapped = false, dropped = null, blob = null } = {}) {
  // `strong`: it lined itself up with the map — then it IS the map, whatever
  // else gets pasted while it waits for you
  const me = blob ? { blob, strong: snapped, turn: null } : null;
  pastePlacing = me;
  let rect;
  try {
    rect = await positionPaste(bitmap, start, {
      snapped, undoBase: snapped ? dropped : null, noPin: true,
      asPicture: me ? () => { me.turn = { button: true }; } : null,
    });
  } finally {
    if (pastePlacing === me) pastePlacing = null;
  }
  if (!rect) {
    bitmap.close?.();
    if (me && me.turn) { turnToPicture(me); return false; }
    updateEmptyHint();
    toast('Paste cancelled — nothing was added.');
    return false;
  }
  await commitPaste(bitmap, rect, placeBaseWidth);
  return true;
}

// the click-your-player step. Resolves with map coords, or null if skipped.
function askPlayerLocation(msg = 'Now click your player’s spot on the map to drop a pin there — right-click to skip.') {
  return new Promise(resolve => {
    showPlaceBar('Step 2', msg,
      [{ label: 'Skip', fn: () => stopPlacing() }]);
    startPlacing(m => { hidePlaceBar(); resolve(m); }, { toast: false, onCancel: () => resolve(null) });
  });
}

// ------------------------------------------- a picture waiting for its pin

// You photograph the place, and only then remember to open the map — so the
// picture arrives before the pin it belongs to exists. Rather than making you
// go back for it, a paste can be parked here: the next pin you add picks it
// up automatically. Survives a reload (it's kept in the game's store), so
// stepping away and coming back doesn't lose it.
// `guess` is the look score when the app parked it here by itself, judging by
// its look (see sortPaste) — null when you said so. A guess can still be
// overruled by the paste that comes next; your word can't.
let heldShot = null;      // { blob, url, guess }

function renderHeldShot() {
  const el = $('#held-shot');
  el.classList.toggle('hidden', !heldShot);
  // it shares the bottom of the screen with the paste hint, which steps up
  document.body.classList.toggle('has-held', !!heldShot);
  if (heldShot) $('#held-shot-img').src = heldShot.url;
}

function setHeldShot(blob, { persist = true, guess = null } = {}) {
  if (heldShot) URL.revokeObjectURL(heldShot.url);
  heldShot = { blob, url: URL.createObjectURL(blob), guess };
  if (persist) store.putMeta('heldShot', blob);
  renderHeldShot();
}

function clearHeldShot({ persist = true } = {}) {
  if (heldShot) URL.revokeObjectURL(heldShot.url);
  heldShot = null;
  if (persist) store.putMeta('heldShot', null);
  renderHeldShot();
}

// hand the waiting picture to a pin being created (null if there isn't one)
function takeHeldShot() {
  if (!heldShot) return null;
  const blob = heldShot.blob;
  clearHeldShot();
  return blob;
}

// ------------------------------------------------------- screenshot layouts

// Every map screenshot comes through here on its way to being decoded. When it
// is the exact size of a layout you set up (see screenlayouts.js), the parts
// you marked as UI are cut out of it first. Only MAP pastes come this way — a
// picture for a pin is the same full-screen size, and keeps all of itself.
let lastMapShot = null;   // the last map screenshot, uncut — "use my last one"

// `quiet`: it may yet turn out to be a picture of the place (see sortPaste), so
// it neither counts as your last map screenshot nor says what it cut.
async function mapBitmap(blob, { quiet = false } = {}) {
  if (!quiet) lastMapShot = blob;
  const { bitmap, layout } = await cutBitmap(await createImageBitmap(blob));
  if (layout && !quiet) {
    const n = layout.cuts.length;
    toast(`Cut out ${n} part${n === 1 ? '' : 's'} of the screen — your ${fmtSize(layout.w, layout.h)} layout.`);
  }
  return bitmap;
}

// the saved player marker, ready for findMarker (null when there is none, or
// in Silksong, which finds Hornet's marker by itself)
let preparedMarker = null;

async function refreshPreparedMarker() {
  const m = !game.builtin && playerMarker();
  preparedMarker = null;
  if (!m || !m.png) return;
  try {
    preparedMarker = prepareMarker(await createImageBitmap(m.png), m.box);
  } catch (e) {
    console.warn('[map] could not load the player marker:', e.message);
  }
}

// The dialog has two tabs, each with a screenshot of its own:
//   Map           — the layouts: example screenshots with the UI boxed to cut
//   Player marker — any screenshot with your marker in it, and the box round it
// (Silksong only has the first: it finds Hornet's marker by itself.)
let layoutTab = 'map';

let layoutEditor = null;
// what the map editor holds: { id, w, h, cuts, on, sample, img, fresh, saved }
//   img   = what is drawn (the bitmap of the example)
//   fresh = a newly pasted example not yet shrunk into `sample`
//   saved = the layout is in the list already
let layoutDraft = null;
let layoutDirty = false;

let markerEditor = null;
// what the marker editor holds: { img, w, h, shot } — shot is the screenshot
// as a Blob, kept with the marker once it's saved
let markerDraft = null;
let markerDirty = false;

function fmtSize(w, h) { return `${w} × ${h}`; }

async function openLayoutDialog() {
  closeGameMenu();
  if (!layoutEditor) {
    layoutEditor = new LayoutEditor($('#layout-canvas'), {
      onChange: () => { layoutDirty = true; syncLayoutTools(); },
    });
    markerEditor = new LayoutEditor($('#marker-canvas'), {
      onChange: () => { markerDirty = true; syncMarkerTools(); renderMarkerCard(); },
    });
    markerEditor.setMode('marker');
  }
  $('#layout-game').textContent = game.name;
  $('#dlg-layout').classList.toggle('no-marker', !!game.builtin);
  setLayoutTab('map');
  setLayoutDraft(null);
  setMarkerDraft(null);
  $('#dlg-layout').showModal();
  // open straight onto your first layout, and the marker you saved, if any
  const list = layouts();
  if (list.length) await editLayout(list[0]);
  if (!game.builtin) await loadSavedMarker();
}

function setLayoutTab(t) {
  if (game.builtin) t = 'map';
  layoutTab = t;
  $('#layout-tab-map').classList.toggle('active', t === 'map');
  $('#layout-tab-marker').classList.toggle('active', t === 'marker');
  $('#layout-pane-map').classList.toggle('hidden', t !== 'map');
  $('#layout-pane-marker').classList.toggle('hidden', t !== 'marker');
  // the canvas sizes itself to what's round it: now that its pane shows
  (t === 'map' ? layoutEditor : markerEditor)?.render();
  syncSaveButton();
}

// "use my last screenshot", on whichever drop zone is showing
function offerLastShot(btn, hasLabel) {
  btn.classList.add('hidden');
  if (!lastMapShot) return;
  createImageBitmap(lastMapShot).then(b => {
    const extra = hasLabel ? hasLabel(b.width, b.height) : '';
    btn.querySelector('span').textContent = `Use my last screenshot (${fmtSize(b.width, b.height)}${extra})`;
    btn.classList.remove('hidden');
    b.close?.();
  }).catch(() => {});
}

// ------------------------------------------------------------ the map tab

function setLayoutDraft(d) {
  // the editor lets go of the old example before it is freed — a redraw of a
  // closed bitmap throws
  if (!d) layoutEditor.load(null, 0, 0, []);
  if (layoutDraft && layoutDraft.img && layoutDraft.img !== d?.img) layoutDraft.img.close?.();
  layoutDraft = d;
  layoutDirty = false;
  layoutEditor.preview = false;
  $('#layout-preview').classList.remove('active');
  $('#layout-pick').classList.toggle('hidden', !!d);
  $('#layout-edit').classList.toggle('hidden', !d);
  if (d) {
    $('#layout-size').textContent = fmtSize(d.w, d.h);
    layoutEditor.load(d.img, d.w, d.h, d.cuts || []);
  } else {
    offerLastShot($('#layout-use-last'), (w, h) => (layoutForSize(w, h) ? ' — already set up' : ''));
  }
  renderLayoutList();
  syncLayoutTools();
}

function syncLayoutTools() {
  const d = layoutDraft;
  const n = layoutEditor ? layoutEditor.cuts.length : 0;
  $('#layout-count').textContent = !d ? ''
    : n ? `${n} part${n === 1 ? '' : 's'} cut out` : 'Nothing cut out yet';
  $('#layout-del-box').disabled = !d || layoutEditor.sel < 0;
  $('#layout-clear').disabled = !d || !n;
  syncSaveButton();
}

// one Save, for the tab that's showing
function syncSaveButton() {
  const btn = $('#btn-layout-save');
  if (layoutTab === 'marker') {
    btn.disabled = !markerDraft || !markerDirty || !markerEditor.marker;
    btn.textContent = 'Save marker';
  } else {
    const n = layoutEditor ? layoutEditor.cuts.length : 0;
    btn.disabled = !layoutDraft || !layoutDirty || !n;
    btn.textContent = layoutDraft && layoutDraft.saved ? 'Save changes' : 'Save layout';
  }
}

// unsaved boxes are worth one question before they're thrown away
async function layoutMayLeave() {
  if (!layoutDraft || !layoutDirty) return true;
  return confirmDialog('The boxes you drew on this layout have not been saved.',
    { title: 'Discard changes?', okLabel: 'Discard' });
}

async function editLayout(l) {
  if (layoutDraft && layoutDraft.id === l.id) return;
  if (!await layoutMayLeave()) return;
  let img = null;
  try { img = await createImageBitmap(l.sample); } catch {}
  if (!img) {
    // no example to show — draw the boxes on a blank of the right size
    const c = document.createElement('canvas');
    c.width = l.w; c.height = l.h;
    const x = c.getContext('2d');
    x.fillStyle = '#0b0d12'; x.fillRect(0, 0, l.w, l.h);
    img = await createImageBitmap(c);
  }
  setLayoutDraft({ ...l, cuts: l.cuts.map(r => ({ ...r })), img, fresh: null, saved: true });
}

// a new example: pasted, dropped, chosen as a file, or your last screenshot
async function layoutTakeExample(blob) {
  if (!await layoutMayLeave()) return;
  let img;
  try { img = await createImageBitmap(blob); } catch {
    toast('That doesn’t look like an image.', 'error');
    return;
  }
  const had = layoutForSize(img.width, img.height);
  if (had) {
    // the same size IS the same layout — the new picture replaces the
    // example, and the boxes you drew stay
    setLayoutDraft({ ...had, cuts: had.cuts.map(r => ({ ...r })), img, fresh: img, saved: true });
    layoutDirty = true;
    syncLayoutTools();
    toast(`You already have a ${fmtSize(img.width, img.height)} layout — here are its boxes on this screenshot.`);
    return;
  }
  setLayoutDraft({ id: newLayoutId(), w: img.width, h: img.height, cuts: [], on: true,
    sample: null, img, fresh: img, saved: false });
  layoutDirty = true;
  syncLayoutTools();
}

async function saveLayoutDraft() {
  const d = layoutDraft;
  if (!d) return;
  const cuts = layoutEditor.cuts.filter(r => r.w > 0 && r.h > 0).map(r => ({ ...r }));
  if (!cuts.length) return;
  const sample = d.fresh ? await makeSample(d.fresh) : d.sample;
  await saveLayout({ id: d.id, w: d.w, h: d.h, cuts, on: d.on !== false, sample });
  d.saved = true; d.fresh = null; d.sample = sample; d.cuts = cuts;
  layoutDirty = false;
  renderLayoutList();
  syncLayoutTools();
  toast(`Saved. Map screenshots that are exactly ${fmtSize(d.w, d.h)} now have `
    + `${cuts.length === 1 ? 'that part' : `those ${cuts.length} parts`} cut out.`, 'ok');
}

function renderLayoutList() {
  const box = $('#layout-list');
  box.innerHTML = '';
  for (const l of layouts()) {
    const row = document.createElement('div');
    row.className = 'll-row' + (layoutDraft && layoutDraft.id === l.id ? ' on' : '')
      + (l.on === false ? ' off' : '');
    const pick = document.createElement('button');
    pick.className = 'll-pick';
    pick.innerHTML = `<span class="ll-size">${fmtSize(l.w, l.h)}</span>`
      + `<span class="ll-sub">${l.on === false ? 'off' : `${l.cuts.length} cut`}</span>`;
    pick.title = 'Edit this layout';
    pick.addEventListener('click', () => editLayout(l));
    const tog = document.createElement('label');
    tog.className = 'll-toggle';
    tog.title = l.on === false ? 'Off — screenshots of this size go onto the map whole' : 'On — uncheck to turn it off without deleting it';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = l.on !== false;
    cb.addEventListener('change', async () => {
      await setLayoutOn(l.id, cb.checked);
      if (layoutDraft && layoutDraft.id === l.id) layoutDraft.on = cb.checked;
      renderLayoutList();
    });
    tog.appendChild(cb);
    const del = document.createElement('button');
    del.className = 'll-del';
    del.textContent = '✕';
    del.title = 'Delete this layout';
    del.addEventListener('click', async () => {
      if (!await confirmDialog(`Screenshots that are ${fmtSize(l.w, l.h)} will go onto the map whole again.`,
        { title: 'Delete this layout?', okLabel: 'Delete layout' })) return;
      await deleteLayout(l.id);
      if (layoutDraft && layoutDraft.id === l.id) { layoutDirty = false; setLayoutDraft(null); }
      else renderLayoutList();
    });
    row.append(pick, tog, del);
    box.appendChild(row);
  }
  const add = document.createElement('button');
  add.className = 'll-row ll-new' + (layoutDraft ? '' : ' on');
  add.innerHTML = '<span class="ll-size">＋ New layout</span>';
  add.addEventListener('click', async () => {
    if (!layoutDraft) return;
    if (await layoutMayLeave()) setLayoutDraft(null);
  });
  box.appendChild(add);
}

// --------------------------------------------------------- the marker tab

function setMarkerDraft(d, box = null) {
  if (!d) markerEditor.load(null, 0, 0, []);
  if (markerDraft && markerDraft.img && markerDraft.img !== d?.img) markerDraft.img.close?.();
  markerDraft = d;
  markerDirty = false;
  $('#marker-pick').classList.toggle('hidden', !!d);
  $('#marker-edit').classList.toggle('hidden', !d);
  if (d) {
    $('#marker-size').textContent = fmtSize(d.w, d.h);
    markerEditor.load(d.img, d.w, d.h, [], box);
  } else {
    offerLastShot($('#marker-use-last'));
  }
  syncMarkerTools();
  renderMarkerCard();
}

// the saved marker on the screenshot it was boxed on. One saved before the
// tab existed kept only its close-up — that close-up stands in for it.
async function loadSavedMarker() {
  const m = playerMarker();
  if (!m) return setMarkerDraft(null);
  const shot = m.shot || m.png;
  let img;
  try { img = await createImageBitmap(shot); } catch { return setMarkerDraft(null); }
  setMarkerDraft({ img, w: img.width, h: img.height, shot }, m.shot && m.at ? m.at : m.box);
}

function syncMarkerTools() {
  const has = !!(markerEditor && markerEditor.marker);
  $('#marker-count').textContent = !markerDraft ? ''
    : !has ? 'Click your player marker'
    : markerDirty ? 'Marker boxed — save to keep it' : 'Saved';
  $('#marker-del-box').disabled = !has;
  $('#layout-tab-marker-dot').classList.toggle('hidden', !playerMarker());
  syncSaveButton();
}

async function markerMayLeave() {
  if (!markerDraft || !markerDirty) return true;
  return confirmDialog('The box you drew round your player marker has not been saved.',
    { title: 'Discard changes?', okLabel: 'Discard' });
}

async function markerTakeShot(blob) {
  if (!await markerMayLeave()) return;
  let img;
  try { img = await createImageBitmap(blob); } catch {
    toast('That doesn’t look like an image.', 'error');
    return;
  }
  setMarkerDraft({ img, w: img.width, h: img.height, shot: blob });
}

async function saveMarkerDraft() {
  const d = markerDraft;
  const mbox = markerEditor.marker;
  if (!d || !mbox || !(mbox.w > 0 && mbox.h > 0)) return;
  // the close-up the finder uses is cut from the screenshot at its full size
  const { blob, box } = await cropMarker(d.img, d.w, d.h, mbox);
  await savePlayerMarker({ png: blob, box, w: d.w, h: d.h, shot: d.shot, at: { ...mbox } });
  await refreshPreparedMarker();
  markerDirty = false;
  syncMarkerTools();
  renderMarkerCard();
  toast('Player marker saved. Pins now drop onto it by themselves after you place a screenshot.', 'ok');
}

// the marker, as the finder sees it: only the pixels it took to be marker,
// on a checkerboard — so a box that caught a bit of wall shows it
//
// While you're boxing one it shows that box instead, before it is saved — the
// marker is a few pixels on the full screenshot, and this is the close-up.
let markerCardSeq = 0;
async function renderMarkerCard() {
  const seq = ++markerCardSeq;
  const card = $('#layout-marker');
  const mbox = markerEditor && markerDraft && markerEditor.marker;
  const drawing = !!(markerDirty && mbox && mbox.w > 0 && mbox.h > 0);
  let m = playerMarker();
  try {
    if (drawing) {
      const c = await cropMarker(markerDraft.img, markerDraft.w, markerDraft.h, mbox);
      m = { png: c.blob, box: c.box };
    }
  } catch { m = null; }
  if (seq !== markerCardSeq) return;          // a newer one is on its way
  card.classList.toggle('has', !!m);
  card.classList.toggle('drawing', drawing);
  const cv = $('#layout-marker-thumb');
  const x = cv.getContext('2d');
  x.clearRect(0, 0, cv.width, cv.height);
  if (!m) return;
  try {
    const p = prepareMarker(await createImageBitmap(m.png), m.box);
    if (seq !== markerCardSeq) return;
    const k = Math.min(cv.width / p.width, cv.height / p.height);
    const w = p.width * k, h = p.height * k;
    const t = document.createElement('canvas');
    t.width = p.width; t.height = p.height;
    const tx = t.getContext('2d');
    tx.drawImage(p.img, 0, 0);
    tx.globalCompositeOperation = 'destination-in';
    tx.drawImage(p.mask, 0, 0);
    x.imageSmoothingEnabled = false;
    x.drawImage(t, (cv.width - w) / 2, (cv.height - h) / 2, w, h);
  } catch {}
}

// ------------------------------------------------------------------ both

async function closeLayoutDialog() {
  if (!await layoutMayLeave()) return;
  if (!await markerMayLeave()) return;
  setLayoutDraft(null);
  setMarkerDraft(null);
  closeDialog('#dlg-layout');
}

// a screenshot pasted, dropped or chosen goes to the tab that's showing
function layoutTakeImage(blob) {
  if (layoutTab === 'marker') markerTakeShot(blob);
  else layoutTakeExample(blob);
}

$('#dlg-layout').addEventListener('cancel', e => { e.preventDefault(); closeLayoutDialog(); });
$('#btn-layout-close').addEventListener('click', () => closeLayoutDialog());
$('#btn-layout-save').addEventListener('click', () => {
  if (layoutTab === 'marker') saveMarkerDraft(); else saveLayoutDraft();
});
$('#layout-tab-map').addEventListener('click', () => setLayoutTab('map'));
$('#layout-tab-marker').addEventListener('click', () => setLayoutTab('marker'));
for (const id of ['#layout-choose', '#layout-another', '#marker-choose', '#marker-another']) {
  $(id).addEventListener('click', () => $('#layout-file').click());
}
$('#layout-file').addEventListener('change', e => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (f) layoutTakeImage(f);
});
$('#layout-use-last').addEventListener('click', () => { if (lastMapShot) layoutTakeExample(lastMapShot); });
$('#marker-use-last').addEventListener('click', () => { if (lastMapShot) markerTakeShot(lastMapShot); });
$('#layout-del-box').addEventListener('click', () => layoutEditor.remove());
$('#layout-clear').addEventListener('click', () => layoutEditor.clear());
$('#marker-del-box').addEventListener('click', () => markerEditor.remove());
$('#layout-marker-del').addEventListener('click', async () => {
  if (!await confirmDialog('Pins will go back to asking you to click your player’s spot.',
    { title: 'Forget your player marker?', okLabel: 'Forget it' })) return;
  await deletePlayerMarker();
  await refreshPreparedMarker();
  setMarkerDraft(null);
});
$('#layout-preview').addEventListener('click', e => {
  layoutEditor.preview = !layoutEditor.preview;
  e.currentTarget.classList.toggle('active', layoutEditor.preview);
  layoutEditor.render();
});
$('#layout-canvas').addEventListener('pointerup', () => syncLayoutTools());
$('#marker-canvas').addEventListener('pointerup', () => syncMarkerTools());
$('#dlg-layout').addEventListener('keydown', e => {
  if (e.target.closest('input, textarea')) return;
  const ed = layoutTab === 'marker' ? markerEditor : layoutEditor;
  const has = layoutTab === 'marker' ? markerDraft : layoutDraft;
  if (has && (e.key === 'Delete' || e.key === 'Backspace') && ed.sel >= 0) {
    e.preventDefault();
    ed.remove();
  }
});

let currentPaste = null; // { blob, url } while the type chooser is open

function routePaste(blob) {
  // in Screenshot setup: the paste is the open tab's screenshot
  if ($('#dlg-layout').open) {
    layoutTakeImage(blob);
    return;
  }
  // one screenshot at a time while one is being positioned by hand — but a
  // pasted map screenshot has a partner: the picture of the place
  if (view.placement) {
    if (pastePlacing) pairWithPlacing(blob);
    else toast('Finish placing the current screenshot first.');
    return;
  }
  // Silksong's "what did you paste?" is open on the first of a pair
  if ($('#dlg-paste').open && currentPaste) {
    pairWithChooser(blob);
    return;
  }
  // the pin editor's empty picture slot takes a paste straight away
  if (pinEditorAttach && document.querySelector('#dlg-pin[open] #pin-shot .no-env')) {
    pinEditorAttach(blob);
    return;
  }
  // pasting abandons any pin move in progress
  pins.cancelPendingMove();
  // don't intercept pastes while choosing a pin type / editing a custom type
  if (document.querySelector('#dlg-pin[open], #dlg-cattype[open]')) return;
  // only a pin explicitly waiting for its picture (its 📷 button) takes a
  // paste directly — everything else goes through the chooser, so pasting a
  // map screenshot is never silently swallowed as a pin's area image
  if (pins.awaitingId && $('#dlg-await').open) {
    attachToAwaiting(blob);
    return;
  }
  // pointing at the picture slot when you paste means "this one is a picture of
  // a place, not the map" — it's the whole question the chooser used to ask,
  // answered by where you were already pointing
  if (overShotSlot()) {
    keepAsPicture(blob);
    return;
  }
  // hovering an EMPTY pin (its marker or its open card) attaches the paste to
  // it directly — a filled pin is left alone so a fresh map screenshot isn't
  // hijacked by the last pin you looked at
  const hoverId = pins.pasteTarget();
  const hoverEntry = hoverId && pins.pins.get(hoverId);
  if (hoverEntry && !hoverEntry.data.img) {
    hoverEntry.data.img = blob;
    persistPin(hoverEntry.data);
    // keep the card open and slide the picture into it (no fly-into-marker)
    pins.insertImage(hoverEntry);
    toast('Screenshot attached.', 'ok');
    return;
  }
  // A map screenshot is on its way to a pin (being located, or waiting for
  // you to click where you are) — so this is the picture to go with it.
  if (mapBusy) {
    keepAsPicture(blob, { msg: 'Picture kept — it goes on the pin for this screenshot.' });
    return;
  }

  sortPaste(blob);
}

// ------------------------------------------ map screenshot, or a picture?

// You take two screenshots — the game world and the map — and paste them one
// after the other, in either order (Windows keeps both: Win+V). Which is which
// is worked out here, so neither needs telling apart by hand:
//
//   - a screenshot that lines up with your map, or shows your player marker,
//     is a map;
//   - otherwise its look decides (pastekind.js): drawn and flat, or textured;
//   - and the second of a pair settles it — of two screenshots of the same
//     game the less map-like one is the picture, even when the first guess
//     about the first one was wrong.
//
// The picture waits in the slot at the bottom of the screen and goes on the
// pin the map screenshot makes. Pointing at that slot while pasting still
// says "picture" outright (see overShotSlot), and both guesses can be undone
// in one click: "It's the map" on the waiting picture, "Picture" (or "Swap")
// while a screenshot is being placed.

// a map screenshot is being handled: from the paste until its pin is made
let mapBusy = 0;
// the pasted screenshot being positioned by hand: { blob, strong, turn }
let pastePlacing = null;

// each paste's look score, worked out once
const lookCache = new WeakMap();
async function lookOf(blob) {
  if (!lookCache.has(blob)) {
    let v = MAP_LOOK;   // unreadable — no opinion either way
    try { v = await mapLookOf(blob); } catch (e) { console.warn('[map] look score failed:', e.message); }
    lookCache.set(blob, v);
    console.log('[map] map look:', +v.toFixed(3));
  }
  return lookCache.get(blob);
}

// A paste with no partner in the air yet.
async function sortPaste(blob) {
  const look = await lookOf(blob);

  if (heldShot) {
    // A picture is already waiting, and the message that parked it said to
    // paste your map screenshot next — so this is that. Unless the app parked
    // it by its look alone and this one looks even less like a map: then the
    // pair came the other way round.
    if (heldShot.guess != null && look < heldShot.guess) {
      mapPaste(heldShot.blob);   // first, so the toast below knows a map is on its way
      keepAsPicture(blob, { guess: look,
        msg: 'This one’s the picture — so the one that was waiting is your map, and goes on the map now.' });
      return;
    }
    mapPaste(blob);
    return;
  }

  if (look >= MAP_LOOK) {
    // Silksong still asks which KIND of map screenshot: one area, or the
    // whole map to bring yours up to date
    if (handPlaced()) mapPaste(blob);
    else openPasteChooser(blob);
    return;
  }

  // It looks like a picture of the place. In a game you place by hand it gets
  // one more chance first: a map shot that lines up with your map, or shows
  // your marker, is a map whatever it looks like.
  if (handPlaced() && (!explored.isBlank() || preparedMarker)) {
    mapBusy++;
    try {
      const left = await tryPlaceOnPaste(blob, { unsure: true });
      if (!left) return;                         // it lined up: it was a map
      if (!left.picture) { await handleManualPlace(blob, left); return; }   // it has you on it
    } finally {
      mapBusy--;
    }
  }
  keepAsPicture(blob, { guess: look,
    msg: 'Looks like a picture of the place — kept for the next pin. Paste your map screenshot next.' });
}

// Put a paste through as a map screenshot.
async function mapPaste(blob) {
  mapBusy++;
  try {
    if (!handPlaced()) return await handleMapScreenshot(blob);
    // it still tries to line itself up first — landing already positioned is
    // the same as being dragged there
    if (explored.isBlank()) return await handleManualPlace(blob);
    const left = await tryPlaceOnPaste(blob);
    if (left) await handleManualPlace(blob, left);
  } finally {
    mapBusy--;
  }
}

// Park a paste as the picture for the next pin. `guess` is its look score when
// the app decided that by itself; `msg` replaces the plain toast.
function keepAsPicture(blob, { guess = null, msg = null } = {}) {
  const replaced = heldShot && heldShot.blob !== blob;
  setHeldShot(blob, { guess });
  // the placement toolbar's Picture button becomes Swap
  rebuildPlaceTools?.();
  const text = msg || (replaced
    ? 'Kept instead — the previous waiting picture was dropped.'
    : 'Picture kept. The next pin you add gets it.');
  // offer to take a guess back only when nothing else is in the air
  const undo = guess != null && !mapBusy && !view.placement
    ? { label: 'It’s the map', fn: heldToMap } : null;
  toast(text, 'ok', undo);
}

// "That waiting picture is my map screenshot" — on the map it goes.
function heldToMap() {
  if (!heldShot) return;
  if (view.placement || mapBusy) { toast('Finish placing the current screenshot first.'); return; }
  const blob = heldShot.blob;
  clearHeldShot();
  freezeDrop(null);   // nothing pointed at — it starts in the middle of the view
  mapPaste(blob);
}

// A second paste while the first is out being positioned. The one already
// placed is the map if it lined itself up; otherwise the more map-like of the
// two is.
async function pairWithPlacing(blob) {
  const me = pastePlacing;
  const [look, placedLook] = [await lookOf(blob), await lookOf(me.blob)];
  // it was put down (or given up) while this was being looked at
  if (pastePlacing !== me || !view.placement) { routePaste(blob); return; }
  if (!me.strong && look > placedLook) {
    me.turn = { next: blob };
    endPlacement?.(false);        // placeAndCommit hands over to turnToPicture
    return;
  }
  keepAsPicture(blob, { msg: 'Picture kept — it goes on the pin for this screenshot.' });
}

// The screenshot being placed was the picture of the place, not the map.
function turnToPicture(me) {
  // a second paste showed it up: that one is the map
  if (me.turn.next) {
    keepAsPicture(me.blob, { guess: lookCache.get(me.blob) ?? null,
      msg: 'Swapped them round — that one was the picture, and this one is your map.' });
    const next = me.turn.next;
    setTimeout(() => mapPaste(next));
    return;
  }
  // the Picture button. A picture already waiting must then be the map.
  const held = heldShot;
  if (held && held.blob !== me.blob) {
    keepAsPicture(me.blob,
      { msg: 'Swapped them round — this is the picture, and the one that was waiting goes on the map.' });
    setTimeout(() => mapPaste(held.blob));
    return;
  }
  keepAsPicture(me.blob, { msg: 'Picture kept — the next pin you add gets it. Paste your map screenshot next.' });
  updateEmptyHint();
}

// The Silksong chooser is open on one screenshot and another comes in: the
// more map-like one is the one being asked about, the other is its picture.
async function pairWithChooser(blob) {
  const cur = currentPaste;
  const [look, curLook] = [await lookOf(blob), await lookOf(cur.blob)];
  if (currentPaste !== cur || !$('#dlg-paste').open) { routePaste(blob); return; }
  if (look > curLook) {
    currentPaste = { blob, url: URL.createObjectURL(blob) };
    $('#paste-preview').src = currentPaste.url;
    URL.revokeObjectURL(cur.url);
    keepAsPicture(cur.blob, { msg: 'The first one’s the picture — kept for the pin. This one is the map.' });
  } else {
    keepAsPicture(blob, { msg: 'Picture kept — it goes on the pin for this screenshot.' });
  }
}

// is the pointer over the picture slot (or the picture already waiting in it)
// at the moment of the paste? A paste carries no coordinates, so this reads the
// last-known cursor — the same one the drop point is frozen from.
function overShotSlot() {
  if (!cursor || document.querySelector('dialog[open]')) return false;
  const el = document.elementFromPoint(cursor.x, cursor.y);
  return !!(el && el.closest('#shot-slot, #held-shot'));
}

function openPasteChooser(blob) {
  currentPaste = { blob, url: URL.createObjectURL(blob) };
  $('#paste-preview').src = currentPaste.url;
  $('#dlg-paste').showModal();
}

// wired once at startup
for (const b of document.querySelectorAll('#dlg-paste button[data-type]')) {
  b.addEventListener('click', async () => {
    const paste = currentPaste;
    currentPaste = null;
    closeDialog('#dlg-paste');
    if (!paste) return;
    URL.revokeObjectURL(paste.url);
    const type = b.dataset.type;
    if (type === 'map') await mapPaste(paste.blob);
    else if (type === 'env') await handleEnvScreenshot(paste.blob);
    else if (type === 'full') await handleFullMap(paste.blob);
    else if (type === 'hold') {
      keepAsPicture(paste.blob, { msg: heldShot
        ? 'Kept instead — the previous waiting picture was dropped.'
        : "Picture kept. The next pin you add gets it — paste your map screenshot when you're ready." });
    }
  });
}

// Where the pointer is, so a pasted screenshot can land under it rather than
// at the middle of the screen — you point at where it goes, and it starts
// there. A paste event carries no coordinates of its own, hence the tracking.
let cursor = null;
addEventListener('pointermove', e => { cursor = { x: e.clientX, y: e.clientY }; }, { passive: true });
addEventListener('dragover', e => { cursor = { x: e.clientX, y: e.clientY }; });

// The drop spot is FROZEN the instant you paste, not read later: the paste
// opens a chooser, and reaching for its button moves the cursor away from
// where you were pointing. `pt` is a screen point (a drop event carries real
// coordinates; a paste uses the last-known cursor). Null once consumed.
let frozenDrop = null; // map coords captured at paste time
function freezeDrop(pt) {
  const c = view.canvas.getBoundingClientRect();
  const s = pt && pt.x >= c.left && pt.x <= c.right && pt.y >= c.top && pt.y <= c.bottom
    ? pt
    : { x: c.left + c.width / 2, y: c.top + c.height / 2 };
  frozenDrop = view.screenToMap(s.x, s.y);
}

// the frozen drop point, or the view centre as a last resort
function dropPoint() {
  return frozenDrop || view.screenToMap(view.canvas.clientWidth / 2, view.canvas.clientHeight / 2);
}

window.addEventListener('paste', e => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (!item) return;
  e.preventDefault();
  freezeDrop(cursor);           // where you were pointing at the moment of paste
  routePaste(item.getAsFile());
});

// drag & drop image files work too
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  const file = [...(e.dataTransfer?.files || [])].find(f => f.type.startsWith('image/'));
  if (!file) return;
  freezeDrop({ x: e.clientX, y: e.clientY }); // the actual drop location
  routePaste(file);
});

// ---------------------------------------------------------- storage safety

// A browser that hasn't promised to keep this data may delete all of it to
// reclaim disk — silently, and the whole origin at once. So the app asks for
// that promise, and when it doesn't get one it says so, because then an
// exported backup is the only thing standing between you and starting over.

const BACKUP_STALE_DAYS = 7;
let dataProtected = null;    // what the browser answered — see requestPersistence
let noteDismissed = false;   // "hide" — for this visit only, never remembered

const fmtBytes = n => {
  const mb = (n || 0) / 1048576;
  if (mb >= 1024) return (mb / 1024).toFixed(1) + ' GB';
  if (mb < 1) return 'under 1 MB';
  return mb >= 10 ? Math.round(mb) + ' MB' : mb.toFixed(1) + ' MB';
};

const daysSince = t => (Date.now() - t) / 86400000;

// "today" / "3 days ago" / a date once it's old enough that the count stops
// meaning anything
function whenWords(t) {
  if (t == null) return 'never';
  const d = Math.floor(daysSince(t));
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 30) return `${d} days ago`;
  return new Date(t).toLocaleDateString();
}

// is there anything here that losing would hurt?
const worthKeeping = () => !layers.isBlank() || pins.pins.size > 0;

// The first session is the one with the most to lose and the least to show for
// it — a map that was blank at boot has nothing worth warning about, and by the
// time it does, the check has already run. So the map and the pins ask again as
// they fill, rarely enough that reading the browser's storage costs nothing.
let lastSafetyCheck = 0;
function scheduleStorageCheck() {
  if (!booted || noteDismissed) return;
  if (Date.now() - lastSafetyCheck < 20000) return;
  refreshStorageSafety();
}

async function refreshStorageSafety() {
  lastSafetyCheck = Date.now();
  const last = await store.getMeta('lastBackup');
  const overdue = last == null || daysSince(last) >= BACKUP_STALE_DAYS;
  const est = await storageEstimate();

  // Export carries the same facts quietly, whether or not the note is up
  const btn = $('#btn-export');
  btn.title = `Download a backup of “${game.name}” — last one ${whenWords(last)}`
    + (est ? `. ${fmtBytes(est.usage)} saved in this browser.` : '.');
  btn.classList.toggle('at-risk', overdue && worthKeeping());

  const note = $('#storage-note');
  const show = worthKeeping() && !noteDismissed && (dataProtected === false || overdue);
  note.classList.toggle('hidden', !show);
  if (!show) return;

  // the browser refusing to keep the data is the graver of the two, so it
  // leads whenever it applies
  if (dataProtected === false) {
    $('#sn-title').textContent = 'This map could be deleted';
    $('#sn-text').textContent = 'Your browser hasn’t promised to keep it, so it may '
      + 'clear the whole map to reclaim disk space — without warning. A backup is the only way back.';
  } else {
    $('#sn-title').textContent = 'Your backup is out of date';
    $('#sn-text').textContent = `Everything you’ve done since ${whenWords(last)} exists `
      + 'only in this browser.';
  }

  const stats = $('#sn-stats');
  stats.textContent = '';
  const stat = (label, value, warn) => {
    const row = document.createElement('div');
    row.className = 'sn-stat' + (warn ? ' warn' : '');
    const l = document.createElement('span');
    l.textContent = label;
    const v = document.createElement('b');
    v.textContent = value;
    row.append(l, v);
    stats.appendChild(row);
  };
  stat('Last backup', whenWords(last), overdue);
  if (est) stat('Saved in this browser', fmtBytes(est.usage)
    + (est.quota ? ` of ${fmtBytes(est.quota)}` : ''));
  stat('Kept safe from clearing', dataProtected === true ? 'Yes'
    : dataProtected === false ? 'No' : 'Unknown', dataProtected !== true);
}

// ---------------------------------------------------------- export / import

async function exportAll() {
  const allPins = await store.getAllPins();
  const out = {
    app: 'silksong-map-companion',
    version: 1,
    exported: new Date().toISOString(),
    // which game this backup came from, so importing it somewhere else can
    // say so (pin coordinates only mean anything within the same world size)
    game: { id: game.id, name: game.name, icon: game.icon, w: world.width, h: world.height },
    // The base layer stays under the plain `fog` key an older build reads, and
    // every layer (that one included) is listed in full — so a backup of a
    // stacked map restores as the stack it was, and one restored by a build
    // without layers still gets its base map rather than nothing.
    fog: await blobToDataURL(await layers.exploredOf(BASE_LAYER_ID).toBlob()),
    layers: await Promise.all(layers.list.map(async l => ({
      id: l.id, name: l.name, fog: await blobToDataURL(await l.explored.toBlob()),
    }))),
    currentLayer: layers.currentId,
    // how finely the layer blobs above were drawn — without it they would be
    // restored at natural size into a canvas of a different one
    detail: layers.detail,
    bgColor,
    customCats: customCategories(),
    catOrder: currentOrder(),
    // how this game's full-screen screenshots look (see screenlayouts.js)
    screenLayouts: await Promise.all(layouts().map(async l => ({
      ...l, sample: l.sample ? await blobToDataURL(l.sample) : null,
    }))),
    playerMarker: playerMarker()
      ? { ...playerMarker(), png: await blobToDataURL(playerMarker().png),
          shot: playerMarker().shot ? await blobToDataURL(playerMarker().shot) : null } : null,
    pins: await Promise.all(allPins.map(async p => ({
      ...p,
      img: p.img ? await blobToDataURL(p.img) : null,
    }))),
  };
  const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const slug = game.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'map';
  a.download = `${slug}-map-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  // Dated here rather than on the download finishing, which the page is never
  // told about — cancel the save and this will claim a backup you don't have.
  await store.putMeta('lastBackup', Date.now());
  toast('Backup downloaded.', 'ok');
  refreshStorageSafety();
}

async function importAll(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
    if (data.app !== 'silksong-map-companion') throw new Error('not a backup file');
  } catch (err) {
    toast('Could not read that file: ' + err.message, 'error');
    return;
  }
  // a backup made in another game is still importable, but its pin positions
  // were measured against that game's world — say so before it lands
  let warn = '';
  const from = data.game;
  if (from && from.id !== game.id) {
    // Only the built-in game can be the wrong SHAPE for a backup: its map is
    // a fixed reference the pins were measured against. A custom world just
    // grows to whatever the backup needs, and the map and pins inside it were
    // saved together, so they still agree with each other.
    warn = ` This backup is from “${from.name}”`
      + (game.builtin && from.w && (from.w !== world.width || from.h !== world.height)
        ? ', whose map is a different size — its pins and map will not line up here.'
        : '.');
  }
  if (!await confirmDialog(`Importing replaces “${game.name}”'s map progress and pins.${warn} Continue?`,
    { title: 'Import backup?', okLabel: 'Import', danger: false })) return;

  await store.clearPins();
  pins.removeAll();
  lastUndo = null; // the old undo snapshot no longer matches anything
  // the backup's blobs are at ITS detail, so match that before any of them are
  // read back (an older backup has none, and was full detail)
  const wantDetail = Math.min(1, Math.max(MIN_DETAIL,
    typeof data.detail === 'number' ? data.detail : 1));
  if (layers.setDetail(wantDetail)) await store.putMeta('detail', layers.detail);
  // back to one empty layer, then rebuild whatever stack the backup held
  dropAllFogSavers();
  for (const l of layers.list.slice(1)) await store.putMeta(fogKey(l.id), null);
  await layers.reset();
  // a backup carries the size its world had grown to; grow to meet it, or the
  // map it saved would be cropped to whatever this one happens to be
  if (from && from.w && from.h) await ensureRoom({ x: 0, y: 0, w: from.w, h: from.h }, 0);
  // A backup made before layers existed has just the one composite, and it is
  // the base layer — the same reading store.js gives an old save.
  const saved = Array.isArray(data.layers) && data.layers.length
    ? data.layers
    : (data.fog ? [{ id: BASE_LAYER_ID, name: 'Layer 1', fog: data.fog }] : []);
  // The backup's own layer ids are what its pins were saved against, so they
  // are restored as they were — except for the first layer, which is this
  // map's base layer whatever that backup happened to call it.
  const asLayer = new Map();
  for (const [i, def] of saved.entries()) {
    const want = i === 0 ? BASE_LAYER_ID : def.id;
    const l = layers.find(want) || await layers.add(def.name, want);
    if (!l) break;                       // more layers than one map may have
    asLayer.set(def.id || BASE_LAYER_ID, l.id);
    if (def.name) await layers.rename(l.id, def.name);
    if (def.fog) await l.explored.loadFromBlob(await dataURLToBlob(def.fog));
  }
  layers.select(asLayer.get(data.currentLayer) || BASE_LAYER_ID);
  applyCurrentLayer();

  // the backdrop was part of how that map looked — an older backup has none,
  // and then whatever is set here is left alone
  if (data.bgColor) setBgColor(data.bgColor);

  setCustomCategories(data.customCats || []);
  setOrder(data.catOrder || []);
  // an older backup has no layouts, and then the ones set up here stay
  if (Array.isArray(data.screenLayouts)) {
    await replaceLayouts(await Promise.all(data.screenLayouts.map(async l => ({
      ...l, sample: l.sample ? await dataURLToBlob(l.sample) : null,
    }))));
  }
  if (data.playerMarker && data.playerMarker.png) {
    await savePlayerMarker({ ...data.playerMarker, png: await dataURLToBlob(data.playerMarker.png),
      shot: data.playerMarker.shot ? await dataURLToBlob(data.playerMarker.shot) : null });
    await refreshPreparedMarker();
  }
  await persistCats();
  for (const c of categories()) pins.filter.add(c.id);
  soloReturn = null; soloedId = null;

  for (const p of data.pins || []) {
    const pin = { ...p, img: p.img ? await dataURLToBlob(p.img) : null };
    // a pin whose layer didn't come back with the backup falls to the base one
    pin.layer = asLayer.get(pinLayer(pin)) || BASE_LAYER_ID;
    await store.putPin(pin);
    pins.add(pin);
  }
  renderCatList();
  pins.applyFilter();
  syncDetailButton();
  // What just landed is exactly what that file holds, so the file IS this
  // game's backup — dated when it was written, not now, so restoring something
  // months old still reads as months old.
  const madeAt = Date.parse(data.exported || '');
  await store.putMeta('lastBackup', Number.isNaN(madeAt) ? null : madeAt);
  refreshStorageSafety();
  toast(`Imported ${data.pins?.length ?? 0} pins.`, 'ok');
}

// ------------------------------------------------------------- category bar

function persistCats() {
  return Promise.all([
    store.putMeta('customCats', customCategories()),
    store.putMeta('catOrder', currentOrder()),
  ]);
}

// persist which types are checked (visible). During a temporary solo the real
// selection lives in soloReturn, so save that instead of the {soloed} view.
function persistFilter() {
  const base = soloedId ? soloReturn : pins.filter;
  store.putMeta('catFilter', [...(base || pins.filter)]);
}

function updateCatCounts() {
  const counts = {};
  for (const e of pins.pins.values()) {
    if (e.data.done) continue;            // completed pins don't count
    counts[e.data.cat] = (counts[e.data.cat] || 0) + 1;
  }
  for (const row of $('#cat-list').querySelectorAll('.cat-row')) {
    const n = counts[row.dataset.id] || 0;
    row.querySelector('.cat-count').textContent = n || '';
  }
}

// reflect the filter set into a row's checkbox + dimmed state
function syncRow(row) {
  const on = pins.filter.has(row.dataset.id);
  row.classList.toggle('off', !on);
  const cb = row.querySelector('.cat-check');
  if (cb) cb.checked = on;
}
function syncAllRows() {
  for (const row of $('#cat-list').querySelectorAll('.cat-row')) syncRow(row);
}

function renderCatList() {
  const list = $('#cat-list');
  list.innerHTML = '';
  for (const c of categories()) {
    const on = pins.filter.has(c.id);
    const row = document.createElement('div');
    row.className = 'cat-row' + (on ? '' : ' off');
    row.dataset.id = c.id;
    row.style.setProperty('--pc', c.color || '#9e2b25');
    // fixed del-slot on every row keeps the count column aligned whether or
    // not the type is deletable; checkbox lives on the right
    row.innerHTML =
      `<span class="cat-ico">${c.icon}</span>` +
      `<span class="cat-name">${c.label}</span>` +
      `<span class="cat-count"></span>` +
      `<span class="cat-del-slot"></span>` +
      `<label class="cat-check-wrap"><input type="checkbox" class="cat-check" title="Show / hide this type"${on ? ' checked' : ''}></label>`;

    // checkbox toggles visibility for just this type; a manual edit ends the
    // temporary solo and becomes the new base selection
    row.querySelector('.cat-check').addEventListener('change', e => {
      e.stopPropagation();
      if (soloedId !== null) { e.target.checked = pins.filter.has(c.id); return; } // locked while focused
      if (e.target.checked) pins.filter.add(c.id);
      else pins.filter.delete(c.id);
      row.classList.toggle('off', !e.target.checked);
      pins.applyFilter();
      persistFilter();
    });

    if (isCustom(c.id)) {
      const slot = row.querySelector('.cat-del-slot');
      const edit = document.createElement('button');
      edit.className = 'cat-edit';
      edit.textContent = '✎';
      edit.title = 'Edit symbol, colour or name';
      edit.addEventListener('click', e => { e.stopPropagation(); editCustomType(c.id); });
      const del = document.createElement('button');
      del.className = 'cat-del';
      del.textContent = '🗑';
      del.title = 'Delete this custom type';
      del.addEventListener('click', e => { e.stopPropagation(); deleteCustomType(c.id); });
      slot.append(edit, del);
    }

    wireCatRow(row, c.id);
    list.appendChild(row);
  }
  // the "New type" button rides at the end of the list, right under the last
  // category — shaped like a row but set apart (see .cat-new-row)
  const newBtn = document.createElement('button');
  newBtn.id = 'btn-cat-new';
  newBtn.className = 'cat-new-row';
  newBtn.title = 'Create your own pin type';
  newBtn.innerHTML =
    '<span class="cat-new-ico" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg></span>' +
    '<span class="cat-new-name">New type</span>';
  newBtn.addEventListener('click', () => { catTypeCreatedCb = null; openCatTypeDialog(); });
  list.appendChild(newBtn);
  updateCatCounts();
  updateSoloUI();
}

// clicking a row shows only that type; clicking it again restores whatever
// was checked before (not everything). soloReturn remembers that base set.
let soloReturn = null;
let soloedId = null;
function toggleSolo(id) {
  if (soloedId === id) {
    pins.filter = new Set(soloReturn || pins.filter);
    soloReturn = null;
    soloedId = null;
  } else {
    if (!soloReturn) soloReturn = new Set(pins.filter);
    soloReturn.add(id);          // focusing a row keeps it visible on restore
    soloedId = id;
    pins.filter = new Set([id]);
  }
  pins.applyFilter();
  syncAllRows();
  updateSoloUI();
  persistFilter();
}

// reflect single-type focus: highlight the soloed row, show the restore hint,
// and lock the checkboxes (they mirror the focus, not a manual selection)
function updateSoloUI() {
  const list = $('#cat-list');
  list.classList.toggle('soloing', soloedId !== null);
  for (const row of list.querySelectorAll('.cat-row')) {
    const isSolo = soloedId !== null && row.dataset.id === soloedId;
    row.classList.toggle('solo', isSolo);
    row.title = isSolo ? 'Showing only this type — click it again to bring the rest back'
      : (soloedId !== null ? '' : 'Click to show only this type');
  }
}

// make sure a category's pins are visible (e.g. after adding a pin to a type
// that was hidden) — ends any single-type focus and checks the type on
function ensureCatVisible(catId) {
  if (soloedId === null && pins.filter.has(catId)) return;
  if (soloedId !== null) { pins.filter = new Set(soloReturn || pins.filter); soloReturn = null; soloedId = null; }
  pins.filter.add(catId);
  pins.applyFilter();
  syncAllRows();
  updateSoloUI();
  persistFilter();
}

// Tidy the list down to the types you are actually using: the ones with pins
// stay checked and rise to the top, the empty ones drop to the bottom and are
// unchecked. Nothing is deleted — an empty type is one paste away from being
// used again, and dragging it back up is all it takes.
//
// "Empty" follows the counts you can see rather than the raw pin list: with
// done pins hidden, a type whose pins are all checked off shows nothing and
// counts as empty, so cleaning never hides anything that was on screen.
function cleanCatList() {
  const live = new Set();
  for (const e of pins.pins.values()) {
    if (!pins.showDone && e.data.done) continue;
    live.add(e.data.cat);
  }
  const ordered = categories();
  const kept = ordered.filter(c => live.has(c.id));
  const empty = ordered.filter(c => !live.has(c.id));
  if (!kept.length) { toast('No pins to sort the types by yet.'); return; }
  if (!empty.length) { toast('Every type has pins — nothing to tidy.'); return; }

  // pressing it again on an already-tidy list shouldn't claim to have done
  // the same work twice
  const tidy = [...kept, ...empty];
  if (ordered.every((c, i) => c.id === tidy[i].id)
      && pins.filter.size === kept.length && kept.every(c => pins.filter.has(c.id))) {
    toast('Already tidy — the types with pins are the ones up top.');
    return;
  }

  setOrder(tidy.map(c => c.id));
  pins.filter = new Set(kept.map(c => c.id));
  soloReturn = null; soloedId = null;
  renderCatList();          // rebuilds in the new order, checkboxes and all
  pins.applyFilter();
  persistCats();
  persistFilter();
  toast(`${empty.length} empty type${empty.length === 1 ? '' : 's'} moved down and unchecked.`, 'ok');
}

function wireCatRow(row, id) {
  row.addEventListener('pointerdown', e => {
    if (e.target.closest('.cat-check-wrap, .cat-del, .cat-edit')) return; // let controls work
    e.preventDefault();
    const list = $('#cat-list');
    const startY = e.clientY;
    // where along the row we grabbed, so it stays under the cursor
    const grab = e.clientY - row.getBoundingClientRect().top;
    let dragging = false;

    const onMove = ev => {
      if (!dragging) {
        if (Math.abs(ev.clientY - startY) < 5) return;
        dragging = true;
        row.classList.add('dragging');
      }
      // 1) reorder against neighbours (they carry no transform, so their
      //    rects are the true layout positions)
      const others = [...list.querySelectorAll('.cat-row:not(.dragging)')];
      const before = others.find(r => {
        const b = r.getBoundingClientRect();
        return ev.clientY < b.top + b.height / 2;
      });
      if (before) list.insertBefore(row, before);
      else list.insertBefore(row, list.querySelector('.cat-new-row')); // stays above "New type"
      // 2) float the row under the cursor — clear the transform first so we
      //    measure the true (untransformed) layout position, no compounding
      row.style.transform = '';
      const top = row.getBoundingClientRect().top;
      row.style.transform = `translateY(${ev.clientY - grab - top}px)`;
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      if (dragging) {
        row.classList.remove('dragging');
        row.style.transform = '';
        setOrder([...list.querySelectorAll('.cat-row')].map(r => r.dataset.id));
        persistCats();
      } else {
        toggleSolo(id);
      }
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  });
}

let catTypeEditing = null;     // id of the custom type being edited, or null
let catTypeCreatedCb = null;   // set by the pin editor to receive a new type

// Pin types you defined in your OTHER games, deduped, so a new type can start
// from one you already made instead of rebuilding it by hand. Held here so the
// reuse dropdown's option indices map back to real types.
let reusableTypes = [];
async function collectReusableTypes() {
  const seen = new Set();
  const out = [];
  for (const g of allGames()) {
    if (g.id === game.id) continue;
    let cats;
    try { cats = await store.getMetaForGame(g.id, 'customCats'); } catch { cats = null; }
    if (!Array.isArray(cats)) continue;
    for (const c of cats) {
      if (!c || !c.label) continue;
      // same icon + name + colour from two games is one entry, not two
      const sig = `${c.icon || ''}|${c.label}|${c.color || ''}`.toLowerCase();
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push({ icon: c.icon || '📌', label: c.label, color: c.color || '#e0c37e', from: g.name });
    }
  }
  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

// fill (and reveal) the reuse dropdown — only when creating, and only if
// another game actually has types to borrow. Runs after the dialog is up so
// the read from storage never delays it opening.
async function populateReuse() {
  const field = $('#cattype-reuse-field');
  const sel = $('#cattype-reuse');
  reusableTypes = catTypeEditing ? [] : await collectReusableTypes();
  if (!reusableTypes.length) { field.hidden = true; return; }
  sel.innerHTML = '<option value="">Start from scratch…</option>'
    + reusableTypes.map((t, i) =>
        `<option value="${i}">${escapeHtml(t.icon)} ${escapeHtml(t.label)} — ${escapeHtml(t.from)}</option>`
      ).join('');
  sel.value = '';
  field.hidden = false;
}

function openCatTypeDialog() {
  catTypeEditing = null;
  $('#cattype-title').textContent = 'New pin type';
  $('#btn-cattype-save').textContent = 'Create type';
  $('#cattype-icon').value = '';
  $('#cattype-label').value = '';
  $('#cattype-color').value = '#e0c37e';
  $('#cattype-reuse-field').hidden = true;   // stays hidden until populated
  $('#dlg-cattype').showModal();
  $('#cattype-label').focus();
  populateReuse();
}

function editCustomType(id) {
  const c = catById(id);
  catTypeEditing = id;
  $('#cattype-title').textContent = 'Edit pin type';
  $('#btn-cattype-save').textContent = 'Save changes';
  $('#cattype-reuse-field').hidden = true;   // reuse is for new types only
  $('#cattype-icon').value = c.icon || '';
  $('#cattype-label').value = c.label || '';
  $('#cattype-color').value = c.color || '#e0c37e';
  $('#dlg-cattype').showModal();
  $('#cattype-label').focus();
}

function saveCatType() {
  const label = $('#cattype-label').value.trim();
  if (!label) { $('#cattype-label').focus(); return; }
  const icon = $('#cattype-icon').value.trim() || '📌';
  const color = $('#cattype-color').value;

  if (catTypeEditing) {
    updateCustomCategory(catTypeEditing, { icon, label, color });
    // re-decorate any pins already using this type
    for (const e of pins.pins.values()) if (e.data.cat === catTypeEditing) pins.update(e.data);
    catTypeEditing = null;
    persistCats();
    closeDialog('#dlg-cattype');
    renderCatList();
    toast('Pin type updated.', 'ok');
    return;
  }

  const cat = { id: 'c_' + crypto.randomUUID().slice(0, 8), icon, label, color };
  addCustomCategory(cat);
  pins.filter.add(cat.id);
  persistCats();
  persistFilter();
  $('#dlg-cattype').close();
  renderCatList();
  // if launched from the pin editor, hand the new type back to be selected
  if (catTypeCreatedCb) { const cb = catTypeCreatedCb; catTypeCreatedCb = null; cb(cat); }
  toast('New pin type added.', 'ok');
}

async function deleteCustomType(id) {
  if (!await confirmDialog('Any pins using it become “Other”.',
    { title: 'Delete this pin type?', okLabel: 'Delete' })) return;
  for (const e of [...pins.pins.values()]) {
    if (e.data.cat === id) {
      e.data.cat = 'other';
      pins.update(e.data);
      persistPin(e.data);
    }
  }
  removeCustomCategory(id);
  pins.filter.delete(id);
  pins.filter.add('other');
  await persistCats();
  persistFilter();
  renderCatList();
}

// ------------------------------------------------- manual pin placement

let placing = false;
let ghostPin = null;
let placeClickCb = null;   // where the next map click goes (null = new pin)
let placeCancelCb = null;
// The grid cell the ghost is currently sitting in, or null out on the map.
// Carrying the ghost to the rim is what makes the pin a persistent one — there
// is nothing to set beforehand, and the square ghost in a lit cell says so
// before you commit to it.
let placeCell = null;

function onPlacingMove(e) {
  if (!ghostPin) return;
  // over the Cancel button the ghost fades out (and smoothly back on leave)
  ghostPin.classList.toggle('ghost-hidden', !!e.target.closest('#btn-add-pin'));
  // out at the rim the grid surfaces under the ghost and the ghost steps into
  // the nearest free cell; back over the map it's an ordinary pin again
  placeCell = (!placeClickCb && pins.grid.contains(e.clientX, e.clientY))
    ? pins.snapCell(e.clientX, e.clientY) : null;
  if (placeCell) {
    if (!pins.grid.shown) pins.grid.show();
    pins.grid.highlight(placeCell);
  } else if (pins.grid.shown) {
    pins.grid.hide();
  }
  ghostPin.classList.toggle('ghost-fixed', !!placeCell);
  ghostPin.querySelector('.pin-ico').textContent = placeCell ? '📌' : '📍';
  const p = placeCell || { x: e.clientX, y: e.clientY };
  ghostPin.style.transform = `translate(${p.x}px, ${p.y}px)`;
}

// where the pointer went down, so a pan can be told from a click
let placeDownAt = null;
function onPlacingDown(e) { placeDownAt = { x: e.clientX, y: e.clientY }; }

function onPlacingClick(e) {
  // clicks on chrome (toolbar, sidebar, dialogs, sliders) don't place a pin
  if (e.target.closest('#toolbar, #cat-bar, #map-opacity, #place-bar, #bg-tool, dialog, .toast')) return;
  // Dragging the map while holding a pin is panning to see where the pin
  // should go — and the click that ends the drag must not drop it wherever
  // you happened to let go. A threshold rather than any movement at all,
  // because a plain click still wobbles a pixel or two.
  const moved = placeDownAt && Math.hypot(e.clientX - placeDownAt.x, e.clientY - placeDownAt.y) > 5;
  placeDownAt = null;
  if (moved) return;
  e.preventDefault();
  e.stopPropagation();
  const m = view.screenToMap(e.clientX, e.clientY);
  const cb = placeClickCb;
  const cell = cb ? null : placeCell;
  placeClickCb = null;
  placeCancelCb = null;   // this is a completion, not a cancel
  stopPlacing();
  if (cb) cb(m); else createManualPin(m.x, m.y, cell);
}

// right-click anywhere cancels placing (same as Esc) instead of opening the
// browser's context menu
function onPlacingContext(e) {
  e.preventDefault();
  e.stopPropagation();
  stopPlacing();
}

// `onPlace` takes over what a map click does (the custom-game "click your
// player" step); without it a click creates a pin as usual.
function startPlacing(onPlace = null, { toast: withToast = true, onCancel = null } = {}) {
  if (placing) return;
  placing = true;
  placeClickCb = onPlace;
  placeCancelCb = onCancel;
  pins.suppressHover = true; // don't pop other pins' cards while placing
  ghostPin = document.createElement('div');
  ghostPin.className = 'pin ghost-pin';
  ghostPin.style.setProperty('--pc', '#e0c37e');
  ghostPin.innerHTML = '<span class="pin-ico">📍</span>';
  document.body.appendChild(ghostPin);
  placeCell = null;
  // only a plain new pin can go to the rim — the "click your player" step is
  // always a spot on the map
  if (!onPlace) pins.grid.build();
  placeDownAt = null;
  document.addEventListener('pointermove', onPlacingMove);
  document.addEventListener('pointerdown', onPlacingDown, true);
  // capture so the map's own handlers don't also react to the placing click
  document.addEventListener('click', onPlacingClick, true);
  document.addEventListener('contextmenu', onPlacingContext, true);
  document.body.classList.add('placing-mode');
  const btn = $('#btn-add-pin');
  btn.classList.add('active');
  btn.querySelector('.add-pin-ico').textContent = '✕';
  btn.querySelector('.add-pin-label').textContent = 'Cancel';
  btn.dataset.tip = 'Click the map to drop the pin — or right-click / Esc to cancel';
  if (withToast) {
    toast(onPlace
      ? 'Click the spot on the map to drop your pin. Right-click or Esc to cancel.'
      : 'Click the spot on the map to drop your pin — or take it out to the edge of the screen to keep it in sight. Right-click or Esc to cancel.');
  }
}

function stopPlacing() {
  if (!placing) return;
  placing = false;
  const cancelled = placeCancelCb;
  placeClickCb = null;
  placeCancelCb = null;
  pins.suppressHover = false;
  placeDownAt = null;
  document.removeEventListener('pointermove', onPlacingMove);
  document.removeEventListener('pointerdown', onPlacingDown, true);
  document.removeEventListener('click', onPlacingClick, true);
  document.removeEventListener('contextmenu', onPlacingContext, true);
  if (ghostPin) { ghostPin.remove(); ghostPin = null; }
  pins.grid.hide();
  placeCell = null;
  document.body.classList.remove('placing-mode');
  const btn = $('#btn-add-pin');
  btn.classList.remove('active');
  btn.querySelector('.add-pin-ico').textContent = '📍';
  btn.querySelector('.add-pin-label').textContent = 'Add pin';
  btn.dataset.tip = 'Add a pin — click, then click the spot on the map';
  hidePlaceBar();
  if (cancelled) cancelled();
}

// Resolves with the pin's data, or null if the editor was cancelled.
// A `cell` — the edge-grid cell the ghost was standing in — makes it a
// persistent pin: it is anchored to that fraction of the window instead of to
// the spot on the map, so it holds its place through every pan and zoom.
async function createManualPin(x, y, cell = null) {
  const held = takeHeldShot();  // a picture pasted before this pin existed
  const data = {
    id: crypto.randomUUID(),
    ...(cell ? { fixed: true, ...fixedAnchor(cell.x, cell.y) } : { x, y }),
    // the map layer it stands on (a persistent pin belongs to the screen, so
    // it carries the field harmlessly and is never dimmed by it)
    layer: workLayerId(),
    cat: 'other', note: '', done: false, img: held,
    created: Date.now(),
  };
  pins.add(data, { select: true });
  pins.lastPlacedId = data.id;
  if (held) toast('The picture you kept earlier is on this pin.', 'ok');
  const edit = await openPinEditor(data, true);
  if (edit) {
    applyPinEdit(data, edit);
    pins.update(data);
    persistPin(data);
    ensureCatVisible(data.cat);
    return data;
  }
  // cancelled — the pin was only provisional, so it shouldn't stick around.
  // The waiting picture goes back to waiting rather than vanishing with it
  // (unless the editor was used to swap it out for a different one).
  pins.remove(data.id);
  if (held && data.img === held) setHeldShot(held);
  return null;
}

// ------------------------------------------------- sidebar resize / opacity

function wireSidebarResize() {
  const bar = $('#cat-bar');
  const handle = $('#cat-bar-resize');
  handle.addEventListener('pointerdown', e => {
    e.preventDefault();
    const startX = e.clientX, startW = bar.offsetWidth;
    const onMove = ev => {
      const w = Math.max(176, Math.min(560, startW + (ev.clientX - startX)));
      bar.style.width = w + 'px';
      syncCatBarVar();   // the layer panel sits just outside this edge
    };
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      store.putMeta('catBarWidth', bar.offsetWidth);
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  });
}

// show the big "paste your first map" prompt only while nothing's revealed yet
function updateEmptyHint() {
  $('#empty-hint').classList.toggle('hidden', !layers.isBlank());
  positionEmptyHint();
  scheduleStorageCheck();   // the map just gained (or lost) its content
}

// anchor the empty prompt to the map's centre so it pans/zooms with the map
// instead of floating fixed on screen
function positionEmptyHint() {
  const el = $('#empty-hint');
  if (!el || el.classList.contains('hidden')) return;
  const s = view.mapToScreen(world.width / 2, world.height / 2);
  el.style.left = s.x + 'px';
  el.style.top = s.y + 'px';
}

// the help dialog is a one-at-a-time stepper (Back / Next, Next -> "Got it"
// on the last slide closes it)
let helpGoto = () => {};
function wireHelpStepper() {
  const dlg = $('#dlg-help');
  // slides marked for the other kind of game don't apply here — automatic
  // placement and hand placement are different instructions
  const want = game.builtin ? 'builtin' : 'custom';
  const slides = [...dlg.querySelectorAll('.help-slide')].filter(s => {
    const only = s.dataset.for;
    if (only && only !== want) { s.remove(); return false; }
    return true;
  });
  // renumber the eyebrows so the steps read 1..n whichever set is showing
  slides.forEach((s, k) => {
    const eb = s.querySelector('.help-eyebrow');
    if (eb && !eb.classList.contains('tip')) eb.textContent = `Step ${k + 1}`;
  });
  // an example image that fails to load (e.g. an asset not added yet) hides its
  // figure rather than showing a broken-image icon — cover both a later error
  // and one that already failed before this ran
  for (const img of dlg.querySelectorAll('.help-fig img')) {
    const hide = () => { const f = img.closest('.help-fig'); if (f) f.style.display = 'none'; };
    img.addEventListener('error', hide);
    if (img.complete && img.naturalWidth === 0) hide();
  }
  const back = $('#help-back'), next = $('#help-next'), dotsWrap = $('#help-dots');
  dotsWrap.innerHTML = slides.map(() => '<span class="help-dot"></span>').join('');
  const dots = [...dotsWrap.children];
  let i = 0;
  helpGoto = n => {
    i = Math.max(0, Math.min(slides.length - 1, n));
    slides.forEach((s, k) => s.classList.toggle('on', k === i));
    dots.forEach((d, k) => d.classList.toggle('on', k === i));
    back.disabled = i === 0;
    next.textContent = i === slides.length - 1 ? 'Got it' : 'Next';
    dlg.scrollTop = 0;
  };
  back.addEventListener('click', () => helpGoto(i - 1));
  next.addEventListener('click', () => i === slides.length - 1 ? closeDialog(dlg) : helpGoto(i + 1));
  dots.forEach((d, k) => d.addEventListener('click', () => helpGoto(k)));
}
function openHelp() {
  helpGoto(0);
  $('#dlg-help').showModal();
}

function applyMapOpacity(pct) {
  $('#map-canvas').style.opacity = pct / 100;
  $('.op-val').textContent = pct + '%';
}

function wireOpacitySlider() {
  const range = $('#opacity-range');
  range.addEventListener('input', () => applyMapOpacity(+range.value));
  range.addEventListener('change', () => store.putMeta('mapOpacity', +range.value));
}

// ------------------------------------------------------ background colour

// The canvas shows this wherever nothing has been pasted. It is a view
// setting, not map data: nothing composited is touched, so changing it back
// costs nothing and an export carries your choice without baking it in.

// worth having without reaching for the picker: the default void, true black,
// and the grounds that maps which aren't drawn on a black void tend to sit on
const BG_PRESETS = ['#05060a', '#000000', '#101826', '#1b1712', '#3a3f4b', '#e8e2d4'];

let bgColor = DEFAULT_BG;

function setBgColor(hex, { persist = true } = {}) {
  hex = String(hex || '').trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(hex)) return;
  bgColor = hex;
  view.bgColor = hex;
  view.requestRender();
  $('#bg-swatch').style.background = hex;
  $('#bg-color').value = hex;
  for (const sw of $('#bg-presets').children) sw.classList.toggle('on', sw.dataset.color === hex);
  if (persist) store.putMeta('bgColor', hex);
}

function closeBgPop() {
  $('#bg-pop').classList.add('hidden');
  $('#bg-tool').classList.remove('open');
  document.removeEventListener('pointerdown', onBgOutside, true);
  document.removeEventListener('keydown', onBgKey, true);
}
function onBgOutside(e) { if (!e.target.closest('#bg-tool')) closeBgPop(); }
function onBgKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeBgPop(); } }

function openBgPop() {
  $('#bg-pop').classList.remove('hidden');
  $('#bg-tool').classList.add('open');
  document.addEventListener('pointerdown', onBgOutside, true);
  document.addEventListener('keydown', onBgKey, true);
}

function wireBgTool() {
  const presets = $('#bg-presets');
  for (const c of BG_PRESETS) {
    const sw = document.createElement('button');
    sw.className = 'bgp-sw';
    sw.dataset.color = c;
    sw.style.background = c;
    sw.title = c;
    sw.addEventListener('click', () => setBgColor(c));
    presets.appendChild(sw);
  }

  $('#btn-bg').addEventListener('click', () => {
    $('#bg-pop').classList.contains('hidden') ? openBgPop() : closeBgPop();
  });

  const input = $('#bg-color');
  // follow the picker live, and only write it down once you settle
  input.addEventListener('input', () => setBgColor(input.value, { persist: false }));
  input.addEventListener('change', () => setBgColor(input.value));

  $('#btn-bg-reset').addEventListener('click', () => setBgColor(DEFAULT_BG));

  // The eyedropper is the point of this for a game whose map isn't on a black
  // void: take the colour from the screenshot's own background and the pastes
  // stop looking like rectangles. Chromium-only, so the button goes away
  // entirely where it wouldn't work rather than failing when pressed.
  const pick = $('#btn-bg-pick');
  if (!window.EyeDropper) {
    pick.remove();
  } else {
    pick.addEventListener('click', async () => {
      try {
        const { sRGBHex } = await new EyeDropper().open();
        setBgColor(sRGBHex);
      } catch {
        // dismissed with Esc — picking nothing isn't a failure worth a toast
      }
    });
  }
}

// tell the user how to open their OS emoji keyboard in emoji-friendly fields
function emojiKeyboardTip() {
  const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
  return isMac
    ? 'Tip: press Ctrl + Cmd + Space to open the emoji keyboard.'
    : 'Tip: press Win + . (period) to open the emoji keyboard.';
}

// the same tip as markup: key chips inside a highlighted callout (used where
// picking an emoji is the whole point, so it must not be overlooked)
function emojiKeyboardTipHtml() {
  const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
  const keys = isMac
    ? '<span class="kbd">Ctrl</span> + <span class="kbd">Cmd</span> + <span class="kbd">Space</span>'
    : '<span class="kbd">Win</span> + <span class="kbd">.</span>';
  return `<span class="emoji-tip-ico">😀</span><span>Pick any emoji as the icon — press ${keys} to open the emoji keyboard.</span>`;
}

// ----------------------------------------------------------------- toolbar

function buildToolbar() {
  renderCatList();
  $('#btn-cat-all').addEventListener('click', () => {
    for (const c of categories()) pins.filter.add(c.id);
    soloReturn = null; soloedId = null;
    pins.applyFilter();
    syncAllRows();
    updateSoloUI();
    persistFilter();
  });
  $('#btn-cat-clean').addEventListener('click', cleanCatList);
  $('#btn-cat-none').addEventListener('click', () => {
    pins.filter.clear();
    soloReturn = null; soloedId = null;
    pins.applyFilter();
    syncAllRows();
    updateSoloUI();
    persistFilter();
  });
  $('#pin-note-hint').textContent = emojiKeyboardTip();
  $('#cattype-hint').innerHTML = emojiKeyboardTipHtml();
  $('#cattype-hint').classList.add('emoji-tip');
  $('#btn-add-pin').addEventListener('click', () => placing ? stopPlacing() : startPlacing());
  $('#pin-keep').addEventListener('change', syncKeepRow);

  $('#held-shot-map').addEventListener('click', heldToMap);
  $('#held-shot-x').addEventListener('click', () => {
    clearHeldShot();
    toast('Waiting picture thrown away.');
  });
  // click the thumbnail to see it full size — so you can check it's the right
  // one before it lands on a pin
  $('#held-shot-img').addEventListener('click', () => heldShot && showLightbox(heldShot.url));

  // dragging a file over the slot can't light it up through :hover, so say it
  // will take the drop the same way hovering does
  for (const el of [$('#shot-slot'), $('#held-shot')]) {
    el.addEventListener('dragenter', () => el.classList.add('over'));
    el.addEventListener('dragover', () => el.classList.add('over'));
    el.addEventListener('dragleave', () => el.classList.remove('over'));
    el.addEventListener('drop', () => el.classList.remove('over'));
  }

  $('#btn-game').addEventListener('click', () => {
    $('#game-menu').classList.contains('hidden') ? openGameMenu() : closeGameMenu();
  });
  $('#game-hint').innerHTML = emojiKeyboardTipHtml();
  $('#game-hint').classList.add('emoji-tip');
  $('#btn-game-save').addEventListener('click', saveGameDialog);
  $('#btn-game-cancel').addEventListener('click', () => { gameEditing = null; closeDialog('#dlg-game'); });
  $('#dlg-game').addEventListener('cancel', e => { e.preventDefault(); gameEditing = null; closeDialog('#dlg-game'); });
  $('#game-name').addEventListener('keydown', e => { if (e.key === 'Enter') saveGameDialog(); });

  wireSidebarResize();
  wireOpacitySlider();
  wireBgTool();
  $('#btn-cattype-save').addEventListener('click', saveCatType);
  $('#btn-cattype-cancel').addEventListener('click', () => { catTypeCreatedCb = null; closeDialog('#dlg-cattype'); });
  // picking a type from another game just prefills the fields — you still
  // hit Create, and can tweak the icon/name/colour first
  $('#cattype-reuse').addEventListener('change', e => {
    const t = reusableTypes[Number(e.target.value)];
    if (!t) return;
    $('#cattype-icon').value = t.icon;
    $('#cattype-label').value = t.label;
    $('#cattype-color').value = t.color;
    $('#cattype-label').focus();
  });
  $('#dlg-cattype').addEventListener('cancel', e => { e.preventDefault(); catTypeCreatedCb = null; closeDialog('#dlg-cattype'); });
  $('#cattype-label').addEventListener('keydown', e => { if (e.key === 'Enter') saveCatType(); });

  $('#show-done').addEventListener('change', e => {
    pins.showDone = e.target.checked;
    pins.applyFilter();
    store.putMeta('showDone', e.target.checked);
  });

  $('#btn-region').addEventListener('click', startRegionMove);

  $('#btn-halve').addEventListener('click', halveDetail);
  $('#btn-add-layer').addEventListener('click', addLayer);
  $('#btn-layer-save').addEventListener('click', saveLayerDialog);
  $('#btn-layer-cancel').addEventListener('click', () => { layerEditing = null; closeDialog('#dlg-layer'); });
  $('#dlg-layer').addEventListener('cancel', e => { e.preventDefault(); layerEditing = null; closeDialog('#dlg-layer'); });
  $('#layer-name').addEventListener('keydown', e => { if (e.key === 'Enter') saveLayerDialog(); });

  $('#btn-reveal').addEventListener('click', e => {
    view.debugReveal = !view.debugReveal;
    e.currentTarget.classList.toggle('active', view.debugReveal);
    view.requestRender();
  });

  // fade all pasted backgrounds on the current composite (undoable)
  $('#btn-clean').addEventListener('click', () => {
    if (explored.isBlank()) { toast('Nothing to clean yet — paste a screenshot first.'); return; }
    snapshotForUndo();
    spinner(true, 'Cleaning the map…');
    // let the spinner paint before the synchronous pixel work blocks the thread
    setTimeout(() => {
      try {
        explored.cleanBackground();
        toast('Map cleaned — backgrounds faded, rooms and names kept.', 'ok', { label: 'Undo', fn: undoLast });
      } catch (e) {
        console.error(e);
        toast('Cleaning failed: ' + e.message, 'error');
      }
      spinner(false);
    }, 30);
  });

  $('#btn-export').addEventListener('click', exportAll);
  $('#btn-sn-export').addEventListener('click', exportAll);
  // hiding it settles nothing, so it comes back next visit
  $('#btn-sn-hide').addEventListener('click', () => {
    noteDismissed = true;
    $('#storage-note').classList.add('hidden');
  });
  $('#btn-import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', e => {
    if (e.target.files[0]) importAll(e.target.files[0]);
    e.target.value = '';
  });

  $('#btn-help').addEventListener('click', openHelp);
  wireHelpStepper();

  // start the composited map over (e.g. after misaligned pastes) without
  // touching the pins — their pictures, notes and types all stay. The scale
  // calibration is cleared too: a bad calibration may be exactly why the
  // map needs redoing, and the first fresh paste re-measures it anyway.
  $('#btn-clear-map').addEventListener('click', async () => {
    // one layer at a time: the layers are separate maps, and wiping the ones
    // you aren't even looking at is not what this button has ever meant
    const many = layers.count > 1;
    if (!await confirmDialog(
      (many ? `Only “${layers.current.name}” is erased — the other layers are untouched. ` : '')
        + 'All pins (with their pictures and notes) are kept.',
      { title: many ? `Erase “${layers.current.name}”?` : 'Erase the revealed map?',
        okLabel: many ? 'Clear this layer' : 'Clear map' })) return;
    snapshotForUndo();
    explored.clear();
    store.putMeta(fogKey(layers.currentId), null);
    learnedScale = null;
    scaleTrusted = false;
    scaleSamples = [];
    scaleHistory = [];
    store.putMeta('scale', null);
    store.putMeta('scaleTrusted', false);
    store.putMeta('scaleSamples', []);
    store.putMeta('scaleHistory', []);
    toast('Map cleared — pins kept. Paste screenshots to rebuild it.', 'ok', { label: 'Undo', fn: undoLast });
  });

  $('#btn-reset').addEventListener('click', async () => {
    if (!await confirmDialog('This erases ALL revealed map and pins. Consider exporting a backup first.',
      { title: 'Reset everything?', okLabel: 'Reset everything' })) return;
    await store.clearPins();
    await store.clearMeta();
    clearHeldShot({ persist: false }); // its key went with clearMeta
    pins.removeAll();
    dropAllFogSavers();
    await layers.reset();               // back to one empty base layer
    applyCurrentLayer();
    lastUndo = null;
    setCustomCategories([]);
    setOrder([]);
    pins.filter = new Set(categories().map(c => c.id));
    soloReturn = null; soloedId = null;
    persistFilter();
    renderCatList();
    toast('Everything reset.');
  });
}

// -------------------------------------------------------------------- init

async function init() {
  // which game are we mapping? Everything below (pins, map, pin types,
  // calibration) is stored per game — see store.js.
  await loadGames();
  game = gameById(await currentGameId());
  setStoreGame(game.id);
  await loadLayouts(game.id);
  refreshPreparedMarker();

  if (game.builtin) {
    mapImage = await loadImage('assets/map.png');
    world = { width: mapImage.width, height: mapImage.height };
  } else {
    // a game saved before worlds had a starting size has no w/h — without the
    // fallback its canvas comes out 0×0 and nothing renders at all
    world = { width: game.w || START_SIZE.w, height: game.h || START_SIZE.h };
  }
  // The map is a stack of layers (usually one). Everything a layer needs to
  // look and behave like this game's map is applied here, so a layer added
  // later gets exactly what the ones loaded at startup got.
  layers = new LayerStack((ex, layer) => {
    // the background fade only knows what Silksong's map looks like — a game
    // added by hand keeps its screenshots exactly as they were taken
    ex.fadeBackground = !!game.builtin;
    if (mapImage) ex.setReference(mapImage); // guides the bg fade (never shown)
    // loading a layer's blob counts as a change; there is nothing to redraw or
    // save until the app is actually up
    ex.onChange = () => {
      if (!booted) return;
      view.requestRender(); saveFogOf(layer); updateEmptyHint();
    };
  });
  // how finely this map is kept (see halveDetail) — needed BEFORE the layers
  // exist, since it decides how big each one's canvas is
  const savedDetail = await store.getMeta('detail');
  await layers.load(world, typeof savedDetail === 'number' ? savedDetail : 1);
  explored = layers.explored;
  view = new MapView($('#map-canvas'), world, explored, mapImage);
  view.layers = layers.list;
  view.currentLayerId = layers.currentId;
  // a world with no chosen size has no far side to be held against — panning
  // is limited only by keeping some of the map on screen (see _clampView)
  view.growable = !game.builtin;
  view.onPlacementChanged = rect => {
    updatePlaceSize(rect);
    positionPlaceTools();
    if (placementMoveCb) placementMoveCb(rect);
  };

  // category config must be loaded before the filter set is built
  setCustomCategories((await store.getMeta('customCats')) || []);
  setOrder((await store.getMeta('catOrder')) || []);

  pins = new PinManager($('#pin-layer'), $('#pin-top'), view, {
    onChange: persistPin,
    onLightbox: showLightbox,
    onPinsChanged: () => { updateCatCounts(); scheduleStorageCheck(); },
    onRequestAttach: data => {
      pins.setAwaiting(data.id);
      showAwaitDialog('Paste the screenshot for this pin',
        'Paste it with <span class="kbd">Ctrl+V</span> — it replaces the pin\'s current picture. This dialog waits for your paste.',
        'Cancel');
    },
    onEdit: async data => {
      const edit = await openPinEditor(data, false);
      if (!edit) return;
      applyPinEdit(data, edit);
      pins.update(data);
      persistPin(data);
      ensureCatVisible(data.cat);
    },
    onDelete: async data => {
      if (!await confirmDialog('This removes the pin and its attached picture.',
        { title: 'Delete this pin?', okLabel: 'Delete' })) return;
      pins.remove(data.id);
      store.deletePin(data.id);
    },
  });

  pins.currentLayer = layers.count > 1 ? layers.currentId : null;
  view.onViewChanged = () => { pins.syncPositions(); positionEmptyHint(); positionPlaceTools(); saveView(); };

  // restore saved state
  learnedScale = (await store.getMeta('scale')) || null;
  scaleTrusted = !!(await store.getMeta('scaleTrusted'));
  scaleSamples = (await store.getMeta('scaleSamples')) || [];
  scaleHistory = (await store.getMeta('scaleHistory')) || [];
  // `alignSizeMode` was a short-lived four-way picker; anything but its
  // "keep" meant resizing was allowed
  const savedMode = await store.getMeta('alignSizeMode');
  alignCanScale = savedMode ? savedMode !== 'keep' : !!(await store.getMeta('alignScale'));
  const savedBar = await store.getMeta('alignMinCover');
  if (typeof savedBar === 'number') alignMinCover = savedBar;
  const savedHeld = await store.getMeta('heldShot');
  if (savedHeld) setHeldShot(savedHeld, { persist: false });
  const savedView = await store.getMeta('view');
  if (savedView) {
    view.scale = savedView.scale;
    view.ox = savedView.ox;
    view.oy = savedView.oy;
    view.requestRender();
  }
  for (const p of await store.getAllPins()) pins.add(p);

  // restore the show-done preference before the first filter pass
  const savedShowDone = await store.getMeta('showDone');
  if (savedShowDone != null) {
    pins.showDone = savedShowDone;
    $('#show-done').checked = savedShowDone;
  }
  // restore which types are checked (visible)
  const savedFilter = await store.getMeta('catFilter');
  if (Array.isArray(savedFilter)) {
    const valid = new Set(categories().map(c => c.id));
    pins.filter = new Set(savedFilter.filter(id => valid.has(id)));
  }
  pins.applyFilter();

  // restore sidebar width + map opacity
  const savedW = await store.getMeta('catBarWidth');
  if (savedW) $('#cat-bar').style.width = savedW + 'px';
  watchCatBarWidth();
  const savedOpacity = await store.getMeta('mapOpacity');
  if (savedOpacity != null) { $('#opacity-range').value = savedOpacity; applyMapOpacity(savedOpacity); }

  booted = true;
  buildToolbar();
  applyGameChrome();
  renderLayerBar();
  syncDetailButton();
  // the backdrop this game was left on (the swatches are built by now)
  setBgColor((await store.getMeta('bgColor')) || DEFAULT_BG, { persist: false });
  if (game.builtin) loadLabels(); // warm the area-name table for OCR matching
  updateEmptyHint();

  if (layers.isBlank() && !(await store.getMeta('helped'))) {
    openHelp();
    store.putMeta('helped', true);
  }

  // Ask to keep this origin's data before anything else can go wrong, then say
  // where things stand. Both are off the critical path — a browser that won't
  // answer must not stop the app starting.
  requestPersistence()
    .then(ok => { dataProtected = ok; return refreshStorageSafety(); })
    .catch(() => {});

  // debug / testing hooks
  window.__ssmc = {
    view, get explored() { return explored; }, get pins() { return pins; },
    mapImage, world,
    get game() { return game; },
    get layers() { return layers; },
    selectLayer, addLayer, halveDetail,
    handleImageBlob: (blob, type) =>
      type === 'map' ? handleMapScreenshot(blob)
      : type === 'env' ? handleEnvScreenshot(blob)
      : type === 'place' ? handleManualPlace(blob)
      : handleFullMap(blob),
    routePaste,
    undoLast,
    dropPoint,
    // the learned sizes, and the two functions that keep them — the shortlist
    // decides how much work every auto-align does, so it wants to be checkable
    get scaleHistory() { return scaleHistory; },
    set scaleHistory(v) { scaleHistory = v; },
    rememberScale,
    scaleShortlist,
  };
}

init().catch(err => {
  console.error(err);
  toast('Failed to start: ' + err.message, 'error');
});
