// Finding the player marker in a screenshot.
//
// A custom game has no reference map, so after a screenshot is placed the app
// used to ask "click where you are". If you show it once what your marker
// looks like (a box drawn round it on an example screenshot — see the
// screenshot setup dialog), it looks for that picture in every map paste and
// drops the pin there itself.
//
// Only the MARKER's pixels are compared, never the ground it was standing on
// when you boxed it: the marker moves, the ground under it changes, and a
// template that carries its old background matches badly everywhere else. The
// crop is saved with a margin of background all round (see cropMarker), so
// the background colour can be read off its border and everything that stands
// out from it is the marker.
//
// Method: masked normalised cross-correlation, coarse to fine. A greyscale
// sweep of the whole screenshot at a reduced size (marker ~12px across) finds
// candidates; each is re-measured in colour at full size; the best must clear
// a fixed bar AND stand clear of a distinct runner-up — a marker-like icon
// elsewhere on screen makes the answer ambiguous, and then asking beats
// guessing.

const COARSE_SIDE = 12;      // the marker's smaller side, in coarse px
const SCALES = [1, 0.88, 1.14, 0.76, 1.32, 0.66, 1.52];
const ACCEPT = 0.72;         // full-size NCC a real find clears
const MARGIN = 0.06;         // ...and by this much over a distinct runner-up
const STANDS_OUT = 38;       // colour distance from the background = marker

// RGBA of an image region drawn at w×h. Transparent (cut-out) pixels read as
// black, which is what they are on the map.
function rgba(img, w, h, sx = 0, sy = 0, sw = img.width, sh = img.height, opaque = true) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  if (opaque) { x.fillStyle = '#000'; x.fillRect(0, 0, w, h); }
  x.imageSmoothingEnabled = true;
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
  return x.getImageData(0, 0, w, h).data;
}

function toChannels(d, grey) {
  const n = d.length / 4;
  const out = new Float32Array(grey ? n : n * 3);
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    if (grey) out[p] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    else { out[p * 3] = d[i]; out[p * 3 + 1] = d[i + 1]; out[p * 3 + 2] = d[i + 2]; }
  }
  return out;
}

// Which pixels of the saved crop are marker, worked out once at full size.
//
// Marker = stands out from the ground colour (read off the crop's border, the
// margin of ground it was saved with) AND belongs to a blob that stays inside
// the box you drew. A room outline or a corridor that happens to pass under
// the marker stands out just as much, but it runs on past the box — so any
// blob that reaches the margin is map, not marker. Grown by a pixel at the
// end to keep the anti-aliased rim.
function markerMask(d, w, h, box) {
  const border = [[], [], []];
  const take = i => { border[0].push(d[i]); border[1].push(d[i + 1]); border[2].push(d[i + 2]); };
  for (let x = 0; x < w; x++) { take(x * 4); take(((h - 1) * w + x) * 4); }
  for (let y = 1; y < h - 1; y++) { take(y * w * 4); take((y * w + w - 1) * 4); }
  const bg = border.map(a => a.sort((p, q) => p - q)[a.length >> 1]);
  const out = new Uint8Array(w * h);
  for (let p = 0; p < out.length; p++) {
    const i = p * 4;
    const dist = Math.max(Math.abs(d[i] - bg[0]), Math.abs(d[i + 1] - bg[1]), Math.abs(d[i + 2] - bg[2]));
    if (dist > STANDS_OUT) out[p] = 1;
  }
  const inBox = (x, y) => x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
  // flood each blob; drop the ones that leave the box
  const seen = new Uint8Array(w * h);
  const keep = new Uint8Array(w * h);
  let kept = 0;
  for (let p0 = 0; p0 < out.length; p0++) {
    if (!out[p0] || seen[p0]) continue;
    const blob = [p0];
    seen[p0] = 1;
    let leaves = false;
    for (let k = 0; k < blob.length; k++) {
      const p = blob[k], x = p % w, y = (p / w) | 0;
      if (!inBox(x, y)) leaves = true;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (out[q] && !seen[q]) { seen[q] = 1; blob.push(q); }
      }
    }
    if (!leaves) for (const p of blob) { keep[p] = 1; kept++; }
  }
  // nothing survived (the marker touches a wall, say): everything that
  // stands out inside the box will have to do; and when even that is
  // nothing, the whole box
  let m = keep;
  if (kept < 6) {
    m = new Uint8Array(w * h);
    let n = 0;
    for (let p = 0; p < m.length; p++) if (out[p] && inBox(p % w, (p / w) | 0)) { m[p] = 1; n++; }
    if (n < 6) for (let p = 0; p < m.length; p++) if (inBox(p % w, (p / w) | 0)) m[p] = 1;
  }
  const g = new Uint8Array(m);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (m[y * w + x]) continue;
    for (let dy = -1; dy <= 1 && !g[y * w + x]; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy >= 0 && yy < h && xx >= 0 && xx < w && m[yy * w + xx]) { g[y * w + x] = 1; break; }
    }
  }
  return g;
}

// A saved marker, ready to search with: its picture and its mask (as an
// alpha canvas, so both can be resized together for each size tried).
// `box` = where the drawn box sits inside the crop.
export function prepareMarker(img, box) {
  const w = img.width, h = img.height;
  const d = rgba(img, w, h);
  const m = markerMask(d, w, h, box || { x: 0, y: 0, w, h });
  const mc = document.createElement('canvas');
  mc.width = w; mc.height = h;
  const mx = mc.getContext('2d');
  const md = mx.createImageData(w, h);
  for (let p = 0; p < m.length; p++) md.data[p * 4 + 3] = m[p] ? 255 : 0;
  mx.putImageData(md, 0, 0);
  return { img, mask: mc, width: w, height: h };
}

// the template at one size: offsets of its marker pixels into an image `W`
// wide, and their values minus the mean
function template(marker, tw, th, W, grey) {
  const d = rgba(marker.img, tw, th);
  const md = rgba(marker.mask, tw, th, 0, 0, marker.width, marker.height, false);
  const ch = grey ? 1 : 3;
  const vals = toChannels(d, grey);
  const off = [], z = [];
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    if (md[(y * tw + x) * 4 + 3] < 128) continue;
    for (let c = 0; c < ch; c++) { off.push((y * W + x) * ch + c); z.push(vals[(y * tw + x) * ch + c]); }
  }
  const mean = z.reduce((a, b) => a + b, 0) / (z.length || 1);
  let norm = 0;
  for (let i = 0; i < z.length; i++) { z[i] -= mean; norm += z[i] * z[i]; }
  return { off: Int32Array.from(off), z: Float32Array.from(z), norm: Math.sqrt(norm), tw, th, ch };
}

// masked NCC of template T against image I (W wide) with its corner at (x, y)
function nccAt(I, W, T, x, y) {
  const base = (y * W + x) * T.ch;
  const { off, z } = T;
  const n = off.length;
  let s = 0, s2 = 0, cross = 0;
  for (let k = 0; k < n; k++) {
    const v = I[base + off[k]];
    s += v; s2 += v * v; cross += v * z[k];
  }
  const varI = s2 - s * s / n;
  if (varI < 1 || T.norm < 1) return 0;
  return cross / (Math.sqrt(varI) * T.norm);
}

// keep the best `k` spots that are at least `sep` apart
function pushPeak(list, cand, k, sep) {
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    if (Math.abs(o.x - cand.x) < sep && Math.abs(o.y - cand.y) < sep) {
      if (cand.score > o.score) list[i] = cand;
      list.sort((a, b) => b.score - a.score);
      return;
    }
  }
  list.push(cand);
  list.sort((a, b) => b.score - a.score);
  if (list.length > k) list.length = k;
}

// `marker` = what prepareMarker made of the saved crop.
// Returns { found, x, y, score, runnerUp, scale } — x/y the marker's centre in
// the screenshot's pixels — or null when there is nothing to compare.
//
// The size it was captured at is tried on its own first: screenshots of one
// game on one screen show the marker at that size, and a clear find there
// saves sweeping all the others.
export function findMarker(shot, marker) {
  const mw = marker.img.width, mh = marker.img.height;
  if (!mw || !mh || mw > shot.width || mh > shot.height) return null;
  const f = Math.min(1, COARSE_SIDE / Math.min(mw, mh));
  const CW = Math.max(1, Math.round(shot.width * f)), CH = Math.max(1, Math.round(shot.height * f));
  const coarse = toChannels(rgba(shot, CW, CH), true);
  const first = search(shot, marker, coarse, CW, CH, f, SCALES.slice(0, 1));
  if (first && first.found && first.score >= 0.85) return first;
  const all = search(shot, marker, coarse, CW, CH, f, SCALES);
  return all || first;
}

function search(shot, marker, coarse, CW, CH, f, scales) {
  const mw = marker.img.width, mh = marker.img.height;
  // 1. coarse greyscale sweep, each size
  const peaks = [];
  for (const s of scales) {
    const tw = Math.round(mw * s * f), th = Math.round(mh * s * f);
    if (tw < 3 || th < 3 || tw > CW || th > CH) continue;
    const T = template(marker, tw, th, CW, true);
    const local = [];
    for (let y = 0; y + th <= CH; y++) {
      for (let x = 0; x + tw <= CW; x++) {
        const v = nccAt(coarse, CW, T, x, y);
        if (v > 0.35) pushPeak(local, { x, y, score: v, s }, 6, Math.max(tw, th));
      }
    }
    for (const p of local) peaks.push(p);
  }
  peaks.sort((a, b) => b.score - a.score);
  if (!peaks.length) return null;

  // 2. the best few re-measured in colour at full size, around where the
  // coarse pass put them
  const fine = [];
  for (const p of peaks.slice(0, 12)) {
    const tw = Math.round(mw * p.s), th = Math.round(mh * p.s);
    const R = Math.ceil(1.5 / f) + 1;
    const x0 = Math.max(0, Math.round(p.x / f) - R), y0 = Math.max(0, Math.round(p.y / f) - R);
    const x1 = Math.min(shot.width - tw, Math.round(p.x / f) + R);
    const y1 = Math.min(shot.height - th, Math.round(p.y / f) + R);
    if (x1 < x0 || y1 < y0) continue;
    const W = x1 - x0 + tw, H = y1 - y0 + th;
    const I = toChannels(rgba(shot, W, H, x0, y0, W, H), false);
    const T = template(marker, tw, th, W, false);
    let best = null;
    for (let y = 0; y <= y1 - y0; y++) {
      for (let x = 0; x <= x1 - x0; x++) {
        const v = nccAt(I, W, T, x, y);
        if (!best || v > best.score) best = { x: x0 + x, y: y0 + y, score: v, s: p.s, tw, th };
      }
    }
    if (best) pushPeak(fine, best, 6, Math.max(tw, th) * 0.75);
  }
  if (!fine.length) return null;
  const top = fine[0], next = fine[1];
  const result = {
    x: top.x + top.tw / 2, y: top.y + top.th / 2,
    score: top.score, scale: top.s, runnerUp: next ? next.score : 0,
  };
  if (top.score < ACCEPT) return { ...result, found: false, why: 'weak' };
  if (next && next.score >= ACCEPT && top.score - next.score < MARGIN) {
    return { ...result, found: false, why: 'ambiguous' };
  }
  return { ...result, found: true };
}

// The crop to save for a box drawn round the marker: the box plus a margin of
// the ground around it on every side (clamped to the screenshot), so the
// background can be told apart from the marker later. `img` may be a smaller
// copy of a w×h screenshot; the crop comes out at the screenshot's own size.
// Resolves with { blob, box } — box = where the drawn box sits in the crop.
export async function cropMarker(img, w, h, box) {
  const pad = Math.max(4, Math.round(Math.max(box.w, box.h) * 0.3));
  const x0 = Math.max(0, box.x - pad), y0 = Math.max(0, box.y - pad);
  const x1 = Math.min(w, box.x + box.w + pad), y1 = Math.min(h, box.y + box.h + pad);
  const k = img.width / w;
  const c = document.createElement('canvas');
  c.width = x1 - x0; c.height = y1 - y0;
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, x0 * k, y0 * k, (x1 - x0) * k, (y1 - y0) * k, 0, 0, c.width, c.height);
  const blob = await new Promise(res => c.toBlob(res, 'image/png'));
  return { blob, box: { x: box.x - x0, y: box.y - y0, w: box.w, h: box.h } };
}
