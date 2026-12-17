# Auto-align bench — results (2026-09-23)

Measured against the app as of `bbfc3af`. The anti-aliased downscales (the
`*_HQ` rows below) shipped straight after these measurements, together with
skipping the polish on answers already below the bar, so from then on
`curT`/`curS` correspond to the `_HQ` rows. How to run it: [README.md](README.md).

## Data (in `data/`, not in git)
- `mio/` — 105 real MIO map screenshots (2026-07-25 16:14 → 07-27), `mio-composite.png`
  = the MIO backup composite of 2026-07-26 17:53 (5200×3400).
- `islets/` — 94 screenshots from 2026-07-24/25 (85 Islets maps, see `truth/islets.json`).
- `neg/` — in-game photos (note: `2026-07-26_055131.png` is actually MIO's whole-map
  overview, and it is placeable at ×3.11).

## Method
1. Ground truth, MIO: ORB (3000) per shot vs ORB (60k) on the backup composite,
   scale+translation RANSAC (lib.js `ransacST`), then a ROBUST JOINT SOLVE over
   shot-to-shot matches (joint.js `solveRobust`) — panorama-style, independent of the
   composite (`truth/mio.json`). 559 of 971 pairs consistent; composite vs joint:
   median 2.5 px / 0.16 %.
   The composite has a region (#16–#21, Jul 25 19:55→) ~19 px / 0.6 % off; both
   matchers independently put #16 17.4 px from where it sits in the composite.
2. Ground truth, Islets: joint solve only (360 of 654 pairs; all k ≈ 1.000 — one zoom).
   Weakly-linked shots #70, #73, #82 (and probably #84) are placed WRONG in
   `truth/islets.json` — pixel NCC at the truth spot ≈ 0, at the matchers' spot 0.91–0.97.
3. Replay (driver.js): paste shots in capture order at truth; at each step the next
   real shot starts at the app's size (last paste's k) centred on truth + an offset of
   10 % / 50 % / 120 % / 250 % of its width, and each method is asked to place it.
   exact = ≤3 px & ≤0.5 % size; close = ≤10 px & ≤2 %; else WRONG.

## Methods
- curT / curS — app's paste path (`Explored.autoAlign` + `alignAccepted`), size-locked /
  with the size ladder + scale-history shortlist (MIO's real setting).
- *_HQ — same, with `imageSmoothingQuality = 'high'` on the matcher's 5 downscales
  (now the shipped code — `REDUCE` in explored.js).
- fast / fast1 — feature-anchored (fast.js): cached ORB of the layer (cs 0.5 / 1),
  ORB on the shot, ratio-0.85 kNN, scale+translation RANSAC, then the app's own
  `polish()` + `distinctness()`; accept = ≥12 inliers & sharp ≥ 0.12.

## Results
MIO, 49 pastes (17 with a zoom change since the previous paste), joint truth:

| method | 10 % drop | 50 % drop | 250 % drop | time |
|---|---|---|---|---|
| curT | 31 ex / 17 ref / 1 close | 29 / 17 / 2 WRONG / 1 close | 0 / 48 ref / 1 WRONG (1390 px) | med 0.4 s |
| curS | 38 / 10 / 1 close | 36 / 10 / 2 WRONG / 1 close | 0 / 48 / 1 WRONG | med 0.4 s, max 5.3 s |
| curS_HQ (50 %) | | 39 / 9 / 0 WRONG / 1 close | | same |
| fast (cs 0.5) | 48 ex / 1 ref | 48 / 1 | 48 / 1 (also 48/1 with NO drop hint) | med 0.4 s |

- curT cover: correct 0.53–0.79 (median 0.65), wrong up to 0.60 → no separating bar.
  HQ lifts correct to p5 0.69 / median 0.78.
- Re-shots of mapped ground (20, size ~5–7 % off): curS 6 exact / 1 close / 2 WRONG /
  11 refused (6 of those refused the RIGHT answer), median 5.7 s; fast 17 / 2 close / 1 ref.
- Negatives: 22 photos + 18 never-mapped MIO shots → 0 false accepts for any method
  (fast's 2 "accepts" were the whole-map overview and #64 at the frontier — both
  verified correct placements, i.e. mislabelled negatives). curS spent 2.5–10 s on each.
  fast needed `distinctness` to reject #98 (22 consistent matches, flat surface).

Islets, 68 pastes (one zoom, repeating grid), after correcting #70/#73/#82:

| method | 10 % | 50 % | 250 % |
|---|---|---|---|
| curT | 54 ok / 7 WRONG (21–333 px) / 6 ref | ~50 / 9 WRONG / 8 ref | ~0 / ~10 WRONG / 55 ref |
| fast (cs 0.5) | 46–47 / 17–18 ref (small shots upscaled vs a half-res cache — a bug in the shortcut) | | |
| fast1 (cs 1) | 62 ok / 1 likely wrong (#84, sharp 0.15, NCC 0.26) / 3 ref | same | 59 / 1 / 6 ref |

Timings (fast, MIO): shot ORB ~20 ms, match ~200 ms, RANSAC ~7 ms, polish ~130 ms,
distinctness ~11 ms; half-res layer cache rebuild 0.3–0.5 s (full-res 0.8 s).

# Full-screen screenshots (2026-12-12)

A full-screen shot of a small map (Silksong's Gamorga, 2560×1440, the map about a
tenth of the picture) found its exact spot and was then refused: `distinctness`
averaged over the whole overlap, which is mostly the blurred game world behind the
map. Two changes in explored.js:

- `distinctness` is measured only where the composite has something drawn
  (`contrastMask`), and `ALIGN_MIN_SHARP` went from 0.12 to 0.15.
- `autoAlign` searches with just the part of the shot that has anything drawn in it
  (`contentBounds`) when that is under half the picture.

| | old | new |
|---|---|---|
| Gamorga full screen, UI cut, at its spot | sharp 0.064, refused | 0.59, placed within ~1 px |
| same, dropped 2000 px away / at 0.7× size | refused | placed |
| correct pastes, sharp (MIO + Islets, at truth) | from 0.139 | from 0.198 |
| photos and other games' screenshots, sharp | up to 0.115 | up to 0.114 |
| MIO, 50 % drop (69) | 45 exact / 3 close / 21 refused | the same |
| Islets, 50 % drop (68) | 50 exact / 11 WRONG / 7 refused | 50 exact / 8 WRONG / 10 refused |

(Islets includes the wrong truths listed above.) With the UI NOT cut out, the frame
round the map spans the screen, so nothing is trimmed and only a near drop lines up.
