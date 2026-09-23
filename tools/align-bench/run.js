// Console entry point for the bench — see README.md for a walk-through.
//
//   const B = await import('./run.js');
//   await B.ready();
//   const truth = await B.truth('islets');
//   const out = await B.replay('islets', truth, { world: { w: 4000, h: 3600 } });
//   B.D.summarize(out, ['curT', 'fast1']);
import * as L from './lib.js';
import * as J from './joint.js';
import * as R from './replay.js';
import * as D from './driver.js';
import * as F from './fast.js';
import * as N from './negs.js';

export { L, J, R, D, F, N };

const here = p => new URL(p, import.meta.url);

// bench.html starts OpenCV loading; this waits for it
export async function ready() { await window.cvReady; }

// The app's own Explored, loaded fresh: the browser caches modules hard, and a
// cached copy means measuring code that is no longer on disk.
export async function loadExplored() {
  return (await import(here(`../../js/explored.js?v=${Date.now()}`).href)).Explored;
}

// data/<dir>/list.json — { maps: [[file, width, height], ...] } in capture order
export async function list(dir) {
  const r = await fetch(here(`data/${dir}/list.json`));
  return (await r.json()).maps.map(([name, w, h], i) => ({ i, name, w, h }));
}

// truth/<name>.json — { truth: [{ i, name, w, h, x, y, k, deg }] }
export async function truth(name) {
  const r = await fetch(here(`truth/${name}.json`));
  return (await r.json()).truth;
}

// ORB features of each shot at its own resolution, keyed by `i`
export async function features(dir, shots, n = 3000) {
  const det = L.makeDetector('orb', n);
  const SF = {};
  for (const s of shots) {
    const bmp = await L.loadBitmap(here(`data/${dir}/${s.name}`).href);
    const gm = L.grayAndMask(L.toCanvas(bmp), { erode: 0 });
    SF[s.i] = L.detect(det, gm.gray, gm.mask);
    gm.gray.delete(); gm.mask.delete(); bmp.close();
    await L.breathe();
  }
  det.delete();
  return SF;
}

// Rough positions of each shot on an existing composite (data/<file>): ORB on
// both, scale + translation RANSAC. Good enough to choose which pairs overlap;
// NOT the truth — a composite carries every mistake made while building it.
export async function registerToComposite(dir, shots, file, { n = 60000 } = {}) {
  const comp = L.toCanvas(await L.loadBitmap(here(`data/${file}`).href));
  const gm = L.grayAndMask(comp, { erode: 6 });
  const det = L.makeDetector('orb', n);
  const CF = L.detect(det, gm.gray, gm.mask);
  det.delete(); gm.gray.delete(); gm.mask.delete();
  const detS = L.makeDetector('orb', 3000);
  const out = [];
  for (const s of shots) {
    const bmp = await L.loadBitmap(here(`data/${dir}/${s.name}`).href);
    const sc = L.toCanvas(bmp);
    const g = L.grayAndMask(sc, { erode: 0 });
    const SF = L.detect(detS, g.gray, g.mask);
    const m = L.knn(SF.desc, CF.desc, 0.85);
    const r = L.ransacST(SF.kps, CF.kps, m, { eps: 3, iters: 5000, kRange: [0.3, 4] });
    const dc = r ? L.denseCheck(comp, sc, L.rectFromST(r, sc)) : null;
    out.push({ ...s, k: r ? r.k : null, x: r ? r.tx : null, y: r ? r.ty : null, inl: r ? r.inliers : 0, ncc: dc ? dc.ncc : null });
    g.gray.delete(); g.mask.delete(); SF.desc.delete(); bmp.close();
    await L.breathe();
  }
  detS.delete(); CF.desc.delete();
  return out;
}

// the methods RESULTS.md compares, by name
export function methods(names = ['curT', 'curS', 'fast', 'fast1']) {
  const cur = r => r.r ? { cover: +r.r.cover.toFixed(2), sharp: r.r.sharp && +r.r.sharp.toFixed(2), k: +r.r.scale.toFixed(3) } : null;
  const feat = r => ({ inl: r.inl, why: r.why, sharp: r.sharp && +r.sharp.toFixed(2), m: r.matches, T: r.T });
  const all = {
    // the app, size locked (Resize off)
    curT: { name: 'curT', fn: (ex, bmp, start) => R.currentPaste(ex, bmp, start), extra: cur },
    // the app with Resize on: last size, known sizes, then the ladder
    curS: { name: 'curS', fn: (ex, bmp, start, c) => R.currentPaste(ex, bmp, start, { canScale: true, hist: c.hist }), extra: cur },
    // features against a half-resolution cache of the layer
    fast: { name: 'fast', cacheKey: 'h', buildCache: ex => F.buildCache(ex, { cs: 0.5, n: 30000 }),
      fn: (ex, bmp, start, c) => F.featFast(ex, bmp, start, c.caches.h, { win: 3 }), extra: feat },
    // features against a full-resolution cache — right for small screenshots
    fast1: { name: 'fast1', cacheKey: 'f', buildCache: ex => F.buildCache(ex, { cs: 1, n: 40000 }),
      fn: (ex, bmp, start, c) => F.featFast(ex, bmp, start, c.caches.f, { win: 3, minSide: 0 }), extra: feat },
  };
  return names.map(n => all[n]);
}

export const DROPS = [{ name: 'near', frac: 0.1 }, { name: 'mid', frac: 0.5 }, { name: 'vfar', frac: 2.5 }];

export async function replay(dir, truthList, {
  methods: ms = methods(), drops = DROPS, world, stopAt, log,
} = {}) {
  const Explored = await loadExplored();
  const { out } = await D.run({ R, Explored, truth: truthList, methods: ms, drops, world, stopAt, log, dir });
  return out;
}
