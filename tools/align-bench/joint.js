// Ground truth for the replay: a joint (panorama-style) solve for every
// screenshot's scale and position, from screenshot-to-screenshot matches only
// — independent of any composite, so it can't inherit a composite's mistakes.
//
// Expect a lot of false pairs: 15% (MIO) to 45% (Islets) of pairs with 20+
// consistent features were geometrically wrong, on repeating art. That is why
// the solve is robust (below), and why a disagreement between the truth and
// two independent matchers is worth checking at the pixels before anyone is
// blamed — weakly linked shots can still be placed wrong.

// Pairwise transforms q_a = k * q_b + t (shot b px -> shot a px), for pairs
// whose ROUGH positions overlap — `gt` is [{ i, w, h, x, y, k }], e.g. from
// registering each shot against an existing composite.
export async function pairwise(L, SF, gt, { minOv = 0.1, minInl = 30, eps = 2 } = {}) {
  const R = g => ({ x: g.x, y: g.y, w: g.w * g.k, h: g.h * g.k });
  const good = gt.filter(g => SF[g.i]);
  const out = [];
  for (let a = 0; a < good.length; a++) for (let b = a + 1; b < good.length; b++) {
    const A = R(good[a]), B = R(good[b]);
    const ix = Math.max(0, Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x));
    const iy = Math.max(0, Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y));
    const ov = ix * iy / Math.min(A.w * A.h, B.w * B.h);
    if (ov < minOv) continue;
    const FA = SF[good[a].i], FB = SF[good[b].i];
    const m = L.knn(FB.desc, FA.desc, 0.85);
    const r = L.ransacST(FB.kps, FA.kps, m, { eps, iters: 3000, kRange: [0.25, 4] });
    if (r && r.inliers >= minInl) out.push({ a: good[a].i, b: good[b].i, k: r.k, tx: r.tx, ty: r.ty, inl: r.inliers, ov });
    await L.breathe();
  }
  return out;
}

// The same, with no rough positions to go on: every pair of shots taken within
// `window` of each other (screenshots taken close together overlap most).
// `shots` is [{ i }] in capture order.
export async function pairsInWindow(L, SF, shots, { window = 25, minInl = 20, eps = 2 } = {}) {
  const out = [];
  for (let a = 0; a < shots.length; a++) {
    for (let b = a + 1; b < Math.min(shots.length, a + window); b++) {
      const FA = SF[shots[a].i], FB = SF[shots[b].i];
      if (!FA || !FB) continue;
      const m = L.knn(FB.desc, FA.desc, 0.85);
      const r = L.ransacST(FB.kps, FA.kps, m, { eps, iters: 3000, kRange: [0.25, 4] });
      if (r && r.inliers >= minInl) out.push({ a: shots[a].i, b: shots[b].i, k: r.k, tx: r.tx, ty: r.ty, inl: r.inliers });
    }
    await L.breathe();
  }
  return out;
}

function lsq(n, rows, gauge) {
  // rows: [{ i, j, v, w }] meaning x_j - x_i = v; gauge: [{ i, v }]
  const A = Array.from({ length: n }, () => new Float64Array(n));
  const b = new Float64Array(n);
  for (const r of rows) {
    A[r.j][r.j] += r.w; A[r.i][r.i] += r.w; A[r.i][r.j] -= r.w; A[r.j][r.i] -= r.w;
    b[r.j] += r.w * r.v; b[r.i] -= r.w * r.v;
  }
  for (const g of gauge) { A[g.i][g.i] += 1e6; b[g.i] += 1e6 * g.v; }
  // tiny ridge so disconnected shots stay finite (they are reported separately)
  for (let i = 0; i < n; i++) A[i][i] += 1e-9;
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    const d = A[i][i];
    for (let r = i + 1; r < n; r++) { const f = A[r][i] / d; if (!f) continue; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}

// connected component containing `root`, over the given pairs
function component(pairs, root) {
  const adj = new Map();
  for (const p of pairs) {
    (adj.get(p.a) || adj.set(p.a, []).get(p.a)).push(p.b);
    (adj.get(p.b) || adj.set(p.b, []).get(p.b)).push(p.a);
  }
  const seen = new Set([root]); const q = [root];
  while (q.length) { const v = q.pop(); for (const u of adj.get(v) || []) if (!seen.has(u)) { seen.add(u); q.push(u); } }
  return seen;
}

// Least squares over all the pairs: log-scales first, then positions with the
// scales fixed, holding shot `rootI` where `gt` has it. A plain solve collapses
// — the false pairs drag everything so far that the good ones look like
// outliers too — so the tolerances tighten step by step and the first passes
// only have to be roughly right to throw out the gross outliers. Returns
// { res: { [i]: { k, x, y, deg } } } for the shots connected to the root;
// `deg` is how many kept pairs support a shot (under 2 is not a placement).
export function solveRobust(pairs, gt, rootI, {
  kSched = [0.05, 0.02, 0.008, 0.008], pSched = [150, 40, 12, 5, 5],
} = {}) {
  const gtBy = Object.fromEntries(gt.map(g => [g.i, g]));
  const w = p => Math.min(1, p.inl / 150);
  // --- scale
  let use = pairs.slice(), comp, ids, col, logk;
  for (const kTol of kSched) {
    for (let it = 0; it < 4; it++) {
      comp = component(use, rootI);
      ids = [...comp].sort((a, b) => a - b);
      col = Object.fromEntries(ids.map((id, j) => [id, j]));
      const P = use.filter(p => comp.has(p.a) && comp.has(p.b));
      logk = lsq(ids.length, P.map(p => ({ i: col[p.a], j: col[p.b], v: Math.log(p.k), w: w(p) })), [{ i: col[rootI], v: Math.log(gtBy[rootI].k) }]);
      const next = use.filter(p => comp.has(p.a) && comp.has(p.b)
        && Math.abs(logk[col[p.b]] - logk[col[p.a]] - Math.log(p.k)) < kTol);
      if (next.length === use.length) break;
      use = next;
    }
  }
  const scaleKept = use.length;
  // --- translation, with the scales fixed
  let tx, ty;
  for (const pTol of pSched) {
    for (let it = 0; it < 4; it++) {
      comp = component(use, rootI);
      ids = [...comp].sort((a, b) => a - b);
      col = Object.fromEntries(ids.map((id, j) => [id, j]));
      const K = id => Math.exp(logk[col[id]] ?? 0);
      const P = use.filter(p => comp.has(p.a) && comp.has(p.b));
      tx = lsq(ids.length, P.map(p => ({ i: col[p.a], j: col[p.b], v: K(p.a) * p.tx, w: w(p) })), [{ i: col[rootI], v: gtBy[rootI].x }]);
      ty = lsq(ids.length, P.map(p => ({ i: col[p.a], j: col[p.b], v: K(p.a) * p.ty, w: w(p) })), [{ i: col[rootI], v: gtBy[rootI].y }]);
      const dp = p => {
        const gb = gtBy[p.b];
        const qb = { x: gb.w / 2, y: gb.h / 2 };
        const pa = { x: p.k * qb.x + p.tx, y: p.k * qb.y + p.ty };
        const wa = { x: K(p.a) * pa.x + tx[col[p.a]], y: K(p.a) * pa.y + ty[col[p.a]] };
        const wb = { x: K(p.b) * qb.x + tx[col[p.b]], y: K(p.b) * qb.y + ty[col[p.b]] };
        return Math.hypot(wa.x - wb.x, wa.y - wb.y);
      };
      const next = use.filter(p => comp.has(p.a) && comp.has(p.b) && dp(p) < pTol);
      if (next.length === use.length) break;
      use = next;
    }
    // scales may have lost their support along with those pairs: re-solve them
    comp = component(use, rootI);
    ids = [...comp].sort((a, b) => a - b);
    const colOld = col;
    col = Object.fromEntries(ids.map((id, j) => [id, j]));
    const P = use.filter(p => comp.has(p.a) && comp.has(p.b));
    const lk = lsq(ids.length, P.map(p => ({ i: col[p.a], j: col[p.b], v: Math.log(p.k), w: w(p) })), [{ i: col[rootI], v: Math.log(gtBy[rootI].k) }]);
    logk = lk;
    void colOld;
  }
  // final translation solve on the final set
  const K = id => Math.exp(logk[col[id]]);
  const P = use.filter(p => comp.has(p.a) && comp.has(p.b));
  tx = lsq(ids.length, P.map(p => ({ i: col[p.a], j: col[p.b], v: K(p.a) * p.tx, w: w(p) })), [{ i: col[rootI], v: gtBy[rootI].x }]);
  ty = lsq(ids.length, P.map(p => ({ i: col[p.a], j: col[p.b], v: K(p.a) * p.ty, w: w(p) })), [{ i: col[rootI], v: gtBy[rootI].y }]);
  const res = {};
  for (const id of ids) {
    const deg = P.filter(p => p.a === id || p.b === id).length;
    res[id] = { k: K(id), x: tx[col[id]], y: ty[col[id]], deg };
  }
  return { res, used: P.length, scaleKept, total: pairs.length };
}
