// Entry point. Reads $MAKEFUN_INPUT_DIR/<id>/cube.txt for every
// instance, writes $MAKEFUN_OUTPUT_DIR/<id>/solution.txt: moves
// space-separated in the half-turn metric, at most 1024 bytes.
// An instance with no solution found writes an empty line, which is
// valid format and worth 0 points.
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input \
//     MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTables, fromFacelets, moveName, solveAll } from './solver.ts';

// Fixed node budget for the whole 10-cube set (no wall clock is read
// anywhere, so two runs write identical bytes). Nodes here count
// expanded states only: the phase-1 search evaluates a child's
// heuristic in its parent and never calls into a pruned child, so one
// counted node costs about 15 move transitions. Tuned so the run
// lands well inside the 60 s wall on the grading server: the previous
// run of this solver family timed out at ~40 s local, so the budget
// here is deliberately smaller and the phases spend it adaptively
// (depth 11 everywhere, depth 12 only for the worst cubes, the rest
// on depth 13, round-robin so no cube's dead axes starve the rest).
// The phase-1 enumeration now visits children in ascending-h1 order
// and phase 2 is attempted on G1 states as they are found, so wins
// surface millions of nodes earlier than in the fixed move order.
const TOTAL_NODES = 31_000_000;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(I).sort();
const cubes = [];
for (const id of ids) {
  const s = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const c = fromFacelets(s);
  if (c === null) throw new Error('bad cube.txt in ' + id);
  cubes.push(c);
}

const T = buildTables();
const { jobs } = solveAll(T, cubes, TOTAL_NODES);

for (let i = 0; i < ids.length; i++) {
  const moves = jobs[i].bestMoves;
  mkdirSync(join(O, ids[i]), { recursive: true });
  writeFileSync(
    join(O, ids[i], 'solution.txt'),
    moves === null ? '\n' : moves.map(moveName).join(' ') + '\n',
  );
}
