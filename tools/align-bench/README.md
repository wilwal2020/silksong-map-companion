# Align bench

A replay benchmark for the custom-game auto-align (`Explored.autoAlign` in
`js/explored.js` and the paste flow in `js/app.js`), run on **real** screenshots.

Why real ones: two separate captures of the same ground agree far less than two
crops of one image do — the map is rendered on a different sub-pixel phase,
markers move, icons animate — so every calibration done on synthetic crops
looked better than the app performed. The bench rebuilds a map paste by paste,
in the order the screenshots were taken, and at every step asks each method to
place the next real screenshot, starting where the app would start it.

What it found is in [RESULTS.md](RESULTS.md).

## Files

- `bench.html` — the page to run it from. Loads OpenCV and nothing else.
- `run.js` — console entry point (below).
- `driver.js` — the replay loop and the verdicts (exact ≤3 px and ≤0.5 % size,
  close ≤10 px and ≤2 %, anything else accepted is WRONG).
- `replay.js` — the app's paste-time alignment restated for the bench. Keep it in
  step with `alignAccepted`, `scaleShortlist` and the paste flow in `app.js`.
- `fast.js` — the proposed replacement: feature-anchored alignment.
- `joint.js` — ground truth from screenshot-to-screenshot matches.
- `lib.js` — ORB, matching, the scale + translation RANSAC, pixel checks.
- `negs.js` — runs things that must *not* be placed (photos, unmapped areas).
- `truth/` — solved placements for the sets in RESULTS.md.
- `data/` — **not in git** (see `.gitignore`): the screenshots themselves.

## Data

Each set is a folder of screenshots plus a list in the order they were taken:

```
data/<set>/<file>.png
data/<set>/list.json     {"maps": [["file.png", width, height], ...]}
```

A map exported from the app (the composite) can go in `data/` too; it is only
used to get rough positions for choosing which screenshots overlap.

## Running

Serve the repository root (`python -m http.server 8123`), open
`http://localhost:8123/tools/align-bench/bench.html`, and in the console:

```js
const B = await import('./run.js');
await B.ready();
const truth = await B.truth('islets');
const out = await B.replay('islets', truth, { world: { w: 4000, h: 3600 } });
B.D.summarize(out, ['curT', 'curS', 'fast', 'fast1']);
```

`B.methods()` lists what can be compared; `curT`/`curS` are the app as it is,
with Resize off and on. A full run is slow — the size ladder alone takes seconds
per paste — so `stopAt` and `drops` are worth narrowing while iterating.

The browser caches modules hard. `run.js` loads the app's `explored.js` with a
fresh query string every time, but after editing the bench's own files, reload
the page (or bump a `?v=` on the import).

### Making truth for a new set

This reproduces `truth/mio.json` (about 15 minutes, most of it the first step):

```js
const shots = await B.list('mio');
const rough = await B.registerToComposite('mio', shots, 'mio-composite.png');
const good = rough.filter(g => g.k && g.inl >= 5);
const SF = await B.features('mio', good);
const pairs = await B.J.pairwise(B.L, SF, good, { minOv: 0.08, minInl: 20 });
const sol = B.J.solveRobust(pairs, good, 0);   // shots with deg < 2 are not placed
```

With no composite to get rough positions from (Islets), pair every shot with the
next 24 instead: `B.J.pairsInWindow(B.L, SF, shots)`, and hold whichever shot
has the most pairs.

Save it as `truth/<set>.json` — `{ "truth": [{ i, name, w, h, x, y, k, deg }] }`,
`sol.res[i]` joined with the shot list — since none of this survives a reload.

When two methods agree with each other to a pixel but not with the truth,
check the truth before blaming them: compare `L.denseCheck` at both spots.
Weakly linked screenshots can be placed wrong by the solve (RESULTS.md, Islets).
