// The app's own paste-time alignment, restated for the bench, plus the
// measurements the replay takes of every answer.
import * as L from './lib.js';

// ---- copied from js/app.js — keep in step with it -------------------------
export const ALIGN_SCALES = [0.5, 0.58, 0.67, 0.77, 0.88, 1, 1.15, 1.32, 1.52, 1.74, 2];
const ALIGN_MIN_SHARP = 0.12;
export function alignAccepted(r, minCover = 0.5) {
  return !!r && r.cover >= minCover && (r.sharp ?? 1) >= ALIGN_MIN_SHARP
    && (r.score >= 0.03 || r.evidence >= 0.5);
}
const SCALE_SAME = 0.015;
export function rememberScale(hist, k) {
  const hit = hist.find(e => Math.abs(k / e.k - 1) < SCALE_SAME);
  if (hit) { hit.k = (hit.k * hit.n + k) / (hit.n + 1); hit.n++; } else hist.push({ k, n: 1 });
  hist.sort((a, b) => b.n - a.n);
  if (hist.length > 8) hist.length = 8;
}
export function scaleShortlist(hist, rect, img) {
  const now = rect.w / (img.width || 1);
  const out = [];
  for (const e of hist.filter(s => s.n >= 2).sort((a, b) => b.n - a.n)) {
    const m = e.k / now;
    if (!(m > 0.05) || m > 20) continue;
    if (Math.abs(m - 1) < 0.02) continue;
    if (out.some(o => Math.abs(o / m - 1) < 0.05)) continue;
    out.push(m);
    if (out.length === 2) break;
  }
  return out;
}

// What a paste goes through before you see it (app.js alignQuick, then the
// ladder in manualPlace; the Auto-align button's settle loop is not included):
// the size of the last paste, then — when resizing is allowed — the sizes this
// game keeps using, then the whole ladder. `align` swaps in another build of
// Explored.autoAlign for an A/B: (ex, bmp, rect, opts) => result.
export function currentPaste(ex, bmp, start, {
  canScale = false, hist = [], minCover = 0.5,
  align = (e, b, r, o) => e.autoAlign(b, r, o),
} = {}) {
  const t0 = performance.now();
  const go = (opts = {}) => align(ex, bmp, start, { ...opts, minCover });
  let r = go();
  let tries = 1;
  if (canScale) {
    for (const k of scaleShortlist(hist, start, bmp)) {
      if (alignAccepted(r, minCover)) break;
      r = go({ scales: [k] }); tries++;
    }
    if (!alignAccepted(r, minCover)) { r = go({ scales: ALIGN_SCALES }); tries++; }
  }
  return { r, ok: alignAccepted(r, minCover), ms: performance.now() - t0, tries };
}

// ---- measurements ---------------------------------------------------------

// error of a returned rect against the truth, in world px (centre) and % size
export function rectErr(r, truth) {
  if (!r) return null;
  const cx = r.x + r.w / 2 - (truth.x + truth.w / 2), cy = r.y + r.h / 2 - (truth.y + truth.h / 2);
  return { pos: Math.hypot(cx, cy), tl: Math.hypot(r.x - truth.x, r.y - truth.y), size: (r.w / truth.w - 1) * 100 };
}

// share of the truth rect (world) that the composite already covers opaquely
export function overlapShare(ex, truth) {
  const s = ex.scale;
  const x0 = Math.max(0, Math.floor(truth.x * s)), y0 = Math.max(0, Math.floor(truth.y * s));
  const x1 = Math.min(ex.canvas.width, Math.ceil((truth.x + truth.w) * s));
  const y1 = Math.min(ex.canvas.height, Math.ceil((truth.y + truth.h) * s));
  if (x1 <= x0 || y1 <= y0) return 0;
  const w = x1 - x0, h = y1 - y0;
  const f = Math.min(1, 200 / Math.max(w, h));
  const c = L.canvasOf(Math.max(1, Math.round(w * f)), Math.max(1, Math.round(h * f)));
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(ex.canvas, x0, y0, w, h, 0, 0, c.width, c.height);
  const d = x.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 200) n++;
  return n / (c.width * c.height) * (w * h) / (truth.w * truth.h * s * s);
}
