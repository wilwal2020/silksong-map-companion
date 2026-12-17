// The proposed replacement: feature-anchored alignment. ORB keypoints of the
// map layer (cached — `buildCache`, at resolution `cs` of the composite) and
// of the screenshot, ratio-tested matches, a RANSAC fit of scale + translation
// (no rotation), then the app's own full-resolution pixel polish and
// distinctness check as the finish and the guard.
//
// cs 0.5 is quicker and was right for MIO's big screenshots; small ones (under
// ~450px) need cs 1 with minSide 0 — upscaling a small shot to meet a half-size
// cache opens a scale gap ORB's pyramid can't bridge (see RESULTS.md, Islets).
/* global cv */
import * as L from './lib.js';

export function buildCache(ex, { cs = 0.5, n = 40000, erode = 3 } = {}) {
  const t0 = performance.now();
  const src = cs === 1 ? ex.canvas : L.toCanvas(ex.canvas, cs);
  const gm = L.grayAndMask(src, { erode });
  const det = L.makeDetector('orb', n);
  const f = L.detect(det, gm.gray, gm.mask);
  det.delete(); gm.gray.delete(); gm.mask.delete();
  f.cs = cs; f.scale = ex.scale; f.ms = performance.now() - t0;
  return f;
}

export function featFast(ex, bmp, start, cache, {
  win = 3, global = false, allowScale = true, nShot = 1200, ratio = 0.85, eps = 2.5,
  minInl = 12, polish = true, kRange = [0.4, 2.5], dense = false, minSide = 600,
} = {}) {
  const T = { t0: performance.now() };
  const s = ex.scale, cs = cache.cs, q = s * cs;        // cache px per world px
  const kPrior = start.w / bmp.width;
  let wx0 = -Infinity, wy0 = -Infinity, wx1 = Infinity, wy1 = Infinity;
  if (!global) {
    const cx = (start.x + start.w / 2) * q, cy = (start.y + start.h / 2) * q;
    const R = Math.max(start.w, start.h) * q * win;
    wx0 = cx - R; wy0 = cy - R; wx1 = cx + R; wy1 = cy + R;
  }
  const idx = [];
  for (let i = 0; i < cache.kps.length; i++) {
    const k = cache.kps[i];
    if (k.x >= wx0 && k.x < wx1 && k.y >= wy0 && k.y < wy1) idx.push(i);
  }
  if (idx.length < minInl) return { ok: false, why: 'empty', ms: performance.now() - T.t0 };
  const desc = new cv.Mat(idx.length, 32, cv.CV_8U);
  const kps = new Array(idx.length);
  for (let j = 0; j < idx.length; j++) {
    const i = idx[j];
    desc.data.set(cache.desc.data.subarray(i * 32, i * 32 + 32), j * 32);
    kps[j] = cache.kps[i];
  }
  T.sel = performance.now();
  // the screenshot at roughly the cache's scale — but never so small that it
  // has nothing left to detect (ORB drops everything within ~20px of an edge)
  let d = kPrior * q;
  const md = Math.max(bmp.width, bmp.height);
  if (md * d < minSide) d = minSide / md;
  const shotC = L.toCanvas(bmp, d);
  const gs = L.grayAndMask(shotC, { erode: 0 });
  const det = L.makeDetector('orb', nShot);
  const SF = L.detect(det, gs.gray, gs.mask);
  det.delete(); gs.gray.delete(); gs.mask.delete();
  T.shot = performance.now();
  const m = SF.kps.length ? L.knn(SF.desc, desc, ratio) : [];
  SF.desc.delete(); desc.delete();
  T.match = performance.now();
  // r.k is cache px per shot-canvas px; relative to the prior that is r.k * d / (kPrior * q)
  const rel = d / (kPrior * q);
  const r = L.ransacST(SF.kps, kps, m, allowScale
    ? { eps, iters: 2000, kRange: [kRange[0] / rel, kRange[1] / rel] }
    : { eps, iters: 1000, fixedK: 1 / rel });
  T.ransac = performance.now();
  const base = { nS: SF.kps.length, nC: idx.length, matches: m.length };
  if (!r || r.inliers < minInl) return { ok: false, why: 'few-inliers', inl: r ? r.inliers : 0, ...base, ms: performance.now() - T.t0, T };
  const kWorld = r.k * d / q;
  let rect = { x: r.tx / q, y: r.ty / q, w: bmp.width * kWorld, h: bmp.height * kWorld };
  const featRect = { ...rect };
  let sharp = null, dc = null;
  const bc = L.toCanvas(bmp);
  if (polish) {
    let cur = rect;
    for (let i = 0; i < 4; i++) {
      const t = ex.polish(bc, cur, allowScale ? {} : { scales: [1] });
      if (!t) break;
      const settled = Math.abs(t.x - cur.x) < 0.02 && Math.abs(t.y - cur.y) < 0.02 && Math.abs(t.w / cur.w - 1) < 1e-4;
      cur = { x: t.x, y: t.y, w: t.w, h: t.h };
      if (settled) break;
    }
    rect = cur;
  }
  T.polish = performance.now();
  try { const d = ex.distinctness(bc, rect); sharp = d ? d.sharp : null; } catch { sharp = null; }
  if (dense) dc = L.denseCheck(ex.canvas, bc, { x: rect.x * s, y: rect.y * s, w: rect.w * s, h: rect.h * s });
  T.sharp = performance.now();
  const ok = r.inliers >= minInl && (sharp == null || sharp >= 0.15);
  return {
    ok, rect, featRect, inl: r.inliers, kRel: r.k, sharp, dense: dc, ...base,
    inlFrac: m.length ? r.inliers / m.length : 0, spread: r.spread,
    ms: performance.now() - T.t0,
    T: Object.fromEntries(Object.entries(T).map(([k, v]) => [k, Math.round(v - T.t0)])),
  };
}
