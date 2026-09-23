// False-positive test: things that must NOT be placed on the finished map, and
// real re-shots of already-mapped ground that must be.
import * as L from './lib.js';

export async function runSet({ ex, R, F, cacheH, items, learned, methods, rand, log = () => {} }) {
  const out = [];
  // drop points: centres of places that ARE on the map, so a matcher that wants
  // to find something nearby has every chance to
  for (const it of items) {
    const bmp = await L.loadBitmap(it.url);
    const w = bmp.width * learned, h = bmp.height * learned;
    const c = it.truth
      ? { x: it.truth.x + it.truth.w / 2 + (rand() - 0.5) * 0.2 * w, y: it.truth.y + it.truth.h / 2 + (rand() - 0.5) * 0.2 * h }
      : it.drop;
    const start = { x: c.x - w / 2, y: c.y - h / 2, w, h };
    const rec = { name: it.name, kind: it.kind, size: [bmp.width, bmp.height] };
    for (const m of methods) {
      const t0 = performance.now();
      let res;
      try { res = await m.fn(ex, bmp, start); } catch (e) { res = { ok: false, err: String(e) }; }
      const rect = res.rect || (res.r ? { x: res.r.x, y: res.r.y, w: res.r.w, h: res.r.h } : null);
      const e = it.truth && rect ? R.rectErr(rect, it.truth) : null;
      rec[m.name] = { ok: !!res.ok, ms: Math.round(performance.now() - t0), pos: e ? +e.pos.toFixed(1) : null, size: e ? +e.size.toFixed(2) : null, extra: m.extra ? m.extra(res) : undefined };
      await L.breathe();
    }
    out.push(rec); log(rec);
    bmp.close();
  }
  return out;
}
