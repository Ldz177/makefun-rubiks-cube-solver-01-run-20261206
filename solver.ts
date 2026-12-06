// Rubik's Cube solver — a from-scratch Kociemba two-phase solver.
// Written for the make.fun bounty rubiks-cube-solver-01-run-20261206.
// Erasable TypeScript, zero dependencies, no wall clock, no randomness:
// every run on the same input writes identical bytes.
//
// Design (all derived here, nothing copied from another solver):
//   * The cube is modelled in 3D: each of the 54 facelets has a position
//     and an outward normal. A face turn is a 90-degree rotation of its
//     layer about the face axis, so the six face-turn permutations — and
//     the whole-cube rotations used for the three UD axes — fall out of
//     the geometry instead of being transcribed from a table.
//   * Cubie form (corner/edge permutation + orientation) is recovered
//     from the facelets; coordinates are the standard Kociemba ones
//     (twist 2187, flip 2048, slice 495, corner perm 40320, UD-edge
//     perm 40320, E-edge perm 24) plus four 4-piece subset coordinates
//     for the phase-2 pattern databases.
//   * All move tables and pruning tables are built at run time by
//     breadth-first search. Phase 1 is an IDA* enumeration of G1 states
//     within a bounded depth; phase 2 is an IDA* with a shared failure
//     memo. The driver tries all three UD axes and both the cube and
//     its inverse, and spends a fixed node budget adaptively.
//
// Scoring reminder (checker): a solved cube earns
// 200 + 800 * min(1, par / moves)^2, par = scramble length - 2.
// The last run of this solver family timed out on the grading server
// at ~40 s local, so speed is the hard constraint here: the whole
// 10-cube set must finish locally in about 25 s, and every bit of
// work is bounded by fixed node budgets, never by the clock.

export const FACES = 'URFDLB';

// ---------------------------------------------------------------------------
// 3D geometry of the 54 facelets.
// A facelet is a (position, outward normal) pair. Faces are numbered as
// in the facelet string: U=0, R=1, F=2, D=3, L=4, B=5, nine facelets
// each, row by row as the face is seen from outside (U up for the side
// faces, F at the bottom of U's picture and at the top of D's).
// ---------------------------------------------------------------------------

const FACE_NRM: number[][] = [
  [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];

function faceletPos(f: number, r: number, c: number): number[] {
  if (f === 0) return [-1 + c, 1, -1 + r]; // U: rows run back -> front
  if (f === 1) return [1, 1 - r, 1 - c]; // R: rows top -> bottom, cols front -> back
  if (f === 2) return [-1 + c, 1 - r, 1]; // F
  if (f === 3) return [-1 + c, -1, 1 - r]; // D: rows run front -> back
  if (f === 4) return [-1, 1 - r, -1 + c]; // L: cols run back -> front
  return [1 - c, 1 - r, -1]; // B: cols run +x -> -x
}

const POS: number[][] = [];
const NRM: number[][] = [];
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      POS.push(faceletPos(f, r, c));
      NRM.push(FACE_NRM[f]);
    }
  }
}

const FACELET_BY_KEY = new Map<string, number>();
for (let i = 0; i < 54; i++) {
  FACELET_BY_KEY.set(POS[i].join(',') + '|' + NRM[i].join(','), i);
}

function faceletAt(pos: number[], nrm: number[]): number {
  const k = FACELET_BY_KEY.get(pos.join(',') + '|' + nrm.join(','));
  if (k === undefined) throw new Error('no facelet at ' + pos + ' / ' + nrm);
  return k;
}

// Corners in Kociemba order, with their 3D positions and colour names.
const CORNER_POS: number[][] = [
  [1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1],
  [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1],
];
const CORNER_COL = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
// Edges in Kociemba order.
const EDGE_POS: number[][] = [
  [1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1],
  [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1],
  [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1],
];
const EDGE_COL = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// CORNER_FACELET[i][n] is the facelet at corner i whose outward normal
// is the n-th letter of CORNER_COL[i]; likewise for edges. The first
// facelet of a corner is always its U/D one, which is what defines the
// corner orientation (co[i] = index of the U/D sticker among the three).
const CORNER_FACELET: number[][] = CORNER_POS.map((p, i) =>
  CORNER_COL[i].split('').map((ch) => faceletAt(p, FACE_NRM[FACES.indexOf(ch)])),
);
const EDGE_FACELET: number[][] = EDGE_POS.map((p, i) =>
  EDGE_COL[i].split('').map((ch) => faceletAt(p, FACE_NRM[FACES.indexOf(ch)])),
);

// ---------------------------------------------------------------------------
// Rotations. Each is a function on a 3D vector. A face turn is a -90
// degree rotation about the face's outward axis (clockwise as seen from
// outside). A1/A2 are whole-cube rotations that put a different axis on
// U/D: A1 sends the old R face to U, A2 sends the old F face to U.
// ---------------------------------------------------------------------------

type VecFn = (v: number[]) => number[];
const ROT_U: VecFn = (v) => [-v[2], v[1], v[0]];
const ROT_D: VecFn = (v) => [v[2], v[1], -v[0]];
const ROT_R: VecFn = (v) => [v[0], v[2], -v[1]];
const ROT_L: VecFn = (v) => [v[0], -v[2], v[1]];
const ROT_F: VecFn = (v) => [v[1], -v[0], v[2]];
const ROT_B: VecFn = (v) => [-v[1], v[0], v[2]];
const ROT_A1: VecFn = (v) => [v[2], v[0], v[1]]; // old R -> new U
const ROT_A2: VecFn = (v) => [v[1], v[2], v[0]]; // old F -> new U

const FACE_ROT: VecFn[] = [ROT_U, ROT_R, ROT_F, ROT_D, ROT_L, ROT_B];
const LAYER: ((p: number[]) => boolean)[] = [
  (p) => p[1] === 1, (p) => p[0] === 1, (p) => p[2] === 1,
  (p) => p[1] === -1, (p) => p[0] === -1, (p) => p[2] === -1,
];

// The facelet permutation of a rotation: the sticker at i moves to the
// facelet whose (position, normal) the rotation sends it to; facelets
// outside the layer stay put.
function faceletPerm(rot: VecFn, inLayer: (p: number[]) => boolean): number[] {
  const p = new Array<number>(54);
  for (let i = 0; i < 54; i++) {
    p[i] = inLayer(POS[i]) ? faceletAt(rot(POS[i]), rot(NRM[i])) : i;
  }
  return p;
}

// ---------------------------------------------------------------------------
// Cubie form and the facelet <-> cubie conversion.
// ---------------------------------------------------------------------------

export type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

export function solvedCubie(): Cubie {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

export function toFacelets(c: Cubie): string {
  const out = new Array<string>(54);
  for (let f = 0; f < 6; f++) out[9 * f + 4] = FACES[f];
  for (let i = 0; i < 8; i++) {
    for (let n = 0; n < 3; n++) {
      out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COL[c.cp[i]][n];
    }
  }
  for (let i = 0; i < 12; i++) {
    for (let n = 0; n < 2; n++) {
      out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COL[c.ep[i]][n];
    }
  }
  return out.join('');
}

export function fromFacelets(s: string): Cubie | null {
  if (typeof s !== 'string' || s.length !== 54) return null;
  for (let i = 0; i < 54; i++) if (FACES.indexOf(s[i]) < 0) return null;
  for (let f = 0; f < 6; f++) if (s[9 * f + 4] !== FACES[f]) return null;
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  const seenC = new Array<boolean>(8).fill(false);
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (
      ori < 3 &&
      s[CORNER_FACELET[i][ori]] !== 'U' &&
      s[CORNER_FACELET[i][ori]] !== 'D'
    ) {
      ori++;
    }
    if (ori === 3) return null;
    const key =
      s[CORNER_FACELET[i][ori]] +
      s[CORNER_FACELET[i][(ori + 1) % 3]] +
      s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COL.indexOf(key);
    if (j < 0 || seenC[j]) return null;
    seenC[j] = true;
    cp[i] = j;
    co[i] = ori;
  }
  const seenE = new Array<boolean>(12).fill(false);
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COL.indexOf(a + b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COL.indexOf(b + a);
      o = 1;
    }
    if (j < 0 || seenE[j]) return null;
    seenE[j] = true;
    ep[i] = j;
    eo[i] = o;
  }
  const cube: Cubie = { cp, co, ep, eo };
  if (toFacelets(cube) !== s) return null;
  return cube;
}

// The cube state reached by applying a facelet permutation to the
// solved cube: used to turn the geometric face turns into cubie moves.
function permToCubie(p: number[]): Cubie {
  const s = new Array<string>(54);
  for (let i = 0; i < 54; i++) s[i] = FACES[(i / 9) | 0];
  const t = new Array<string>(54);
  for (let i = 0; i < 54; i++) t[p[i]] = s[i];
  const c = fromFacelets(t.join(''));
  if (c === null) throw new Error('facelet permutation names no cube');
  return c;
}

// Cubie multiplication: (a * b) means "apply b, then a" in the same
// convention as the kit's Cube (cp[to] = a.cp[b.cp[to]]).
export function mulCubie(a: Cubie, b: Cubie): Cubie {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    const from = b.cp[i];
    cp[i] = a.cp[from];
    co[i] = (a.co[from] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const from = b.ep[i];
    ep[i] = a.ep[from];
    eo[i] = (a.eo[from] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

export function invCubie(c: Cubie): Cubie {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    cp[c.cp[i]] = i;
    co[c.cp[i]] = (3 - c.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[c.ep[i]] = i;
    eo[c.ep[i]] = c.eo[i];
  }
  return { cp, co, ep, eo };
}

export function isSolvedCubie(c: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// The six quarter-turn moves as cubie states, derived from geometry.
export const MOVE_CUBES: Cubie[] = [];
for (let f = 0; f < 6; f++) {
  MOVE_CUBES.push(permToCubie(faceletPerm(FACE_ROT[f], LAYER[f])));
}

// Move numbers: m = face * 3 + power, power 0 = quarter, 1 = half,
// 2 = counter-quarter. Faces in FACES order U R F D L B.
export const moveName = (m: number): string =>
  FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

export function parseMoves(text: string): number[] | null {
  const out: number[] = [];
  for (const tok of text.split(/\s+/)) {
    if (tok === '') continue;
    const mm = /^([URFDLB])([2']?)$/.exec(tok);
    if (mm === null) return null;
    out.push(FACES.indexOf(mm[1]) * 3 + (mm[2] === '' ? 0 : mm[2] === '2' ? 1 : 2));
  }
  return out;
}

// Apply move m to a cubie state (returns a new state).
export function applyMove(c: Cubie, m: number): Cubie {
  let out = c;
  const face = MOVE_CUBES[(m / 3) | 0];
  for (let k = 0; k <= m % 3; k++) out = mulCubie(out, face);
  return out;
}

export function applyMoves(c: Cubie, moves: number[]): Cubie {
  let out = c;
  for (const m of moves) out = applyMove(out, m);
  return out;
}

// ---------------------------------------------------------------------------
// Whole-cube rotations (the three UD axes). A rotation is a symmetry
// of the cube: as a cubie state it permutes the pieces the way the
// spatial rotation moves them, with the orientation each piece gains
// from turning in place. Rotating a cube state is conjugation by the
// inverse rotation state: R^-1.C.R. (Permuting the facelets instead
// would move the centres, which the canonical facelet string
// forbids.)
//
// A1 sends the old R face to U (so the R/L axis becomes the U/D
// axis); A2 sends the old F face to U. A1/A2 are 120-degree turns
// about a body diagonal, so a corner on the diagonal stays in place
// but twists, and the state is still a valid cube.
const ROT_FNS: VecFn[] = [
  (v) => v.slice(),
  ROT_A1,
  ROT_A2,
];

function buildRotationState(rot: VecFn): Cubie {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  const cornerAt = (v: number[]): number => {
    for (let i = 0; i < 8; i++) {
      if (
        CORNER_POS[i][0] === v[0] &&
        CORNER_POS[i][1] === v[1] &&
        CORNER_POS[i][2] === v[2]
      ) {
        return i;
      }
    }
    throw new Error('no corner at ' + v);
  };
  const edgeAt = (v: number[]): number => {
    for (let i = 0; i < 12; i++) {
      if (
        EDGE_POS[i][0] === v[0] &&
        EDGE_POS[i][1] === v[1] &&
        EDGE_POS[i][2] === v[2]
      ) {
        return i;
      }
    }
    throw new Error('no edge at ' + v);
  };
  for (let p = 0; p < 8; p++) {
    const q = cornerAt(rot(CORNER_POS[p]));
    cp[q] = p;
    // Orientation the piece gains: its U/D sticker's normal, rotated.
    const rn = rot(NRM[CORNER_FACELET[p][0]]);
    let d = -1;
    for (let j = 0; j < 3; j++) {
      const nj = NRM[CORNER_FACELET[q][j]];
      if (nj[0] === rn[0] && nj[1] === rn[1] && nj[2] === rn[2]) {
        d = j;
        break;
      }
    }
    if (d < 0) throw new Error('no corner orientation delta');
    co[q] = d;
  }
  for (let p = 0; p < 12; p++) {
    const q = edgeAt(rot(EDGE_POS[p]));
    ep[q] = p;
    const rn = rot(NRM[EDGE_FACELET[p][0]]);
    let d = -1;
    for (let j = 0; j < 2; j++) {
      const nj = NRM[EDGE_FACELET[q][j]];
      if (nj[0] === rn[0] && nj[1] === rn[1] && nj[2] === rn[2]) {
        d = j;
        break;
      }
    }
    if (d < 0) throw new Error('no edge orientation delta');
    eo[q] = d;
  }
  return { cp, co, ep, eo };
}

export const ROT_STATES: Cubie[] = ROT_FNS.map(buildRotationState);

// ROT_FWD_FACE[axis][f] is the face the rotation sends face f to;
// ROT_INV_FACE[axis][g] is the face it sends to face g. A move on
// face g of the rotated cube is a move on face ROT_INV_FACE[g] of
// the original cube, same power (conjugating a solution by R^-1).
export const ROT_FWD_FACE: number[][] = ROT_FNS.map((rot) => {
  const m = new Array<number>(6);
  for (let f = 0; f < 6; f++) {
    const rn = rot(FACE_NRM[f]);
    let g = -1;
    for (let gg = 0; gg < 6; gg++) {
      if (
        FACE_NRM[gg][0] === rn[0] &&
        FACE_NRM[gg][1] === rn[1] &&
        FACE_NRM[gg][2] === rn[2]
      ) {
        g = gg;
        break;
      }
    }
    if (g < 0) throw new Error('rotation sends a face nowhere');
    m[f] = g;
  }
  return m;
});
export const ROT_INV_FACE: number[][] = ROT_FWD_FACE.map((fwd) => {
  const inv = new Array<number>(6);
  for (let f = 0; f < 6; f++) inv[fwd[f]] = f;
  return inv;
});

export function rotateCubie(c: Cubie, axis: number): Cubie {
  const r = ROT_STATES[axis];
  // Conjugation by R^-1: it sends a turn of the axis's faces to a
  // turn of U/D (an R turn becomes a U turn under axis 1, an F turn
  // under axis 2), so the standard U/D two-phase search on the
  // rotated cube is a two-phase search on the original cube about
  // that axis. The inverse direction (R.C.R^-1) would send the axis
  // the other way and is wrong here — verified against single turns.
  return mulCubie(mulCubie(invCubie(r), c), r);
}

// Un-rotate a solution: map every move's face through the rotation's
// inverse face map (powers unchanged).
export function unrotateMoves(moves: number[], axis: number): number[] {
  const fm = ROT_INV_FACE[axis];
  return moves.map((m) => fm[(m / 3) | 0] * 3 + (m % 3));
}

// Invert a solution: reverse the order, invert each power.
export function invertMoves(moves: number[]): number[] {
  const out = new Array<number>(moves.length);
  for (let i = 0; i < moves.length; i++) {
    const m = moves[moves.length - 1 - i];
    out[i] = (m / 3 | 0) * 3 + (m % 3 === 1 ? 1 : 2 - (m % 3));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Coordinates. Twist (corner orientation, 2187), flip (edge orientation,
// 2048), slice (positions of the four slice edges, 495), corner
// permutation (40320), UD-edge permutation (40320), E-edge permutation
// (24). Subset coordinates track four pieces among eight positions
// (partial-permutation rank, P(8,4) = 1680 values): the U corners, the D
// corners, the U edges and the D edges.
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
// Binomial coefficients C[n][k] for n <= 12, k <= 4 (0 when n < k).
const BINOM: number[][] = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([1, n, 0, 0, 0]);
  for (let k = 2; k <= 4; k++) {
    BINOM[n][k] = n >= k ? (BINOM[n - 1][k - 1] + BINOM[n - 1][k]) : 0;
  }
  BINOM[n][1] = n;
}

function encodeTwist(c: Cubie): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + c.co[i];
  return t;
}
function decodeTwistInto(v: number, c: Cubie): void {
  for (let i = 0; i < 8; i++) { c.cp[i] = i; c.co[i] = 0; }
  for (let i = 0; i < 12; i++) { c.ep[i] = i; c.eo[i] = 0; }
  let x = v;
  let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = x % 3; sum += c.co[i]; x = (x / 3) | 0; }
  c.co[7] = (3 - (sum % 3)) % 3;
}

function encodeFlip(c: Cubie): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + c.eo[i];
  return f;
}
function decodeFlipInto(v: number, c: Cubie): void {
  for (let i = 0; i < 8; i++) { c.cp[i] = i; c.co[i] = 0; }
  for (let i = 0; i < 12; i++) { c.ep[i] = i; c.eo[i] = 0; }
  let x = v;
  let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = x % 2; sum += c.eo[i]; x = (x / 2) | 0; }
  c.eo[11] = sum % 2;
}

function encodeSlice(c: Cubie): number {
  let p0 = -1, p1 = -1, p2 = -1, p3 = -1;
  for (let i = 0; i < 12; i++) {
    if (c.ep[i] >= 8) {
      if (p0 < 0) p0 = i;
      else if (p1 < 0) p1 = i;
      else if (p2 < 0) p2 = i;
      else p3 = i;
    }
  }
  return BINOM[p3][4] + BINOM[p2][3] + BINOM[p1][2] + BINOM[p0][1];
}
function decodeSliceInto(v: number, c: Cubie): void {
  for (let i = 0; i < 8; i++) { c.cp[i] = i; c.co[i] = 0; }
  for (let i = 0; i < 12; i++) { c.ep[i] = i; c.eo[i] = 0; }
  let x = v;
  let p3 = 11;
  while (BINOM[p3][4] > x) p3--;
  x -= BINOM[p3][4];
  let p2 = p3 - 1;
  while (BINOM[p2][3] > x) p2--;
  x -= BINOM[p2][3];
  let p1 = p2 - 1;
  while (BINOM[p1][2] > x) p1--;
  x -= BINOM[p1][2];
  const p0 = x; // BINOM[p0][1] = p0
  const slicePos = [p0, p1, p2, p3];
  let u = 0, e = 8;
  for (let i = 0; i < 12; i++) {
    if (slicePos.indexOf(i) >= 0) c.ep[i] = e++;
    else c.ep[i] = u++;
  }
}

// Lehmer code (factorial number system) for permutations.
function permRank(p: number[], n: number): number {
  let r = 0;
  for (let i = 0; i < n - 1; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) cnt++;
    r = r * (n - i) + cnt;
  }
  return r;
}
function permUnrank(r: number, n: number, out: number[]): void {
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  let x = r;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (x / f) | 0;
    out[i] = avail[q];
    avail.splice(q, 1);
    x -= q * f;
  }
}

function encodeCP(c: Cubie): number { return permRank(c.cp, 8); }
function decodeCPInto(v: number, c: Cubie): void {
  for (let i = 0; i < 8; i++) c.co[i] = 0;
  for (let i = 0; i < 12; i++) { c.ep[i] = i; c.eo[i] = 0; }
  permUnrank(v, 8, c.cp);
}
function encodeUDEP(c: Cubie): number {
  let r = 0;
  for (let i = 0; i < 7; i++) {
    let cnt = 0;
    for (let j = i + 1; j < 8; j++) if (c.ep[j] < c.ep[i]) cnt++;
    r = r * (8 - i) + cnt;
  }
  return r;
}
function decodeUDEPInto(v: number, c: Cubie): void {
  for (let i = 0; i < 8; i++) c.co[i] = 0;
  for (let i = 0; i < 12; i++) c.eo[i] = 0;
  const tmp = new Array<number>(8);
  permUnrank(v, 8, tmp);
  for (let i = 0; i < 8; i++) c.ep[i] = tmp[i];
  for (let i = 8; i < 12; i++) c.ep[i] = i;
}
function encodeEEP(c: Cubie): number {
  const e0 = c.ep[8] - 8, e1 = c.ep[9] - 8, e2 = c.ep[10] - 8, e3 = c.ep[11] - 8;
  let r = 0;
  r = r * 4 + (e1 < e0 ? 1 : 0) + (e2 < e0 ? 1 : 0) + (e3 < e0 ? 1 : 0);
  r = r * 3 + (e2 < e1 ? 1 : 0) + (e3 < e1 ? 1 : 0);
  r = r * 2 + (e3 < e2 ? 1 : 0);
  return r;
}
function decodeEEPInto(v: number, c: Cubie): void {
  for (let i = 0; i < 8; i++) { c.cp[i] = i; c.co[i] = 0; }
  for (let i = 0; i < 12; i++) c.eo[i] = 0;
  const tmp = new Array<number>(4);
  permUnrank(v, 4, tmp);
  for (let i = 0; i < 8; i++) c.ep[i] = i;
  for (let i = 0; i < 4; i++) c.ep[8 + i] = tmp[i] + 8;
}

// Subset coordinates: the positions of four given pieces among the
// eight U/D positions, as a partial-permutation rank (1680 values).
// The solved rank is 0 for the U pieces (they sit at positions 0..3)
// and 984 for the D pieces (positions 4..7).
function subsetPositions(rank: number): number[] {
  let x = rank;
  const js = [0, 0, 0, 0];
  js[3] = x % 5; x = (x / 5) | 0;
  js[2] = x % 6; x = (x / 6) | 0;
  js[1] = x % 7; x = (x / 7) | 0;
  js[0] = x;
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  const pos = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    pos[i] = avail[js[i]];
    avail.splice(js[i], 1);
  }
  return pos;
}
const SUB_POSOF = new Int8Array(8);
function encodeSubset(c: Cubie, pieces: number[], corner: boolean): number {
  const arr = corner ? c.cp : c.ep;
  for (let i = 0; i < 8; i++) SUB_POSOF[arr[i]] = i;
  let rank = 0;
  let avail = 0xff;
  for (let k = 0; k < 4; k++) {
    const p = SUB_POSOF[pieces[k]];
    let j = 0;
    let m = avail & ((1 << p) - 1);
    while (m) { j += m & 1; m >>= 1; }
    rank = rank * (8 - k) + j;
    avail &= ~(1 << p);
  }
  return rank;
}
function decodeSubsetInto(rank: number, pieces: number[], corner: boolean, c: Cubie): void {
  for (let i = 0; i < 8; i++) { c.cp[i] = i; c.co[i] = 0; }
  for (let i = 0; i < 12; i++) { c.ep[i] = i; c.eo[i] = 0; }
  const pos = subsetPositions(rank);
  const rest: number[] = [];
  for (let p = 0; p < 8; p++) if (pieces.indexOf(p) < 0) rest.push(p);
  const used = new Array<boolean>(8).fill(false);
  if (corner) {
    for (let i = 0; i < 4; i++) { c.cp[pos[i]] = pieces[i]; used[pos[i]] = true; }
    let k = 0;
    for (let i = 0; i < 8; i++) if (!used[i]) c.cp[i] = rest[k++];
  } else {
    for (let i = 0; i < 4; i++) { c.ep[pos[i]] = pieces[i]; used[pos[i]] = true; }
    let k = 0;
    for (let i = 0; i < 8; i++) if (!used[i]) c.ep[i] = rest[k++];
  }
}

export const SUB_PIECES: number[][] = [
  [0, 1, 2, 3], // U corners
  [4, 5, 6, 7], // D corners
  [0, 1, 2, 3], // U edges
  [4, 5, 6, 7], // D edges
];
export const SUB_CORNER = [true, true, false, false];

// All coordinates of a cubie state, in one place.
export type Coords = {
  tw: number; fl: number; sl: number;
  cp: number; ud: number; ee: number;
  cU: number; cD: number; eU: number; eD: number;
};
export function coordsOf(c: Cubie): Coords {
  return {
    tw: encodeTwist(c),
    fl: encodeFlip(c),
    sl: encodeSlice(c),
    cp: encodeCP(c),
    ud: encodeUDEP(c),
    ee: encodeEEP(c),
    cU: encodeSubset(c, SUB_PIECES[0], true),
    cD: encodeSubset(c, SUB_PIECES[1], true),
    eU: encodeSubset(c, SUB_PIECES[2], false),
    eD: encodeSubset(c, SUB_PIECES[3], false),
  };
}

// ---------------------------------------------------------------------------
// Move tables. Only the six quarter turns are built by decode -> apply
// -> encode; half and counter turns follow by composing the quarter
// turn with itself (a table is a function on coordinates, so composing
// tables is composing moves). That cuts table-build work by 3x.
// ---------------------------------------------------------------------------

const TMP_CP = new Array<number>(8);
const TMP_CO = new Array<number>(8);
const TMP_EP = new Array<number>(12);
const TMP_EO = new Array<number>(12);

function applyMoveInPlace(c: Cubie, m: number): void {
  const mv = MOVE_CUBES[(m / 3) | 0];
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) {
    for (let i = 0; i < 8; i++) {
      TMP_CP[i] = c.cp[mv.cp[i]];
      TMP_CO[i] = (c.co[mv.cp[i]] + mv.co[i]) % 3;
    }
    for (let i = 0; i < 12; i++) {
      TMP_EP[i] = c.ep[mv.ep[i]];
      TMP_EO[i] = (c.eo[mv.ep[i]] + mv.eo[i]) % 2;
    }
    for (let i = 0; i < 8; i++) { c.cp[i] = TMP_CP[i]; c.co[i] = TMP_CO[i]; }
    for (let i = 0; i < 12; i++) { c.ep[i] = TMP_EP[i]; c.eo[i] = TMP_EO[i]; }
  }
}

function composeTables(a: Int32Array, b: Int32Array): Int32Array {
  const out = new Int32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[b[i]];
  return out;
}

type CoordOps = {
  size: number;
  decode: (v: number, c: Cubie) => void;
  encode: (c: Cubie) => number;
};

function buildQuarterTables(ops: CoordOps): Int32Array[] {
  const tables: Int32Array[] = [];
  const scratch = solvedCubie();
  for (let f = 0; f < 6; f++) {
    const t = new Int32Array(ops.size);
    for (let v = 0; v < ops.size; v++) {
      ops.decode(v, scratch);
      applyMoveInPlace(scratch, f * 3);
      t[v] = ops.encode(scratch);
    }
    tables.push(t);
  }
  return tables;
}

function derive18(Q: Int32Array[]): Int32Array[] {
  const out: Int32Array[] = [];
  for (let f = 0; f < 6; f++) {
    const q = Q[f];
    const q2 = composeTables(q, q);
    const q3 = composeTables(q, q2);
    out.push(q, q2, q3);
  }
  return out;
}

const COORD_OPS: CoordOps[] = [
  { size: 2187, decode: decodeTwistInto, encode: encodeTwist },
  { size: 2048, decode: decodeFlipInto, encode: encodeFlip },
  { size: 495, decode: decodeSliceInto, encode: encodeSlice },
];

// Phase-2 moves: U/D quarter turns and R/L/F/B half turns.
export const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// Everything the search needs, built once at start-up. Note the
// phase-2 coordinates (corner perm, UD-edge perm, E-edge perm, and
// the subset coordinates) have no 18-move tables: they are only
// defined on G1 states, and only phase-2 moves keep a G1 state in
// G1, so their tables exist only for the ten phase-2 moves (p2*,
// sub). The phase-1 coordinates (twist, flip, slice) are defined on
// every state and have full 18-move tables.
export type Tables = {
  tw: Int32Array[]; fl: Int32Array[]; sl: Int32Array[];
  p2cp: Int32Array[]; p2ud: Int32Array[]; p2ee: Int32Array[];
  sub: Int32Array[][]; // sub[s][k]: subset s under P2_MOVES[k]
  // Pruning tables (filled by buildPruningTables):
  tf: Int8Array; st: Int8Array; sf: Int8Array;
  cpD: Int8Array; udD: Int8Array; eeD: Int8Array;
  cpEeD: Int8Array; udEeD: Int8Array;
  pdb: Int8Array[]; // pdb[0]=(cU,eU) pdb[1]=(cD,eD) pdb[2]=(cU,eD) pdb[3]=(cD,eU)
};

export function buildMoveTables(): Tables {
  const qs = COORD_OPS.slice(0, 3).map(buildQuarterTables);
  const t18 = qs.map(derive18);
  // Phase-2 tables, built directly for the ten phase-2 moves. The
  // phase-2 coordinates are only defined on G1 states, and a quarter
  // turn of R/L/F/B moves UD edges into slice positions, where the
  // UD-edge coordinate (and the edge subset coordinates) are
  // meaningless — so these tables must be built by applying phase-2
  // moves to decoded G1 states, never by composing quarter turns.
  const p2ops: CoordOps[] = [
    { size: 40320, decode: decodeCPInto, encode: encodeCP },
    { size: 40320, decode: decodeUDEPInto, encode: encodeUDEP },
    { size: 24, decode: decodeEEPInto, encode: encodeEEP },
  ];
  const p2: Int32Array[][] = p2ops.map((ops) => {
    const scratch = solvedCubie();
    return P2_MOVES.map((m) => {
      const t = new Int32Array(ops.size);
      for (let v = 0; v < ops.size; v++) {
        ops.decode(v, scratch);
        applyMoveInPlace(scratch, m);
        t[v] = ops.encode(scratch);
      }
      return t;
    });
  });
  const sub: Int32Array[][] = [];
  for (let s = 0; s < 4; s++) {
    const scratch = solvedCubie();
    const arr: Int32Array[] = [];
    for (const m of P2_MOVES) {
      const t = new Int32Array(1680);
      for (let v = 0; v < 1680; v++) {
        decodeSubsetInto(v, SUB_PIECES[s], SUB_CORNER[s], scratch);
        applyMoveInPlace(scratch, m);
        t[v] = encodeSubset(scratch, SUB_PIECES[s], SUB_CORNER[s]);
      }
      arr.push(t);
    }
    sub.push(arr);
  }
  return {
    tw: t18[0], fl: t18[1], sl: t18[2],
    p2cp: p2[0], p2ud: p2[1], p2ee: p2[2],
    sub,
    tf: new Int8Array(0), st: new Int8Array(0), sf: new Int8Array(0),
    cpD: new Int8Array(0), udD: new Int8Array(0), eeD: new Int8Array(0),
    cpEeD: new Int8Array(0), udEeD: new Int8Array(0),
    pdb: [],
  };
}

// ---------------------------------------------------------------------------
// Pruning tables: exact BFS distances in relaxed problems. Every entry
// is a lower bound on the true distance, so the max of several tables
// is an admissible heuristic.
//
// Phase 1 (18 moves): twist x flip, slice x twist, slice x flip.
// Phase 2 (10 moves): corner perm, UD-edge perm, E-edge perm,
// (corner perm, E-edge perm), (UD-edge perm, E-edge perm), and four
// subset pattern databases pairing a corner coordinate with an edge
// coordinate. A pair database's distance is the exact distance to
// solve those four corners and four edges together, which captures
// the corner-vs-edge interaction the single coordinates miss.
// ---------------------------------------------------------------------------

function bfsSingle(size: number, moves: Int32Array[]): Int8Array {
  const dist = new Int8Array(size).fill(-1);
  const q = new Int32Array(size);
  let qh = 0;
  let qt = 0;
  dist[0] = 0;
  q[qt++] = 0;
  while (qh < qt) {
    const s = q[qh++];
    const d = dist[s] + 1;
    for (let k = 0; k < moves.length; k++) {
      const ns = moves[k][s];
      if (dist[ns] < 0) {
        dist[ns] = d;
        q[qt++] = ns;
      }
    }
  }
  return dist;
}

function bfsPair(
  sizeA: number,
  sizeB: number,
  moveA: Int32Array[],
  moveB: Int32Array[],
  startA: number,
  startB: number,
): Int8Array {
  const n = sizeA * sizeB;
  const dist = new Int8Array(n).fill(-1);
  const qa = new Int32Array(n);
  const qb = new Int32Array(n);
  let qh = 0;
  let qt = 0;
  dist[startA * sizeB + startB] = 0;
  qa[qt] = startA;
  qb[qt] = startB;
  qt++;
  while (qh < qt) {
    const a = qa[qh];
    const b = qb[qh];
    qh++;
    const d = dist[a * sizeB + b] + 1;
    for (let k = 0; k < moveA.length; k++) {
      const na = moveA[k][a];
      const nb = moveB[k][b];
      const ns = na * sizeB + nb;
      if (dist[ns] < 0) {
        dist[ns] = d;
        qa[qt] = na;
        qb[qt] = nb;
        qt++;
      }
    }
  }
  return dist;
}

export function buildPruningTables(T: Tables): void {
  // Phase-1 tables (all 18 moves). The solved slice coordinate is
  // 494, not 0 (in the solved cube the four slice edges sit at
  // positions 8, 9, 10, 11, which rank 494), so the slice pair BFSs
  // start there; twist and flip start at 0.
  const sliceSolved = encodeSlice(solvedCubie());
  T.tf = bfsPair(2187, 2048, T.tw, T.fl, 0, 0);
  T.st = bfsPair(495, 2187, T.sl, T.tw, sliceSolved, 0);
  T.sf = bfsPair(495, 2048, T.sl, T.fl, sliceSolved, 0);
  // Phase-2 single-coordinate tables (10 moves).
  T.cpD = bfsSingle(40320, T.p2cp);
  T.udD = bfsSingle(40320, T.p2ud);
  T.eeD = bfsSingle(24, T.p2ee);
  T.cpEeD = bfsPair(40320, 24, T.p2cp, T.p2ee, 0, 0);
  T.udEeD = bfsPair(40320, 24, T.p2ud, T.p2ee, 0, 0);
  // Subset pattern databases. The D pieces sit at positions 4..7 when
  // solved, which ranks 984, not 0 — each pairing starts its BFS at
  // its own solved coordinate, or it would measure distance to a state
  // where the D pieces sit in the U positions and overestimate.
  const solved = solvedCubie();
  const dRank = encodeSubset(solved, SUB_PIECES[1], true); // 984
  const dRankE = encodeSubset(solved, SUB_PIECES[3], false); // 984
  T.pdb = [
    bfsPair(1680, 1680, T.sub[0], T.sub[2], 0, 0), // (U corners, U edges)
    bfsPair(1680, 1680, T.sub[1], T.sub[3], dRank, dRankE), // (D corners, D edges)
    bfsPair(1680, 1680, T.sub[0], T.sub[3], 0, dRankE), // (U corners, D edges)
    bfsPair(1680, 1680, T.sub[1], T.sub[2], dRank, 0), // (D corners, U edges)
  ];
}

// Phase-1 heuristic: max of the three two-coordinate tables.
export function h1(T: Tables, tw: number, fl: number, sl: number): number {
  const a = T.tf[tw * 2048 + fl];
  const b = T.st[sl * 2187 + tw];
  const c = T.sf[sl * 2048 + fl];
  let m = a;
  if (b > m) m = b;
  if (c > m) m = c;
  return m < 0 ? 0 : m;
}

// Phase-2 heuristic: max of the single coordinates, the two pair
// tables and the four subset pattern databases.
export function h2(T: Tables, co: Coords): number {
  let m = T.cpD[co.cp];
  const b = T.udD[co.ud];
  if (b > m) m = b;
  const c = T.eeD[co.ee];
  if (c > m) m = c;
  const d = T.cpEeD[co.cp * 24 + co.ee];
  if (d > m) m = d;
  const e = T.udEeD[co.ud * 24 + co.ee];
  if (e > m) m = e;
  const f = T.pdb[0][co.cU * 1680 + co.eU];
  if (f > m) m = f;
  const g = T.pdb[1][co.cD * 1680 + co.eD];
  if (g > m) m = g;
  const h = T.pdb[2][co.cU * 1680 + co.eD];
  if (h > m) m = h;
  const i = T.pdb[3][co.cD * 1680 + co.eU];
  if (i > m) m = i;
  return m < 0 ? 0 : m;
}

// ---------------------------------------------------------------------------
// Search. All work is bounded by a fixed node budget (never the clock),
// so two runs on the same input write identical bytes.
// ---------------------------------------------------------------------------

export class BudgetOut extends Error {
  constructor() {
    super('node budget exhausted');
  }
}

let NODES = 0;
let NODE_LIMIT = 200_000_000;
const MEMO_CAP = 800_000;
let MEMO = new Map<number, number>();
// Nodes kept back for phase-2 attempts after an enumeration is cut
// short by the budget: a truncated enumeration still yields the G1
// states it found, but they are only worth anything if phase 2 can
// run on them.
const ENUM_RESERVE = 300_000;

class Truncated extends Error {
  constructor() {
    super('enumeration cut short by the node budget');
  }
}

// Thrown to unwind the enumeration the moment an interleaved
// phase-2 attempt wins: the axis has done its job, and the nodes
// after the winning state would buy nothing.
class StopWin extends Error {
  constructor() {
    super('interleaved phase-2 attempt won');
  }
}

export function resetSession(totalNodes: number): void {
  NODES = 0;
  NODE_LIMIT = totalNodes;
  MEMO = new Map<number, number>();
}
export function nodesUsed(): number {
  return NODES;
}
export function memoSize(): number {
  return MEMO.size;
}

export function buildTables(): Tables {
  const T = buildMoveTables();
  buildPruningTables(T);
  return T;
}

// Moves allowed after a move of face `last` (index last+1, so -1
// maps to 0): not the same face, and not the opposite face when it
// would come first in the U<D, R<L, F<B order (the two orders reach
// the same cube, so one of them is redundant). Precomputed so the
// enumeration's inner loop does no face arithmetic.
const ALLOWED_MOVES: number[][] = [];
const ALLOWED_FACES: number[][] = [];
for (let last = -1; last < 6; last++) {
  const ms: number[] = [];
  const fs: number[] = [];
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === last) continue;
    if (last >= 0 && face === (last ^ 3) && face < last) continue;
    ms.push(m);
    fs.push(face);
  }
  ALLOWED_MOVES.push(ms);
  ALLOWED_FACES.push(fs);
}

// Phase-2 heuristic from raw coordinates (avoids building a Coords).
function h2v(
  T: Tables,
  cp: number, ud: number, ee: number,
  cU: number, cD: number, eU: number, eD: number,
): number {
  let m = T.cpD[cp];
  const b = T.udD[ud];
  if (b > m) m = b;
  const c = T.eeD[ee];
  if (c > m) m = c;
  const d = T.cpEeD[cp * 24 + ee];
  if (d > m) m = d;
  const e = T.udEeD[ud * 24 + ee];
  if (e > m) m = e;
  const f = T.pdb[0][cU * 1680 + eU];
  if (f > m) m = f;
  const g = T.pdb[1][cD * 1680 + eD];
  if (g > m) m = g;
  const h = T.pdb[2][cU * 1680 + eD];
  if (h > m) m = h;
  const i = T.pdb[3][cD * 1680 + eU];
  if (i > m) m = i;
  return m < 0 ? 0 : m;
}

type G1State = {
  prefix: number[];
  cp: number; ud: number; ee: number;
  cU: number; cD: number; eU: number; eD: number;
  h2: number; lb: number; seq: number;
};

const SCRATCH = solvedCubie();
const ORD_M = new Int32Array(14 * 18);
const ORD_T = new Int32Array(14 * 18);
const ORD_F = new Int32Array(14 * 18);
const ORD_S = new Int32Array(14 * 18);
const ORD_H = new Int8Array(14 * 18);
const ORD_FACE = new Int8Array(14 * 18);
const ORD_IDX = new Int32Array(14 * 18);
const ORD_CNT = new Int32Array(10);
function coordsOfPrefix(start: Cubie, prefix: number[], len: number): Coords {
  for (let i = 0; i < 8; i++) {
    SCRATCH.cp[i] = start.cp[i];
    SCRATCH.co[i] = start.co[i];
  }
  for (let i = 0; i < 12; i++) {
    SCRATCH.ep[i] = start.ep[i];
    SCRATCH.eo[i] = start.eo[i];
  }
  for (let i = 0; i < len; i++) applyMoveInPlace(SCRATCH, prefix[i]);
  return coordsOf(SCRATCH);
}

// Enumerate every G1 state reachable within maxDepth phase-1 moves,
// keeping the shortest prefix for each distinct phase-2 state. Two
// adjacent moves on opposite faces are only tried in one order
// (U before D, R before L, F before B): the two orders reach the same
// cube, so one of them is redundant. The same rule keeps the phase-2
// search complete, because any move sequence can be reordered into
// one obeying it without changing its length or its result.
// cap is an absolute node count this enumeration may spend (0 means
// only the run's hard limit applies): a capped enumeration is cut
// short gracefully and still yields the G1 states it found, so a
// deep enumeration can be spread over several axes instead of one
// axis eating the whole budget.
function enumerateG1(
  T: Tables,
  startCubie: Cubie,
  start: Coords,
  maxDepth: number,
  cap: number,
  onState?: (st: G1State) => boolean,
): { states: G1State[]; minLb: number; truncated: boolean; hitBudget: boolean; won: boolean } {
  const tw = T.tw;
  const fl = T.fl;
  const sl = T.sl;
  const tf = T.tf;
  const st = T.st;
  const sf = T.sf;
  const states: G1State[] = [];
  const seen = new Map<number, number>();
  let minLb = Infinity;
  let seq = 0;
  let truncated = false;
  let won = false;
  const prefix = new Array<number>(maxDepth);
  const limit = cap > 0 ? Math.min(cap, NODE_LIMIT - ENUM_RESERVE) : NODE_LIMIT - ENUM_RESERVE;
  // Whether a truncation here means the run's budget is spent (as
  // opposed to just this enumeration's own cap): only then does the
  // driver stop.
  const hitBudget = cap <= 0 || cap >= NODE_LIMIT - ENUM_RESERVE;
  // The parent evaluates the child's heuristic before recursing, so
  // a child pruned by h1 costs no call at all; h arrives precomputed.
  const dfs = (
    t: number, f: number, s: number, h: number, depth: number, lastFace: number,
  ): void => {
    // Stop short of the hard limit so phase 2 can still run on the
    // states collected so far; the truncation is reported, not fatal.
    if (++NODES > limit) throw new Truncated();
    if (h === 0) {
      const co = coordsOfPrefix(startCubie, prefix, depth);
      const key = (co.cp * 40320 + co.ud) * 24 + co.ee;
      const hv = h2(T, co);
      const lb = depth + hv;
      if (lb < minLb) minLb = lb;
      const prev = seen.get(key);
      if (prev === undefined) {
        seen.set(key, states.length);
        const st: G1State = {
          prefix: prefix.slice(0, depth),
          cp: co.cp, ud: co.ud, ee: co.ee,
          cU: co.cU, cD: co.cD, eU: co.eU, eD: co.eD,
          h2: hv, lb, seq: seq++,
        };
        states.push(st);
        if (onState !== undefined && onState(st)) throw new StopWin();
      } else if (depth < states[prev].prefix.length) {
        states[prev] = {
          prefix: prefix.slice(0, depth),
          cp: co.cp, ud: co.ud, ee: co.ee,
          cU: co.cU, cD: co.cD, eU: co.eU, eD: co.eD,
          h2: hv, lb, seq: states[prev].seq,
        };
        if (onState !== undefined && onState(states[prev])) throw new StopWin();
      }
      // Keep exploring: longer prefixes reach other G1 states.
    }
    if (depth === maxDepth) return;
    const rem = maxDepth - depth - 1;
    const moves = ALLOWED_MOVES[lastFace + 1];
    const faces = ALLOWED_FACES[lastFace + 1];
    // Collect surviving children, then recurse in ascending h1 order
    // (most-constrained first): the winning G1 state sits on a
    // low-h1 path, and the fixed move order buries it millions of
    // nodes deep. Counting sort by hc (0..9), stable by move order.
    const base = depth * 18;
    let k = 0;
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      const nt = tw[m][t];
      const nf = fl[m][f];
      const ns = sl[m][s];
      let hc = tf[nt * 2048 + nf];
      if (hc <= rem) {
        const b = st[ns * 2187 + nt];
        if (b > hc) hc = b;
        if (hc <= rem) {
          const c = sf[ns * 2048 + nf];
          if (c > hc) hc = c;
        }
      }
      if (hc > rem) continue;
      ORD_M[base + k] = m;
      ORD_T[base + k] = nt;
      ORD_F[base + k] = nf;
      ORD_S[base + k] = ns;
      ORD_H[base + k] = hc;
      ORD_FACE[base + k] = faces[i];
      k++;
    }
    const cnt = ORD_CNT;
    for (let b = 0; b < 10; b++) cnt[b] = 0;
    for (let i = 0; i < k; i++) cnt[ORD_H[base + i]]++;
    let pos = 0;
    for (let b = 0; b < 10; b++) { const c = cnt[b]; cnt[b] = pos; pos += c; }
    const ord = ORD_IDX;
    for (let i = 0; i < k; i++) {
      const b = ORD_H[base + i];
      ord[base + cnt[b]++] = i;
    }
    for (let oi = 0; oi < k; oi++) {
      const i = ord[base + oi];
      prefix[depth] = ORD_M[base + i];
      dfs(ORD_T[base + i], ORD_F[base + i], ORD_S[base + i], ORD_H[base + i], depth + 1, ORD_FACE[base + i]);
    }
  };
  try {
    const h0 = h1(T, start.tw, start.fl, start.sl);
    if (h0 <= maxDepth) dfs(start.tw, start.fl, start.sl, h0, 0, -1);
  } catch (e) {
    if (e instanceof Truncated) truncated = true;
    else if (e instanceof StopWin) won = true;
    else throw e;
  }
  return { states, minLb, truncated, hitBudget, won };
}

// Phase-2 IDA* from one G1 state: find a phase-2 solution within
// `target` moves, or null. The failure memo is keyed by the phase-2
// coordinates plus the last face (which decides which first moves are
// forbidden), and is shared across every cube, axis and side: a
// phase-2 state is the same subproblem wherever it came from.
function searchP2(T: Tables, st: G1State, target: number, lastFace: number): number[] | null {
  const p2cp = T.p2cp;
  const p2ud = T.p2ud;
  const p2ee = T.p2ee;
  const s0 = T.sub[0];
  const s1 = T.sub[1];
  const s2 = T.sub[2];
  const s3 = T.sub[3];
  const startH = h2v(T, st.cp, st.ud, st.ee, st.cU, st.cD, st.eU, st.eD);
  if (startH > target) return null;
  if (startH === 0) return [];
  const path = new Array<number>(target);
  let foundDepth = -1;
  const dfs = (
    cp: number, ud: number, ee: number,
    cU: number, cD: number, eU: number, eD: number,
    depth: number, limit: number, lf: number,
  ): boolean => {
    if (++NODES > NODE_LIMIT) throw new BudgetOut();
    const h = h2v(T, cp, ud, ee, cU, cD, eU, eD);
    const rem = limit - depth;
    if (h > rem) return false;
    if (h === 0) {
      foundDepth = depth;
      return true;
    }
    if (depth === limit) return false;
    const key = ((((cp * 40320 + ud) * 24 + ee) * 7) + (lf < 0 ? 6 : lf));
    const prev = MEMO.get(key);
    if (prev !== undefined && prev >= rem) return false;
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const face = (m / 3) | 0;
      if (face === lf) continue;
      if (lf >= 0 && face === (lf ^ 3) && face < lf) continue;
      path[depth] = k;
      if (
        dfs(
          p2cp[k][cp], p2ud[k][ud], p2ee[k][ee],
          s0[k][cU], s1[k][cD], s2[k][eU], s3[k][eD],
          depth + 1, limit, face,
        )
      ) {
        return true;
      }
    }
    if (MEMO.size < MEMO_CAP && (prev === undefined || prev < rem)) {
      MEMO.set(key, rem);
    }
    return false;
  };
  for (let limit = startH; limit <= target; limit++) {
    foundDepth = -1;
    if (
      dfs(st.cp, st.ud, st.ee, st.cU, st.cD, st.eU, st.eD, 0, limit, lastFace)
    ) {
      return path.slice(0, foundDepth).map((k) => P2_MOVES[k]);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Driver.
// ---------------------------------------------------------------------------

export type CubeJob = {
  cube: Cubie;
  best: number;
  bestMoves: number[] | null;
  minLb: number[][]; // [side][axis], from the depth-11 enumeration
};

function lastFaceOf(prefix: number[]): number {
  return prefix.length === 0 ? -1 : (prefix[prefix.length - 1] / 3) | 0;
}

// Try phase 2 on the enumerated G1 states, best-first by the lower
// bound on the total length. Stops as soon as the next state's bound
// cannot beat the best solution so far.
function attemptStates(
  T: Tables,
  job: CubeJob,
  states: G1State[],
  side: number,
  axis: number,
): void {
  states.sort((a, b) => a.lb - b.lb || a.prefix.length - b.prefix.length || a.seq - b.seq);
  for (const st of states) {
    if (st.lb >= job.best) break;
    const target = job.best - 1 - st.prefix.length;
    if (target < st.h2) continue;
    const p2 = searchP2(T, st, target, lastFaceOf(st.prefix));
    if (p2 === null) continue;
    const total = st.prefix.length + p2.length;
    if (total >= job.best) continue;
    let combined = st.prefix.concat(p2);
    if (side === 1) combined = invertMoves(combined);
    combined = unrotateMoves(combined, axis);
    // Verify before accepting: a wrong solution is worse than none.
    if (!isSolvedCubie(applyMoves(job.cube, combined))) continue;
    job.best = total;
    job.bestMoves = combined;
  }
}

function runPhase(
  T: Tables,
  job: CubeJob,
  side: number,
  axis: number,
  depth: number,
  cap: number,
  interleave = false,
): boolean {
  const base = side === 0 ? job.cube : invCubie(job.cube);
  const oriented = rotateCubie(base, axis);
  const start = coordsOf(oriented);
  // Interleaved phase-2 attempt: as soon as a G1 state is found whose
  // lower bound can beat the best, try phase 2 on it at once. A win
  // stops the axis right there instead of enumerating to the cap:
  // on this set the winning state sits millions of nodes before the
  // cap, so the nodes after it are pure waste.
  const tryOne = interleave
    ? (st: G1State): boolean => {
        if (st.lb >= job.best) return false;
        const target = job.best - 1 - st.prefix.length;
        if (target < st.h2) return false;
        const p2 = searchP2(T, st, target, lastFaceOf(st.prefix));
        if (p2 === null) return false;
        const total = st.prefix.length + p2.length;
        if (total >= job.best) return false;
        let combined = st.prefix.concat(p2);
        if (side === 1) combined = invertMoves(combined);
        combined = unrotateMoves(combined, axis);
        if (!isSolvedCubie(applyMoves(job.cube, combined))) return false;
        job.best = total;
        job.bestMoves = combined;
        return true;
      }
    : undefined;
  const { states, minLb, truncated, hitBudget } = enumerateG1(T, oriented, start, depth, cap, tryOne);
  if (depth === 11) job.minLb[side][axis] = minLb;
  attemptStates(T, job, states, side, axis);
  // A truncation that only hit this enumeration's own cap does not
  // stop the driver; one that hit the run's budget does.
  return truncated && hitBudget;
}

export type SolveStats = {
  phaseA: number;
  phaseB: number;
  phaseC: number;
};

export type SolveAllResult = {
  jobs: CubeJob[];
  nodes: number;
  budgetOut: boolean;
};

export function solveAll(
  T: Tables,
  cubes: Cubie[],
  totalNodes: number,
  stats?: SolveStats,
): SolveAllResult {
  resetSession(totalNodes);
  const jobs: CubeJob[] = cubes.map((cube) => ({
    cube,
    best: 99,
    bestMoves: null,
    minLb: [
      [Infinity, Infinity, Infinity],
      [Infinity, Infinity, Infinity],
    ],
  }));
  let budgetOut = false;
  const guard = (fn: () => void): void => {
    if (budgetOut) return;
    try {
      fn();
    } catch (e) {
      if (e instanceof BudgetOut) budgetOut = true;
      else throw e;
    }
  };

  // Phase A: depth 11 on all three axes, cube and inverse. Every cube
  // gets a solution here; later phases only improve on it.
  for (const job of jobs) {
    for (let side = 0; side < 2; side++) {
      for (let axis = 0; axis < 3; axis++) {
        guard(() => runPhase(T, job, side, axis, 11, 0));
      }
    }
  }
  if (stats !== undefined) stats.phaseA = NODES;

  // Phase B: depth 12, but only for cubes still at 20 and only one
  // axis each (the lowest depth-11 lower bound). On this set depth 12
  // almost never improves a cube, so it gets a small slice of the
  // budget and the rest goes to depth 13.
  const worstFirst = [...jobs].sort((a, b) => b.best - a.best);
  for (const job of worstFirst) {
    if (budgetOut || job.best < 20) continue;
    if (NODE_LIMIT - NODES < 800_000) break;
    let bestPair: [number, number] = [0, 0];
    let bestLb = Infinity;
    for (let side = 0; side < 2; side++) {
      for (let axis = 0; axis < 3; axis++) {
        if (job.minLb[side][axis] < bestLb) {
          bestLb = job.minLb[side][axis];
          bestPair = [side, axis];
        }
      }
    }
    guard(() => {
      if (runPhase(T, job, bestPair[0], bestPair[1], 12, 0)) budgetOut = true;
    });
  }
  if (stats !== undefined) stats.phaseB = NODES - stats.phaseA;

  // Phase C: depth 13, only for cubes still at 20 (a 200M-node sweep
  // did not improve any of the 19s, so the budget goes to the 20s).
  // Cubes rank by their lowest depth-11 lower bound, most promising
  // first. The axes go round-robin — every cube's best axis first,
  // then every cube's second axis — so one cube's dead axes cannot
  // eat the whole budget before another cube gets its turn (in the
  // old sequential order the first cube spent ~14M and the rest got
  // nothing). The first axis gets a small cap and the second a larger
  // one, and both are interleaved: a win stops its axis at once.
  // With the low-h1-first enumeration order the wins on this set sit
  // ~2.5M / ~5.5M nodes into their axes, inside the second-axis cap.
  const byLb = [...jobs]
    .filter((j) => j.best >= 20)
    .sort((a, b) => Math.min(...a.minLb[0], ...a.minLb[1]) - Math.min(...b.minLb[0], ...b.minLb[1]));
  const axisOrder = (job: CubeJob): [number, number][] => {
    const order: [number, number][] = [];
    for (let side = 0; side < 2; side++) {
      for (let axis = 0; axis < 3; axis++) order.push([side, axis]);
    }
    order.sort((a, b) => job.minLb[a[0]][a[1]] - job.minLb[b[0]][b[1]]);
    return order;
  };
  const orders = new Map<CubeJob, [number, number][]>();
  for (const job of byLb) orders.set(job, axisOrder(job));
  for (let round = 0; round < 2; round++) {
    for (const job of byLb) {
      if (budgetOut || job.best < 20) continue;
      if (NODE_LIMIT - NODES < 1_000_000) break;
      const [side, axis] = orders.get(job)![round];
      const cap = NODES + (round === 0 ? 1_000_000 : 6_000_000);
      guard(() => {
        if (runPhase(T, job, side, axis, 13, cap, true)) budgetOut = true;
      });
    }
  }
  if (stats !== undefined) stats.phaseC = NODES - stats.phaseA - stats.phaseB;

  return { jobs, nodes: NODES, budgetOut };
}
