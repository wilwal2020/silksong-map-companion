// Screenshot layouts: what a full-screen screenshot of a game's map screen
// looks like, and which parts of it are not map.
//
// A screenshot of the whole screen carries the game's UI along with the map —
// a HUD, a legend, button prompts, the area title. You set a layout up once,
// from one example screenshot, by drawing boxes over those parts. From then on
// any map screenshot of EXACTLY that size has the boxes cut out (made
// see-through, so they cover nothing already on your map) before it is placed.
//
// The size is the whole test: a full-screen screenshot is always the size of
// your screen, and a hand snip practically never is. One layout per size, so
// playing at 1080p one day and 1440p the next just means two layouts.
//
// Layouts are a setting of the game, like its name, not part of its map: they
// live under one app-wide key (see store.js GLOBAL_KEYS), so Reset and Clear
// map leave them alone.

import { store } from './store.js';

const KEY = 'screenLayouts';      // { [gameId]: Layout[] }
// The example is kept at full size: a player marker boxed on it later is cut
// out of it, and a shrunk copy would hand the marker finder a blurred marker.
const SAMPLE_MAX = 4096;
const MARKER_KEY = 'playerMarkers';  // { [gameId]: { png, box, w, h, shot, at, updated } }

// Layout: { id, w, h, cuts: [{x, y, w, h}] in that screenshot's pixels,
//           on: bool, sample: Blob (a small JPEG of the example), updated }

let all = {};
let markers = {};
let gameId = 'silksong';

export async function loadLayouts(id) {
  gameId = id;
  const saved = await store.getGlobal(KEY);
  all = saved && typeof saved === 'object' ? saved : {};
  const m = await store.getGlobal(MARKER_KEY);
  markers = m && typeof m === 'object' ? m : {};
}

// ------------------------------------------------------- the player marker

// What this game's player marker looks like: a crop of an example screenshot
// (the box you drew plus a margin of ground — see marker.js cropMarker), with
// `box` = where your box sits inside it, and w/h = the size of the
// screenshot it came from. That screenshot is kept too, as `shot`, with your
// box on it at `at` — the marker tab shows it again, to box afresh. (A marker
// saved before the tab existed has no shot.)
export function playerMarker() { return markers[gameId] || null; }

export async function savePlayerMarker(m) {
  markers[gameId] = { ...m, updated: Date.now() };
  await store.putGlobal(MARKER_KEY, markers);
}

export async function deletePlayerMarker() {
  delete markers[gameId];
  await store.putGlobal(MARKER_KEY, markers);
}

export function layouts() { return all[gameId] || []; }

function persist() { return store.putGlobal(KEY, all); }

export async function saveLayout(l) {
  const list = layouts().filter(x => x.id !== l.id && !(x.w === l.w && x.h === l.h));
  list.push({ ...l, updated: Date.now() });
  list.sort((a, b) => b.w * b.h - a.w * a.h);
  all[gameId] = list;
  await persist();
}

export async function deleteLayout(id) {
  all[gameId] = layouts().filter(l => l.id !== id);
  await persist();
}

export async function setLayoutOn(id, on) {
  all[gameId] = layouts().map(l => (l.id === id ? { ...l, on } : l));
  await persist();
}

// replace this game's layouts wholesale (import)
export async function replaceLayouts(list) {
  all[gameId] = list;
  await persist();
}

// a deleted game takes its layouts with it
export async function forgetGameLayouts(id) {
  if (all[id]) { delete all[id]; await persist(); }
  if (markers[id]) { delete markers[id]; await store.putGlobal(MARKER_KEY, markers); }
}

export function layoutFor(w, h) {
  return layouts().find(l => l.on !== false && l.w === w && l.h === h) || null;
}

export function layoutForSize(w, h) {
  return layouts().find(l => l.w === w && l.h === h) || null;
}

// The bitmap with the layout's boxes made see-through, or the bitmap itself
// when no layout matches its size. The caller's bitmap is closed when a new
// one is returned in its place.
export async function cutBitmap(bitmap) {
  const l = layoutFor(bitmap.width, bitmap.height);
  if (!l || !l.cuts.length) return { bitmap, layout: null };
  const c = document.createElement('canvas');
  c.width = bitmap.width; c.height = bitmap.height;
  const x = c.getContext('2d');
  x.drawImage(bitmap, 0, 0);
  for (const r of l.cuts) x.clearRect(r.x, r.y, r.w, r.h);
  const out = await createImageBitmap(c);
  bitmap.close?.();
  return { bitmap: out, layout: l };
}

// the kept example: small, since it is only ever shown in the editor
export async function makeSample(bitmap) {
  const k = Math.min(1, SAMPLE_MAX / bitmap.width);
  const c = document.createElement('canvas');
  c.width = Math.round(bitmap.width * k);
  c.height = Math.round(bitmap.height * k);
  c.getContext('2d').drawImage(bitmap, 0, 0, c.width, c.height);
  return new Promise(res => c.toBlob(res, 'image/jpeg', 0.85));
}

export const newLayoutId = () => 'sl_' + crypto.randomUUID().slice(0, 8);

// ------------------------------------------------------------- the editor

// Draws the example with its boxes on a canvas and lets you draw, move,
// resize and delete them. Works in the screenshot's own pixels throughout;
// only the drawing is scaled to fit.
const HANDLE = 9;      // screen px: how close to an edge/corner grabs it
const SNAP = 14;       // screen px: how close to the image border snaps to it
const MIN_BOX = 4;     // image px: anything smaller was a click, not a box

export class LayoutEditor {
  constructor(canvas, { onChange } = {}) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.onChange = onChange || (() => {});
    this.img = null;        // the example (bitmap or image)
    this.w = 0; this.h = 0; // the screenshot's real size
    this.cuts = [];
    this.marker = null;     // the box round the player marker, if one is drawn
    this.mode = 'cut';      // 'cut' draws boxes to cut out, 'marker' the marker box
    this.sel = -1;
    this.preview = false;
    this.drag = null;
    this._hatch = null;
    this._checker = null;

    canvas.addEventListener('pointerdown', e => this._down(e));
    canvas.addEventListener('pointermove', e => this._move(e));
    canvas.addEventListener('pointerup', e => this._up(e));
    canvas.addEventListener('pointercancel', e => this._up(e));
    canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      const i = this._hit(this._pt(e)).i;
      if (i >= 0) this.remove(i);
    });
    // the stage it sits in decides its size, so watch that, not the canvas
    new ResizeObserver(() => this.render()).observe(canvas.parentElement);
  }

  load(img, w, h, cuts, marker = null) {
    this.img = img;
    this.w = w; this.h = h;
    this.cuts = cuts.map(r => ({ ...r }));
    this.marker = marker ? { ...marker } : null;
    this.sel = -1;
    this.drag = null;
    this.render();
  }

  // the boxes the current tool works on
  get boxes() { return this.mode === 'marker' ? (this.marker ? [this.marker] : []) : this.cuts; }

  setMode(mode) {
    this.mode = mode;
    this.sel = -1;
    this.drag = null;
    this.render();
  }

  remove(i = this.sel) {
    if (this.mode === 'marker') {
      if (!this.marker) return;
      this.marker = null;
      this.sel = -1;
      this.render();
      this.onChange();
      return;
    }
    if (i < 0 || i >= this.cuts.length) return;
    this.cuts.splice(i, 1);
    this.sel = -1;
    this.render();
    this.onChange();
  }

  clear() {
    this.cuts = [];
    this.sel = -1;
    this.render();
    this.onChange();
  }

  // screen px per image px
  get k() { return this.cv.width / (this.w || 1); }

  _pt(e) {
    const b = this.cv.getBoundingClientRect();
    const sx = this.cv.width / b.width;
    return { x: (e.clientX - b.left) * sx / this.k, y: (e.clientY - b.top) * sx / this.k };
  }

  // which box (and which part of it) is under p — the selected one first, so
  // a handle of the box you're working on wins over a box underneath it
  _hit(p) {
    const t = HANDLE / this.k * (devicePixelRatio || 1);
    const list = this.boxes;
    const order = [...list.keys()].reverse();
    if (this.sel >= 0) order.unshift(this.sel);
    for (const i of order) {
      const r = list[i];
      if (p.x < r.x - t || p.x > r.x + r.w + t || p.y < r.y - t || p.y > r.y + r.h + t) continue;
      const L = Math.abs(p.x - r.x) <= t, R = Math.abs(p.x - (r.x + r.w)) <= t;
      const T = Math.abs(p.y - r.y) <= t, B = Math.abs(p.y - (r.y + r.h)) <= t;
      const edge = (T ? 'n' : B ? 's' : '') + (L ? 'w' : R ? 'e' : '');
      const inside = p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
      if (edge) return { i, edge };
      if (inside) return { i, edge: '' };
    }
    return { i: -1, edge: '' };
  }

  // whole pixels, inside the image, and pulled onto the border when close —
  // HUD bars sit flush against the screen edge, and a box that stops 2px short
  // leaves a sliver of UI on your map
  _snapX(x) {
    // a marker is never against the edge, and snapping would only fight you
    const t = this.mode === 'marker' ? -1 : SNAP / this.k * (devicePixelRatio || 1);
    if (x < t) return 0;
    if (x > this.w - t) return this.w;
    return Math.round(Math.max(0, Math.min(this.w, x)));
  }
  _snapY(y) {
    const t = this.mode === 'marker' ? -1 : SNAP / this.k * (devicePixelRatio || 1);
    if (y < t) return 0;
    if (y > this.h - t) return this.h;
    return Math.round(Math.max(0, Math.min(this.h, y)));
  }

  _down(e) {
    if (!this.img || e.button !== 0 || this.preview) return;
    const p = this._pt(e);
    const hit = this._hit(p);
    this.cv.setPointerCapture(e.pointerId);
    if (hit.i >= 0) {
      this.sel = hit.i;
      this.drag = { kind: hit.edge ? 'resize' : 'move', edge: hit.edge, i: hit.i,
        start: p, orig: { ...this.boxes[hit.i] } };
    } else {
      const x = this._snapX(p.x), y = this._snapY(p.y);
      if (this.mode === 'marker') {
        // there is one marker: drawing a new box replaces it
        this.drag = { kind: 'new', i: 0, ax: x, ay: y, prev: this.marker };
        this.marker = { x, y, w: 0, h: 0 };
        this.sel = 0;
      } else {
        this.cuts.push({ x, y, w: 0, h: 0 });
        this.sel = this.cuts.length - 1;
        this.drag = { kind: 'new', i: this.sel, ax: x, ay: y };
      }
    }
    this.render();
  }

  _move(e) {
    if (!this.img) return;
    const p = this._pt(e);
    if (!this.drag) {
      if (this.preview) { this.cv.style.cursor = 'default'; return; }
      const h = this._hit(p);
      this.cv.style.cursor = h.i < 0 ? 'crosshair'
        : !h.edge ? 'move'
        : ({ n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
          nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' })[h.edge];
      return;
    }
    const d = this.drag, r = this.boxes[d.i];
    if (d.kind === 'new') {
      const x = this._snapX(p.x), y = this._snapY(p.y);
      r.x = Math.min(d.ax, x); r.y = Math.min(d.ay, y);
      r.w = Math.abs(x - d.ax); r.h = Math.abs(y - d.ay);
    } else if (d.kind === 'move') {
      const o = d.orig;
      let nx = Math.round(o.x + p.x - d.start.x), ny = Math.round(o.y + p.y - d.start.y);
      nx = Math.max(0, Math.min(this.w - o.w, nx));
      ny = Math.max(0, Math.min(this.h - o.h, ny));
      // either side may snap to its border
      const t = this.mode === 'marker' ? -1 : SNAP / this.k * (devicePixelRatio || 1);
      if (nx < t) nx = 0; else if (this.w - (nx + o.w) < t) nx = this.w - o.w;
      if (ny < t) ny = 0; else if (this.h - (ny + o.h) < t) ny = this.h - o.h;
      r.x = nx; r.y = ny;
    } else {
      const o = d.orig;
      let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
      if (d.edge.includes('w')) x0 = this._snapX(p.x);
      if (d.edge.includes('e')) x1 = this._snapX(p.x);
      if (d.edge.includes('n')) y0 = this._snapY(p.y);
      if (d.edge.includes('s')) y1 = this._snapY(p.y);
      r.x = Math.min(x0, x1); r.y = Math.min(y0, y1);
      r.w = Math.abs(x1 - x0); r.h = Math.abs(y1 - y0);
    }
    this.render();
  }

  _up(e) {
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    try { this.cv.releasePointerCapture(e.pointerId); } catch {}
    const r = this.boxes[d.i];
    if (r && (r.w < MIN_BOX || r.h < MIN_BOX)) {
      // A click with the marker tool boxes whatever you clicked on: on a
      // whole-screen picture the marker is a few pixels across, too small to
      // drag a snug box round by hand. Elsewhere a click keeps nothing.
      if (d.kind === 'new' && this.mode === 'marker') {
        this.marker = this._autoBox(d.ax, d.ay) || d.prev || null;
        this.sel = this.marker ? 0 : -1;
      }
      else if (d.kind === 'new') { this.cuts.splice(d.i, 1); this.sel = -1; }
      else Object.assign(r, d.orig);
    }
    this.render();
    this.onChange();
  }

  // The box round the thing at (px, py): everything there that stands out
  // from the ground around it and is joined to the pixel you clicked (or the
  // nearest one that stands out), kept to a sensible marker size so a wall it
  // touches doesn't drag the box across the map.
  _autoBox(px, py) {
    if (!this.img) return null;
    const R = 48, LIM = 36;             // look ±R; a marker is at most ±LIM
    const x0 = Math.max(0, Math.round(px) - R), y0 = Math.max(0, Math.round(py) - R);
    const x1 = Math.min(this.w, Math.round(px) + R), y1 = Math.min(this.h, Math.round(py) + R);
    const W = x1 - x0, H = y1 - y0;
    if (W < 4 || H < 4) return null;
    const s = this.img.width / this.w;  // the example may be a smaller copy
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(this.img, x0 * s, y0 * s, W * s, H * s, 0, 0, W, H);
    const d = g.getImageData(0, 0, W, H).data;
    const ring = [[], [], []];
    for (let x = 0; x < W; x++) for (const y of [0, H - 1]) {
      const i = (y * W + x) * 4; ring[0].push(d[i]); ring[1].push(d[i + 1]); ring[2].push(d[i + 2]);
    }
    for (let y = 0; y < H; y++) for (const x of [0, W - 1]) {
      const i = (y * W + x) * 4; ring[0].push(d[i]); ring[1].push(d[i + 1]); ring[2].push(d[i + 2]);
    }
    const bg = ring.map(a => a.sort((p, q) => p - q)[a.length >> 1]);
    const out = p => {
      const i = p * 4;
      return Math.max(Math.abs(d[i] - bg[0]), Math.abs(d[i + 1] - bg[1]), Math.abs(d[i + 2] - bg[2])) > 38;
    };
    const cx = Math.round(px) - x0, cy = Math.round(py) - y0;
    let start = -1, best = Infinity;
    for (let y = Math.max(0, cy - 6); y <= Math.min(H - 1, cy + 6); y++) {
      for (let x = Math.max(0, cx - 6); x <= Math.min(W - 1, cx + 6); x++) {
        const dd = (x - cx) ** 2 + (y - cy) ** 2;
        if (dd < best && out(y * W + x)) { best = dd; start = y * W + x; }
      }
    }
    if (start < 0) return null;
    const seen = new Uint8Array(W * H);
    const stack = [start];
    seen[start] = 1;
    let bx0 = Infinity, by0 = Infinity, bx1 = -1, by1 = -1;
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p / W) | 0;
      bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        if (Math.abs(xx - cx) > LIM || Math.abs(yy - cy) > LIM) continue;
        const q = yy * W + xx;
        if (!seen[q] && out(q)) { seen[q] = 1; stack.push(q); }
      }
    }
    const pad = 1;
    const bx = Math.max(0, x0 + bx0 - pad), by = Math.max(0, y0 + by0 - pad);
    const bw = Math.min(this.w, x0 + bx1 + 1 + pad) - bx, bh = Math.min(this.h, y0 + by1 + 1 + pad) - by;
    if (bw < 3 || bh < 3) return null;
    return { x: bx, y: by, w: bw, h: bh };
  }

  render() {
    const cv = this.cv;
    const dpr = devicePixelRatio || 1;
    // the whole screenshot, as big as fits: a wide one is held by the stage's
    // width, a tall one by its height — never a scrollbar
    const stage = cv.parentElement;
    const maxW = stage.clientWidth;
    // ...and the dialog round it must still fit the window: whatever else is
    // in it takes its share first
    const dlg = cv.closest('dialog');
    const others = dlg ? dlg.offsetHeight - stage.offsetHeight : 0;
    const maxH = Math.max(140, Math.min(innerHeight * 0.62, innerHeight - others - 64))
      - (stage.offsetHeight - stage.clientHeight);   // less its border
    const fit = this.w ? Math.min(maxW / this.w, maxH / this.h) : 1;
    const cssW = Math.max(1, Math.floor(this.w * fit)), cssH = Math.max(1, Math.floor(this.h * fit));
    cv.style.width = cssW + 'px';
    cv.style.height = cssH + 'px';
    const cw = Math.round(cssW * dpr);
    const ch = Math.round(cssH * dpr);
    if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
    const x = this.ctx;
    x.clearRect(0, 0, cw, ch);
    if (!this.img) return;
    const k = this.k;
    x.imageSmoothingQuality = 'high';
    x.drawImage(this.img, 0, 0, cw, ch);

    if (this.preview) {
      // what actually goes on the map: the boxes are holes
      x.fillStyle = this._checkerPattern();
      for (const r of this.cuts) x.fillRect(r.x * k, r.y * k, r.w * k, r.h * k);
      return;
    }
    const cutSel = this.mode === 'cut' ? this.sel : -1;
    x.globalAlpha = this.mode === 'marker' ? 0.45 : 1;
    this.cuts.forEach((r, i) => {
      const rx = r.x * k, ry = r.y * k, rw = r.w * k, rh = r.h * k;
      x.fillStyle = 'rgba(158,43,37,.42)';
      x.fillRect(rx, ry, rw, rh);
      x.fillStyle = this._hatchPattern();
      x.fillRect(rx, ry, rw, rh);
      x.lineWidth = 1.5 * dpr;
      x.strokeStyle = i === cutSel ? '#fff' : '#d98a83';
      x.setLineDash(i === cutSel ? [5 * dpr, 3 * dpr] : []);
      x.strokeRect(rx + .5, ry + .5, rw - 1, rh - 1);
      x.setLineDash([]);
      if (i === cutSel) this._handles(rx, ry, rw, rh);
    });
    x.globalAlpha = 1;
    if (this.marker) {
      // the marker box is drawn round it, never over it — you need to see
      // what you're boxing
      const r = this.marker;
      const rx = r.x * k, ry = r.y * k, rw = r.w * k, rh = r.h * k;
      x.globalAlpha = this.mode === 'marker' ? 1 : 0.6;
      x.lineWidth = 2 * dpr;
      x.strokeStyle = '#000';
      x.strokeRect(rx - 1.5 * dpr, ry - 1.5 * dpr, rw + 3 * dpr, rh + 3 * dpr);
      x.strokeStyle = '#f2c14e';
      x.strokeRect(rx - .5 * dpr, ry - .5 * dpr, rw + dpr, rh + dpr);
      x.globalAlpha = 1;
      // handles on a box this small would hide the very thing it's round
      if (this.mode === 'marker' && this.sel === 0 && Math.min(rw, rh) > 28 * dpr) this._handles(rx, ry, rw, rh);
    }
  }

  _handles(rx, ry, rw, rh) {
    const x = this.ctx, s = 6 * (devicePixelRatio || 1);
    x.fillStyle = '#fff';
    for (const [hx, hy] of [[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh],
      [rx + rw / 2, ry], [rx + rw / 2, ry + rh], [rx, ry + rh / 2], [rx + rw, ry + rh / 2]]) {
      x.fillRect(hx - s / 2, hy - s / 2, s, s);
    }
  }

  _hatchPattern() {
    if (!this._hatch) {
      const c = document.createElement('canvas');
      c.width = c.height = 10;
      const g = c.getContext('2d');
      g.strokeStyle = 'rgba(255,220,215,.32)';
      g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(0, 10); g.lineTo(10, 0); g.stroke();
      this._hatch = this.ctx.createPattern(c, 'repeat');
    }
    return this._hatch;
  }

  _checkerPattern() {
    if (!this._checker) {
      const c = document.createElement('canvas');
      c.width = c.height = 16;
      const g = c.getContext('2d');
      g.fillStyle = '#2a2f3a'; g.fillRect(0, 0, 16, 16);
      g.fillStyle = '#1a1e26'; g.fillRect(0, 0, 8, 8); g.fillRect(8, 8, 8, 8);
      this._checker = this.ctx.createPattern(c, 'repeat');
    }
    return this._checker;
  }
}
