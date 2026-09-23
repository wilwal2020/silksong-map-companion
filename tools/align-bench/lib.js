// Bench helpers: feature-based registration (scale + translation) for map
// screenshots, plus dense verification. Everything in "world" px = composite px.
/* global cv */

export const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

// Let the page breathe between long steps. Not setTimeout: a tab in the
// background has its timers throttled — after a few minutes to one a minute —
// and a run of a hundred steps would stall for hours.
export function breathe() {
  return new Promise(res => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { ch.port1.close(); res(); };
    ch.port2.postMessage(0);
  });
}

export async function loadBitmap(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + ' ' + r.status);
  return createImageBitmap(await r.blob());
}

export function toCanvas(src, scale = 1) {
  const w = Math.max(1, Math.round(src.width * scale)), h = Math.max(1, Math.round(src.height * scale));
  const c = canvasOf(w, h);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, w, h);
  return c;
}

// grey Mat + validity mask (alpha==255, eroded) for a canvas region
export function grayAndMask(cnv, { erode = 4, sx = 0, sy = 0, sw = cnv.width, sh = cnv.height } = {}) {
  const d = cnv.getContext('2d', { willReadFrequently: true }).getImageData(sx, sy, sw, sh).data;
  const gray = new cv.Mat(sh, sw, cv.CV_8UC1);
  const mask = new cv.Mat(sh, sw, cv.CV_8UC1);
  const g = gray.data, m = mask.data;
  let valid = 0;
  for (let p = 0, i = 0; p < sw * sh; p++, i += 4) {
    const a = d[i + 3];
    g[p] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    if (a >= 250) { m[p] = 255; valid++; } else m[p] = 0;
  }
  if (erode > 0 && valid < sw * sh) {
    const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(2 * erode + 1, 2 * erode + 1));
    cv.erode(mask, mask, k);
    k.delete();
  }
  return { gray, mask, valid };
}

export function makeDetector(type = 'orb', n = 5000) {
  if (type === 'akaze') {
    const a = new cv.AKAZE();
    try { a.setThreshold(0.0005); } catch {}
    return a;
  }
  // nfeatures, scaleFactor, nlevels, edgeThreshold, firstLevel, WTA_K, scoreType, patchSize, fastThreshold
  return new cv.ORB(n, 1.2, 8, 19, 0, 2, 0, 31, 12);
}

export function detect(det, gray, mask) {
  const kv = new cv.KeyPointVector();
  const desc = new cv.Mat();
  det.detectAndCompute(gray, mask || new cv.Mat(), kv, desc);
  const kps = [];
  for (let i = 0; i < kv.size(); i++) {
    const k = kv.get(i);
    kps.push({ x: k.pt.x, y: k.pt.y, size: k.size, angle: k.angle, oct: k.octave, r: k.response });
  }
  kv.delete();
  return { kps, desc };
}

// ratio-tested kNN matches q -> t
export function knn(descQ, descT, ratio = 0.8, k = 2) {
  const bf = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const mm = new cv.DMatchVectorVector();
  bf.knnMatch(descQ, descT, mm, k);
  const out = [];
  for (let i = 0; i < mm.size(); i++) {
    const v = mm.get(i);
    if (v.size() < 1) continue;
    const m0 = v.get(0);
    const m1 = v.size() > 1 ? v.get(1) : null;
    if (!m1 || m0.distance < ratio * m1.distance) out.push({ q: m0.queryIdx, t: m0.trainIdx, d: m0.distance });
  }
  mm.delete(); bf.delete();
  return out;
}

// all top-k matches (no ratio test) — for repetitive content, let RANSAC sort it out
export function knnAll(descQ, descT, k = 3, maxDist = 64) {
  const bf = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const mm = new cv.DMatchVectorVector();
  bf.knnMatch(descQ, descT, mm, k);
  const out = [];
  for (let i = 0; i < mm.size(); i++) {
    const v = mm.get(i);
    for (let j = 0; j < v.size(); j++) { const m = v.get(j); if (m.distance <= maxDist) out.push({ q: m.queryIdx, t: m.trainIdx, d: m.distance, rank: j }); }
  }
  mm.delete(); bf.delete();
  return out;
}

// deterministic PRNG so runs are repeatable
export function rng(seed = 1) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// RANSAC for T = k*Q + t (no rotation). `kRange` bounds k; `fixedK` makes it
// translation-only. Q in shot px, T in world px.
export function ransacST(Q, T, matches, { eps = 3, iters = 3000, kRange = [0.2, 5], fixedK = null, seed = 7, angleTol = null, kpQ = null, kpT = null } = {}) {
  const rand = rng(seed);
  const n = matches.length;
  if (n < (fixedK ? 1 : 2)) return null;
  let best = null;
  const e2 = eps * eps;
  const score = (k, tx, ty) => {
    let c = 0;
    for (let i = 0; i < n; i++) {
      const m = matches[i];
      const dx = k * Q[m.q].x + tx - T[m.t].x, dy = k * Q[m.q].y + ty - T[m.t].y;
      if (dx * dx + dy * dy <= e2) c++;
    }
    return c;
  };
  for (let it = 0; it < iters; it++) {
    const a = matches[(rand() * n) | 0];
    let k;
    if (fixedK) k = fixedK;
    else {
      const b = matches[(rand() * n) | 0];
      if (a === b) continue;
      const qd = Math.hypot(Q[a.q].x - Q[b.q].x, Q[a.q].y - Q[b.q].y);
      const td = Math.hypot(T[a.t].x - T[b.t].x, T[a.t].y - T[b.t].y);
      if (qd < 12) continue;
      k = td / qd;
      if (!(k >= kRange[0] && k <= kRange[1])) continue;
      // no rotation: the two vectors must point the same way
      const cq = (Q[b.q].x - Q[a.q].x) / qd, sq = (Q[b.q].y - Q[a.q].y) / qd;
      const ct = (T[b.t].x - T[a.t].x) / td, st = (T[b.t].y - T[a.t].y) / td;
      if (cq * ct + sq * st < 0.995) continue;   // > ~6 deg apart
    }
    const tx = T[a.t].x - k * Q[a.q].x, ty = T[a.t].y - k * Q[a.q].y;
    const c = score(k, tx, ty);
    if (!best || c > best.c) best = { k, tx, ty, c };
  }
  if (!best) return null;
  // least-squares refit on inliers, twice
  let { k, tx, ty } = best;
  let inl = [];
  for (let r = 0; r < 3; r++) {
    inl = matches.filter(m => {
      const dx = k * Q[m.q].x + tx - T[m.t].x, dy = k * Q[m.q].y + ty - T[m.t].y;
      return dx * dx + dy * dy <= e2;
    });
    if (inl.length < 2) break;
    let qx = 0, qy = 0, Tx = 0, Ty = 0;
    for (const m of inl) { qx += Q[m.q].x; qy += Q[m.q].y; Tx += T[m.t].x; Ty += T[m.t].y; }
    qx /= inl.length; qy /= inl.length; Tx /= inl.length; Ty /= inl.length;
    if (!fixedK) {
      let num = 0, den = 0;
      for (const m of inl) {
        const a = Q[m.q].x - qx, b = Q[m.q].y - qy;
        num += a * (T[m.t].x - Tx) + b * (T[m.t].y - Ty);
        den += a * a + b * b;
      }
      if (den > 0) k = num / den;
    }
    tx = Tx - k * qx; ty = Ty - k * qy;
  }
  // unique inliers (a target point claimed once) and their spatial spread
  const seenT = new Set(), seenQ = new Set();
  const uniq = inl.filter(m => { if (seenT.has(m.t) || seenQ.has(m.q)) return false; seenT.add(m.t); seenQ.add(m.q); return true; });
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const m of uniq) { x0 = Math.min(x0, Q[m.q].x); x1 = Math.max(x1, Q[m.q].x); y0 = Math.min(y0, Q[m.q].y); y1 = Math.max(y1, Q[m.q].y); }
  return { k, tx, ty, inliers: uniq.length, raw: best.c, n, spread: uniq.length ? { w: x1 - x0, h: y1 - y0 } : null, inl: uniq };
}

// Pearson correlation of grey levels over pixels where the composite is opaque,
// shot drawn at rect. Returns { ncc, mad, n }.
export function denseCheck(comp, shot, rect, { maxPx = 60000 } = {}) {
  const x0 = Math.floor(rect.x), y0 = Math.floor(rect.y);
  const w = Math.ceil(rect.w + (rect.x - x0)), h = Math.ceil(rect.h + (rect.y - y0));
  if (w < 8 || h < 8) return null;
  const ec = canvasOf(w, h);
  const ex = ec.getContext('2d', { willReadFrequently: true });
  ex.drawImage(comp, x0, y0, w, h, 0, 0, w, h);
  const E = ex.getImageData(0, 0, w, h).data;
  const sc = canvasOf(w, h);
  const sx = sc.getContext('2d', { willReadFrequently: true });
  sx.imageSmoothingEnabled = true; sx.imageSmoothingQuality = 'high';
  sx.drawImage(shot, rect.x - x0, rect.y - y0, rect.w, rect.h);
  const S = sx.getImageData(0, 0, w, h).data;
  const stride = Math.max(1, Math.round(Math.sqrt(w * h / maxPx)));
  let n = 0, se = 0, ss = 0, see = 0, sss = 0, ses = 0, mad = 0;
  for (let y = 0; y < h; y += stride) for (let x = 0; x < w; x += stride) {
    const i = (y * w + x) * 4;
    if (E[i + 3] < 250 || S[i + 3] < 250) continue;
    const e = E[i] * 0.299 + E[i + 1] * 0.587 + E[i + 2] * 0.114;
    const s = S[i] * 0.299 + S[i + 1] * 0.587 + S[i + 2] * 0.114;
    n++; se += e; ss += s; see += e * e; sss += s * s; ses += e * s; mad += Math.abs(e - s);
  }
  if (n < 200) return { ncc: null, mad: null, n };
  const ve = see / n - (se / n) ** 2, vs = sss / n - (ss / n) ** 2, cov = ses / n - (se / n) * (ss / n);
  return { ncc: ve > 0 && vs > 0 ? cov / Math.sqrt(ve * vs) : 0, mad: mad / n, n, frac: n / Math.ceil(w / stride) / Math.ceil(h / stride) };
}

export function rectFromST(st, shot) {
  return { x: st.tx, y: st.ty, w: shot.width * st.k, h: shot.height * st.k };
}
