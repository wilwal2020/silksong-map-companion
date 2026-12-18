// Map screenshot, or a picture of the place? Two screenshots pasted one after
// the other — one of the game world, one of the map — can come in either
// order, and the app sorts them itself.
//
// A map screen is drawn, not painted: big flat areas and a handful of colours.
// The game world is textured all over. `mapLook` puts a number on that: the
// share of pixels no different from the one beside or below them, plus twice
// the share taken by the eight commonest colours (4 bits a channel).
//
// Measured in the browser on the align bench's real screenshots
// (tools/align-bench, 2026-12-18):
//   map shots   — MIO 2.14–2.97, Islets 2.08–2.6, Silksong 2.46–2.86,
//                 full-screen Hollow Knight maps 2.83–2.86
//   world shots — MIO 0.40–2.04, Islets 1.32–1.85
// One bar between them (MAP_LOOK) separates the lot, but only just — so it is
// a first guess, not the last word. What held by a wide margin was comparing
// two shots of the SAME game: every map scored above every world shot of its
// own game. So when a pair is pasted, the less map-like of the two is the
// picture, and a first guess that was wrong gets put right by the second.

export const MAP_LOOK = 2.06;

const MAX_SIDE = 600;
// "no different": a step of at most 1 in 255. Stricter loses maps whose flat
// fills carry a faint dither; looser counts a painted wall's soft shading as
// flat and lets dark, smooth game scenes pass for maps.
const FLAT_STEP = 1;

// `src` is anything drawImage takes (an ImageBitmap, a canvas, an <img>)
export function mapLook(src) {
  const W = src.width, H = src.height;
  if (!W || !H) return 0;
  const f = Math.min(1, MAX_SIDE / Math.max(W, H));
  const w = Math.max(2, Math.round(W * f)), h = Math.max(2, Math.round(H * f));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingEnabled = true;
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h).data;

  const L = new Float32Array(w * h);
  for (let p = 0, i = 0; p < L.length; p++, i += 4) {
    L[p] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  }
  // A freeform snip is transparent outside its shape — only what was captured
  // counts.
  let flat = 0, seen = 0;
  for (let y = 0; y < h - 1; y++) {
    for (let x0 = 0; x0 < w - 1; x0++) {
      const p = y * w + x0;
      if (d[p * 4 + 3] <= 200) continue;
      seen++;
      const g = Math.max(Math.abs(L[p + 1] - L[p]), Math.abs(L[p + w] - L[p]));
      if (g <= FLAT_STEP) flat++;
    }
  }
  const counts = new Uint32Array(4096);
  let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] <= 200) continue;
    counts[((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4)]++;
    n++;
  }
  if (!seen || !n) return 0;
  const top = [...counts].sort((a, b) => b - a);
  let top8 = 0;
  for (let k = 0; k < 8; k++) top8 += top[k];
  return flat / seen + 2 * top8 / n;
}

// the same, straight from a pasted file
export async function mapLookOf(blob) {
  const bmp = await createImageBitmap(blob);
  try { return mapLook(bmp); } finally { bmp.close?.(); }
}
