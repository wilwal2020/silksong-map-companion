// Replay driver: rebuild a custom game's map paste by paste, in the order the
// screenshots were taken, and at each step ask every method to place the next
// real screenshot. The map is built from the TRUTH placements, never from what
// a method answered, so one method's mistake can't leak into the next step.
import * as L from './lib.js';

// the bench's screenshots live in data/<dir>/ (git-ignored — see README.md)
const shotUrl = (dir, name) => new URL(`data/${dir}/${name}`, import.meta.url).href;

// `truth`: [{ i, name, x, y, k }] in capture order, k = world px per shot px.
// `drops`: [{ name, frac }] — the paste starts centred on the true spot plus
// frac × its width in a random (seeded) direction, at the size the app would
// give it: the size the previous paste ended up.
// `methods`: [{ name, fn(ex, bmp, start, ctx), extra?(res), onlyDrop?,
// cacheKey?, buildCache?(ex) }]; fn resolves with { ok, rect } or { ok, r }.
export async function run({ R, Explored, truth, drops, methods, log = () => {}, stopAt = Infinity, world = { w: 5200, h: 3400 }, dir = 'mio' }) {
  const ex = new Explored(world.w, world.h, 1);
  ex.fadeBackground = false;
  const hist = [];
  let learned = null;
  const out = [];
  const rand = L.rng(12345);
  for (let si = 0; si < truth.length && si < stopAt; si++) {
    const T = truth[si];
    const bmp = await L.loadBitmap(shotUrl(dir, T.name));
    const tr = { x: T.x, y: T.y, w: bmp.width * T.k, h: bmp.height * T.k };
    const blank = ex.isBlank();
    const ov = blank ? 0 : R.overlapShare(ex, tr);
    if (!blank && learned) {
      // Caches the methods keep of the map (the feature matcher's feature
      // index, say) — rebuilt from scratch at every step here, since the map
      // changes; what that costs is recorded separately from each placement.
      const caches = {};
      for (const m of methods) if (m.buildCache && !caches[m.cacheKey]) caches[m.cacheKey] = m.buildCache(ex);
      for (const d of drops) {
        // drop point: truth centre + offset of d.frac × the start rect's width, random direction
        const w = bmp.width * learned, h = bmp.height * learned;
        const ang = rand() * Math.PI * 2;
        const dist = d.frac * Math.max(w, h);
        const cx = tr.x + tr.w / 2 + Math.cos(ang) * dist, cy = tr.y + tr.h / 2 + Math.sin(ang) * dist;
        const start = { x: cx - w / 2, y: cy - h / 2, w, h };
        const rec = { step: si, i: T.i, name: T.name, k: T.k, kStart: learned, zoomOff: +((learned / T.k - 1) * 100).toFixed(1), ov: +ov.toFixed(3), drop: d.name, dropPx: Math.round(dist),
          caches: Object.fromEntries(Object.entries(caches).map(([k, c]) => [k, { ms: Math.round(c.ms), n: c.kps.length }])) };
        for (const m of methods) {
          if (m.onlyDrop && m.onlyDrop !== d.name) continue;
          let res;
          const t0 = performance.now();
          try { res = await m.fn(ex, bmp, start, { hist, caches }); } catch (e) { res = { ok: false, err: String(e) }; }
          const ms = performance.now() - t0;
          const rect = res.rect || (res.r ? { x: res.r.x, y: res.r.y, w: res.r.w, h: res.r.h } : null);
          const e = R.rectErr(rect, tr);
          rec[m.name] = {
            ok: !!res.ok, ms: Math.round(ms),
            pos: e ? +e.pos.toFixed(2) : null, size: e ? +e.size.toFixed(2) : null,
            extra: m.extra ? m.extra(res) : undefined,
          };
          await L.breathe();
        }
        out.push(rec);
        log(rec);
      }
      for (const c of Object.values(caches)) c.desc.delete();
    }
    ex.paste(bmp, tr.x, tr.y, tr.w, tr.h);
    learned = T.k;
    R.rememberScale(hist, T.k);
    bmp.close();
    await L.breathe();
  }
  return { out, ex };
}

// classify one method's outcome on one case
export function verdict(rec, m, { exactPx = 3, exactPct = 0.5, closePx = 10, closePct = 2, minOv = 0.03 } = {}) {
  const r = rec[m];
  if (!r) return 'n/a';
  const should = rec.ov >= minOv;
  if (!r.ok) return should ? 'refused' : 'refused(ok)';
  if (!should) return 'FALSE-POS';
  if (r.pos <= exactPx && Math.abs(r.size) <= exactPct) return 'exact';
  if (r.pos <= closePx && Math.abs(r.size) <= closePct) return 'close';
  return 'WRONG';
}

export function summarize(out, methods) {
  const S = {};
  for (const m of methods) {
    const byDrop = {};
    for (const rec of out) {
      const v = verdict(rec, m);
      const b = byDrop[rec.drop] || (byDrop[rec.drop] = { n: 0, ms: [] });
      b.n++; b[v] = (b[v] || 0) + 1;
      if (rec[m]) b.ms.push(rec[m].ms);
    }
    for (const b of Object.values(byDrop)) {
      const s = b.ms.sort((x, y) => x - y);
      b.msMed = s[s.length >> 1]; b.msMax = s[s.length - 1]; delete b.ms;
    }
    S[m] = byDrop;
  }
  return S;
}
