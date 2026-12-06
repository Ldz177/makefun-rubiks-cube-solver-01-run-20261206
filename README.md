[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/Ldz177/makefun-rubiks-cube-solver-01-run-20261206/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/Ldz177/makefun-rubiks-cube-solver-01-run-20261206/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

# Rubik's Cube solver — make.fun rubiks-cube-solver-01-run-20261206

A from-scratch Kociemba two-phase solver in dependency-free,
erasable TypeScript. No code is copied from any existing solver
(min2phase, cubejs, kociemba or similar): the cubie model, the
coordinate tables and the pruning tables are all derived from the
geometry of the cube and built at run time by breadth-first search.

## Algorithm

- **Model.** Each of the 54 facelets is given a 3D position and an
  outward normal; a face turn is a −90° rotation about that face's
  axis. The cubie move tables are derived by applying the facelet
  permutation to the solved cube and parsing it back, so the model is
  checked against the kit's `Cube` facelet-for-facelet.
- **Coordinates.** Twist (2187), flip (2048), slice (495), corner
  permutation (40320), UD-edge permutation (40320), E-edge
  permutation (24), plus four corner/edge subset coordinates
  (P(8,4) = 1680) used as pattern databases. Move tables for the
  quarter turns are built by decode → apply → encode; half and
  counter turns are compositions of them. Phase-2 tables are built
  directly from the ten phase-2 moves, never by composing quarter
  turns (a quarter turn of R/L/F/B moves UD edges into slice
  positions, where those coordinates are undefined).
- **Pruning tables (BFS at start-up).** Phase 1: twist×flip,
  slice×twist, slice×flip (maxima 9, 9, 9); the heuristic is their
  max. Phase 2: corner, UD-edge, E-edge, corner×E, UD×E, and the
  four subset pattern databases (maxima 13, 8, 4, 14, 12, and
  12/12/11/11); the heuristic is their max. The solved slice
  coordinate is 494, not 0.
- **Search.** Phase 1 is an IDA* enumeration of G1 states within a
  depth bound, deduplicated by phase-2 coordinates keeping the
  shortest prefix; opposite-face moves are tried in one order only.
  Phase 2 is IDA* with a failure memo keyed by the phase-2
  coordinates plus the last face, shared across every cube, axis and
  side (a phase-2 state is the same subproblem wherever it came
  from). The driver tries all three UD axes and both the cube and
  its inverse, and verifies every accepted solution against the
  original cube before keeping it.
- **Budget.** A fixed node budget for the whole 10-cube set
  (`TOTAL_NODES` in `main.ts`); the wall clock is never read and
  there is no randomness, so two runs write byte-identical outputs.
  The budget is spent adaptively: depth 11 everywhere first, then
  depth 12 for the cubes still at 20 moves (one axis each), then
  depth 13 for the cubes still at 20, round-robin — every cube's
  best axis first, then every cube's second axis — so one cube's
  dead axes cannot starve the rest. Both depth-13 axes are
  interleaved: a phase-2 attempt runs on each G1 state as it is
  found, and a win stops that axis at once. The phase-1
  enumeration visits children in ascending-h1 order (counting sort,
  stable by move order), which surfaces the winning G1 states
  millions of nodes earlier than the fixed move order did; the
  first depth-13 axis gets a small cap and the second a larger one.
- **Speed over score.** The previous run of this solver family
  scored well on the practice set but timed out on the grading
  server (about 40 s locally). This version is deliberately budgeted
  to finish the 10-cube set in about 23 s locally, well inside the
  60 s wall, even if that costs a few points.

## Local verification

Run with the kit's CLI (from the kit's `cli` directory):

```
node makefun.mjs grade-local --kit .. --bot <this directory> --driver process --worktree
```

Practice set (kit `practice/input/i001..i010`):

- **Score 711,299** (10/10 answered), per-instance
  i001 767313, i002 592000, i003 650000, i004 634349, i005 767313,
  i006 634349, i007 767313, i008 698615, i009 698615, i010 903125.
- **Lengths:** 19, 20, 20, 19, 19, 19, 19, 19, 19, 16.
- **Time:** 24.5 s and 24.8 s on the two executions (41% of the 60 s
  wall budget); the L1 regrade reproduced the output byte for byte.
- **Size:** 60,702 bytes over 4 files (main.ts, solver.ts, README.md
  plus LICENSE).
- Eight additional random 16–18-move scrambles were solved and
  every solution verified against the kit's own `Cube` (8/8 solved).

## How to run

The entry point is `main.ts` in the repository root. It reads
`$MAKEFUN_INPUT_DIR/<id>/cube.txt` and writes
`$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` (space-separated moves, or
an empty line if a cube is left unsolved). It needs only Node 22+
with type stripping; there are no dependencies and no network use.

```
node main.ts
```

## Files

- `main.ts` — I/O driver and the fixed node budget.
- `solver.ts` — the whole solver: geometry-derived cubie model,
  coordinates, move and pruning tables, two-phase IDA* search,
  and the adaptive budget driver.
- `LICENSE` — MIT.
- `README.md` — this file.
