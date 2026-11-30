// NURBS curves and surfaces for the IGES translator: evaluation, exact
// rational arcs and surfaces of revolution, reversal, clamping by knot
// insertion, and cubic interpolation for geometry with no exact form.
//
// Points are plain number arrays (2D or 3D). Knot vectors are expanded
// (each knot repeated by its multiplicity).

export type Pt = number[];

export interface NurbsCurve {
  degree: number;
  /** Expanded knot vector: poles.length + degree + 1 values. */
  knots: number[];
  poles: Pt[];
  /** Null for a polynomial curve (all weights 1). */
  weights: number[] | null;
}

export interface NurbsSurface {
  degU: number;
  degV: number;
  knotsU: number[];
  knotsV: number[];
  /** poles[i][j]: i runs along U, j along V. */
  poles: Pt[][];
  weights: number[][] | null;
}

// ---------- basics ----------

export const add = (a: Pt, b: Pt): Pt => a.map((x, i) => x + b[i]);
export const sub = (a: Pt, b: Pt): Pt => a.map((x, i) => x - b[i]);
export const mul = (a: Pt, s: number): Pt => a.map((x) => x * s);
export const dot = (a: Pt, b: Pt): number => a.reduce((s, x, i) => s + x * b[i], 0);
export const norm = (a: Pt): number => Math.sqrt(dot(a, a));
export const distance = (a: Pt, b: Pt): number => norm(sub(a, b));
export const cross = (a: Pt, b: Pt): Pt => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const unit = (a: Pt): Pt => {
  const l = norm(a);
  return l > 0 ? mul(a, 1 / l) : a.slice();
};

/** The parameter range a curve is defined on. */
export function curveDomain(c: NurbsCurve): [number, number] {
  return [c.knots[c.degree], c.knots[c.poles.length]];
}

export function surfaceDomain(s: NurbsSurface): [number, number, number, number] {
  return [s.knotsU[s.degU], s.knotsU[s.poles.length], s.knotsV[s.degV], s.knotsV[s.poles[0].length]];
}

/** Knot span index (The NURBS Book A2.1) for n control points. */
export function findSpan(n: number, p: number, t: number, knots: number[]): number {
  if (t >= knots[n]) {
    let k = n - 1;
    while (k > p && knots[k] >= knots[n]) k--;
    return k;
  }
  if (t <= knots[p]) {
    let k = p;
    while (k < n - 1 && knots[k + 1] <= knots[p]) k++;
    return k;
  }
  let lo = p, hi = n;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t < knots[mid]) hi = mid;
    else lo = mid;
  }
  return lo;
}

/** The p+1 non-zero basis functions at t in span k (A2.2). */
export function basisFuns(k: number, t: number, p: number, knots: number[]): number[] {
  const N = new Array<number>(p + 1).fill(0);
  const left = new Array<number>(p + 1).fill(0), right = new Array<number>(p + 1).fill(0);
  N[0] = 1;
  for (let j = 1; j <= p; j++) {
    left[j] = t - knots[k + 1 - j];
    right[j] = knots[k + j] - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const den = right[r + 1] + left[j - r];
      const tmp = den === 0 ? 0 : N[r] / den;
      N[r] = saved + right[r + 1] * tmp;
      saved = left[j - r] * tmp;
    }
    N[j] = saved;
  }
  return N;
}

export function curvePoint(c: NurbsCurve, t: number): Pt {
  const n = c.poles.length, p = c.degree, dim = c.poles[0].length;
  const k = findSpan(n, p, t, c.knots);
  const N = basisFuns(k, t, p, c.knots);
  const out = new Array<number>(dim).fill(0);
  let w = 0;
  for (let j = 0; j <= p; j++) {
    const i = k - p + j;
    const wi = c.weights ? c.weights[i] : 1;
    const f = N[j] * wi;
    for (let d = 0; d < dim; d++) out[d] += f * c.poles[i][d];
    w += f;
  }
  return w === 0 ? out : out.map((x) => x / w);
}

export function surfacePoint(s: NurbsSurface, u: number, v: number): Pt {
  const nu = s.poles.length, nv = s.poles[0].length;
  const ku = findSpan(nu, s.degU, u, s.knotsU), kv = findSpan(nv, s.degV, v, s.knotsV);
  const Nu = basisFuns(ku, u, s.degU, s.knotsU), Nv = basisFuns(kv, v, s.degV, s.knotsV);
  const out = [0, 0, 0];
  let w = 0;
  for (let a = 0; a <= s.degU; a++) {
    const i = ku - s.degU + a;
    for (let b = 0; b <= s.degV; b++) {
      const j = kv - s.degV + b;
      const f = Nu[a] * Nv[b] * (s.weights ? s.weights[i][j] : 1);
      const P = s.poles[i][j];
      out[0] += f * P[0]; out[1] += f * P[1]; out[2] += f * P[2];
      w += f;
    }
  }
  return w === 0 ? out : out.map((x) => x / w);
}

/** Distinct knots and their multiplicities. */
export function compressKnots(knots: number[]): { knots: number[]; mults: number[] } {
  const k: number[] = [], m: number[] = [];
  for (const t of knots) {
    if (k.length && Math.abs(t - k[k.length - 1]) <= 1e-13 * (1 + Math.abs(t))) m[m.length - 1]++;
    else { k.push(t); m.push(1); }
  }
  return { knots: k, mults: m };
}

export function expandKnots(knots: number[], mults: number[]): number[] {
  const out: number[] = [];
  knots.forEach((t, i) => { for (let m = 0; m < mults[i]; m++) out.push(t); });
  return out;
}

const allOne = (w: number[] | null) => !w || w.every((x) => Math.abs(x - 1) < 1e-12);

/** Drops weights that are all 1. */
export function simplifyCurve(c: NurbsCurve): NurbsCurve {
  return allOne(c.weights) ? { ...c, weights: null } : c;
}

export function simplifySurface(s: NurbsSurface): NurbsSurface {
  return !s.weights || s.weights.every((r) => allOne(r)) ? { ...s, weights: null } : s;
}

// ---------- transforms ----------

/** The same curve traversed the other way over the same parameter range. */
export function reverseCurve(c: NurbsCurve): NurbsCurve {
  const a = c.knots[0], b = c.knots[c.knots.length - 1];
  return {
    degree: c.degree,
    knots: c.knots.map((t) => a + b - t).reverse(),
    poles: c.poles.slice().reverse(),
    weights: c.weights ? c.weights.slice().reverse() : null,
  };
}

/** The surface with its U direction reversed: (u, v) maps to (a + b - u, v). */
export function reverseSurfaceU(s: NurbsSurface): NurbsSurface {
  const a = s.knotsU[0], b = s.knotsU[s.knotsU.length - 1];
  return {
    ...s,
    knotsU: s.knotsU.map((t) => a + b - t).reverse(),
    poles: s.poles.slice().reverse(),
    weights: s.weights ? s.weights.slice().reverse() : null,
  };
}

/** Swaps U and V. */
export function transposeSurface(s: NurbsSurface): NurbsSurface {
  const nu = s.poles.length, nv = s.poles[0].length;
  const poles: Pt[][] = [], weights: number[][] | null = s.weights ? [] : null;
  for (let j = 0; j < nv; j++) {
    poles.push([]);
    weights?.push([]);
    for (let i = 0; i < nu; i++) {
      poles[j].push(s.poles[i][j]);
      weights?.[j].push(s.weights![i][j]);
    }
  }
  return { degU: s.degV, degV: s.degU, knotsU: s.knotsV, knotsV: s.knotsU, poles, weights };
}

/** Applies a map to every pole (exact for affine maps). */
export function mapCurve(c: NurbsCurve, f: (p: Pt) => Pt): NurbsCurve {
  return { ...c, poles: c.poles.map(f) };
}

export function mapSurface(s: NurbsSurface, f: (p: Pt) => Pt): NurbsSurface {
  return { ...s, poles: s.poles.map((row) => row.map(f)) };
}

/** Moves a curve's parameter range to [t0, t1] (an affine change of parameter). */
export function reparamCurve(c: NurbsCurve, t0: number, t1: number): NurbsCurve {
  const [a, b] = [c.knots[0], c.knots[c.knots.length - 1]];
  const s = b > a ? (t1 - t0) / (b - a) : 1;
  return { ...c, knots: c.knots.map((t) => t0 + (t - a) * s) };
}

// ---------- knot insertion and clamping ----------

/** Homogeneous form: each pole times its weight, with the weight appended. */
const toH = (c: NurbsCurve): Pt[] => c.poles.map((p, i) => {
  const w = c.weights ? c.weights[i] : 1;
  return [...p.map((x) => x * w), w];
});

const fromH = (degree: number, knots: number[], hp: Pt[], rational: boolean): NurbsCurve => {
  const dim = hp[0].length - 1;
  return {
    degree,
    knots,
    poles: hp.map((h) => { const w = h[dim]; return h.slice(0, dim).map((x) => (w === 0 ? x : x / w)); }),
    weights: rational ? hp.map((h) => h[dim]) : null,
  };
};

/** Inserts knot t r times into homogeneous poles (The NURBS Book A5.1). */
function insertKnotH(p: number, knots: number[], hp: Pt[], t: number, r: number): { knots: number[]; hp: Pt[] } {
  const n = hp.length;
  // The span with knots[k] <= t < knots[k + 1]; t must lie strictly inside the knot vector.
  let k = -1;
  for (let i = 0; i < knots.length; i++) if (knots[i] <= t) k = i;
  if (k < p || k >= knots.length - 1) return { knots, hp };
  let s = 0;
  for (const x of knots) if (x === t) s++;
  r = Math.min(r, p - s);
  if (r <= 0) return { knots, hp };
  const nk = [...knots.slice(0, k + 1), ...new Array<number>(r).fill(t), ...knots.slice(k + 1)];
  const Q: Pt[] = new Array(n + r);
  for (let i = 0; i <= k - p; i++) Q[i] = hp[i];
  for (let i = k - s; i < n; i++) Q[i + r] = hp[i];
  const R: Pt[] = [];
  for (let i = 0; i <= p - s; i++) R[i] = hp[k - p + i].slice();
  let L = 0;
  for (let j = 1; j <= r; j++) {
    L = k - p + j;
    for (let i = 0; i <= p - j - s; i++) {
      const den = knots[i + k + 1] - knots[L + i];
      const a = den === 0 ? 0 : (t - knots[L + i]) / den;
      R[i] = R[i + 1].map((x, d) => a * x + (1 - a) * R[i][d]);
    }
    Q[L] = R[0];
    Q[k + r - j - s] = R[p - j - s];
  }
  for (let i = L + 1; i < k - s; i++) Q[i] = R[i - L];
  return { knots: nk, hp: Q };
}

const count = (knots: number[], t: number) => knots.reduce((n, x) => n + (x === t ? 1 : 0), 0);

/** Drops what lies before t, leaving t as a clamped start (multiplicity p+1). */
function cutStart(p: number, knots: number[], hp: Pt[], t: number): { knots: number[]; hp: Pt[] } {
  if (count(knots, t) < p) ({ knots, hp } = insertKnotH(p, knots, hp, t, p - count(knots, t)));
  const m = count(knots, t), i0 = knots.indexOf(t);
  if (i0 < 0) return { knots, hp };
  if (m >= p + 1) {
    const start = i0 + (m - p - 1);
    return { knots: knots.slice(start), hp: hp.slice(start) };
  }
  // Multiplicity p: pole i0-1 is the curve's point at t.
  return { knots: [t, ...knots.slice(i0)], hp: hp.slice(i0 - 1) };
}

/** Drops what lies after t, leaving t as a clamped end. */
function cutEnd(p: number, knots: number[], hp: Pt[], t: number): { knots: number[]; hp: Pt[] } {
  if (count(knots, t) < p) ({ knots, hp } = insertKnotH(p, knots, hp, t, p - count(knots, t)));
  const m = count(knots, t), last = knots.lastIndexOf(t);
  if (last < 0) return { knots, hp };
  if (m >= p + 1) {
    const k = knots.slice(0, last + 1 - (m - p - 1));
    return { knots: k, hp: hp.slice(0, k.length - p - 1) };
  }
  const i0 = last - p + 1;
  return { knots: [...knots.slice(0, last + 1), t], hp: hp.slice(0, i0) };
}

/** Restricts homogeneous poles to [t0, t1] with clamped ends. */
function clampH(p: number, knots: number[], hp: Pt[], t0: number, t1: number): { knots: number[]; hp: Pt[] } {
  // Snap to existing knots so equality tests find them.
  const snap = (t: number) => knots.find((x) => Math.abs(x - t) <= 1e-12 * (1 + Math.abs(t))) ?? t;
  const a = cutStart(p, knots, hp, snap(t0));
  return cutEnd(p, a.knots, a.hp, snap(t1));
}

/**
 * The curve on [t0, t1] with clamped ends (first and last knots repeated
 * degree+1 times), so its end poles are its end points.
 */
export function clampCurve(c: NurbsCurve, t0?: number, t1?: number): NurbsCurve {
  const [a, b] = curveDomain(c);
  const lo = Math.max(a, t0 ?? a), hi = Math.min(b, t1 ?? b);
  const p = c.degree;
  const clamped = c.knots.slice(0, p + 1).every((x) => x === lo) && c.knots.slice(-p - 1).every((x) => x === hi);
  if (clamped && c.knots.length === c.poles.length + p + 1) return c;
  const { knots, hp } = clampH(p, c.knots, toH(c), lo, hi);
  return fromH(p, knots, hp, !!c.weights);
}

/** Surface U-direction rows as homogeneous curves whose "poles" are whole V-columns. */
function surfaceRowsH(s: NurbsSurface): Pt[] {
  return s.poles.map((row, i) => row.flatMap((p, j) => {
    const w = s.weights ? s.weights[i][j] : 1;
    return [p[0] * w, p[1] * w, p[2] * w, w];
  }));
}

function surfaceFromRowsH(s: NurbsSurface, knotsU: number[], rows: Pt[]): NurbsSurface {
  const nv = rows[0].length / 4;
  const poles: Pt[][] = [], weights: number[][] = [];
  for (const r of rows) {
    const pr: Pt[] = [], wr: number[] = [];
    for (let j = 0; j < nv; j++) {
      const w = r[4 * j + 3];
      pr.push([r[4 * j], r[4 * j + 1], r[4 * j + 2]].map((x) => (w === 0 ? x : x / w)));
      wr.push(w);
    }
    poles.push(pr);
    weights.push(wr);
  }
  return { ...s, knotsU, poles, weights: s.weights ? weights : null };
}

/** The surface on the given range with clamped knots in both directions. */
export function clampSurface(s: NurbsSurface, range?: [number, number, number, number]): NurbsSurface {
  const [u0, u1, v0, v1] = surfaceDomain(s);
  const r = range ?? [u0, u1, v0, v1];
  const lo = (x: number, a: number, b: number) => Math.min(Math.max(x, a), b);
  const U0 = lo(r[0], u0, u1), U1 = lo(r[1], u0, u1), V0 = lo(r[2], v0, v1), V1 = lo(r[3], v0, v1);
  let out = s;
  const p = s.degU;
  const clampedU = s.knotsU.slice(0, p + 1).every((x) => x === U0) && s.knotsU.slice(-p - 1).every((x) => x === U1);
  if (!clampedU) {
    const { knots, hp } = clampH(p, s.knotsU, surfaceRowsH(s), U0, U1);
    out = surfaceFromRowsH(s, knots, hp);
  }
  const q = out.degV;
  const clampedV = out.knotsV.slice(0, q + 1).every((x) => x === V0) && out.knotsV.slice(-q - 1).every((x) => x === V1);
  if (!clampedV) {
    const t = transposeSurface(out);
    const { knots, hp } = clampH(q, t.knotsU, surfaceRowsH(t), V0, V1);
    out = transposeSurface(surfaceFromRowsH(t, knots, hp));
  }
  return out;
}

/** The iso-curve of a surface at constant v (along U), or at constant u (along V). */
export function isoCurve(s: NurbsSurface, dir: 'u' | 'v', at: number): NurbsCurve {
  // An iso-curve along U at v: combine the V-direction basis per U row.
  const src = dir === 'u' ? s : transposeSurface(s);
  const nv = src.poles[0].length, q = src.degV;
  const k = findSpan(nv, q, at, src.knotsV);
  const N = basisFuns(k, at, q, src.knotsV);
  const hp = src.poles.map((row, i) => {
    const h = [0, 0, 0, 0];
    for (let b = 0; b <= q; b++) {
      const j = k - q + b;
      const w = src.weights ? src.weights[i][j] : 1;
      h[0] += N[b] * row[j][0] * w; h[1] += N[b] * row[j][1] * w; h[2] += N[b] * row[j][2] * w; h[3] += N[b] * w;
    }
    return h;
  });
  return fromH(src.degU, src.knotsU, hp, !!src.weights);
}

// ---------- exact arcs and swept surfaces ----------

/** How a circular arc from a0 to a1 is split into rational quadratic pieces of at most 90 degrees. */
function arcPieces(a0: number, a1: number): number {
  return Math.max(1, Math.ceil((a1 - a0) / (Math.PI / 2) - 1e-9));
}

/**
 * An exact rational arc c + cos(t) e1 + sin(t) e2 for t in [a0, a1] (an
 * ellipse when e1 and e2 differ in length). The knots are the angles at the
 * piece boundaries, so the arc's parameter agrees with the angle there;
 * angleToParam gives it everywhere.
 */
export function arcCurve(c: Pt, e1: Pt, e2: Pt, a0: number, a1: number): NurbsCurve {
  const n = arcPieces(a0, a1);
  const d = (a1 - a0) / n;
  const w = Math.cos(d / 2);
  const at = (t: number) => add(c, add(mul(e1, Math.cos(t)), mul(e2, Math.sin(t))));
  const poles: Pt[] = [at(a0)], weights = [1], knots = [a0, a0, a0];
  for (let i = 0; i < n; i++) {
    const s = a0 + i * d, e = s + d, m = s + d / 2;
    poles.push(add(c, mul(add(mul(e1, Math.cos(m)), mul(e2, Math.sin(m))), 1 / w)), at(e));
    weights.push(w, 1);
    if (i < n - 1) knots.push(e, e);
  }
  knots.push(a1, a1, a1);
  return { degree: 2, knots, poles, weights };
}

/** The parameter of arcCurve(..., a0, a1) at angle t (tangent half-angle within each piece). */
export function angleToParam(a0: number, a1: number, t: number): number {
  const n = arcPieces(a0, a1);
  const d = (a1 - a0) / n;
  let i = Math.floor((t - a0) / d);
  i = Math.min(Math.max(i, 0), n - 1);
  const s = a0 + i * d;
  const tau = Math.tan((t - (s + d / 2)) / 2) / Math.tan(d / 4);
  return s + d * (1 + tau) / 2;
}

/** The angle at which arcCurve(..., a0, a1) has parameter u: the inverse of angleToParam. */
export function paramToAngle(a0: number, a1: number, u: number): number {
  const n = arcPieces(a0, a1);
  const d = (a1 - a0) / n;
  let i = Math.floor((u - a0) / d);
  i = Math.min(Math.max(i, 0), n - 1);
  const s = a0 + i * d;
  const tau = (2 * (u - s)) / d - 1;
  return s + d / 2 + 2 * Math.atan(tau * Math.tan(d / 4));
}

/**
 * Revolves a generatrix about an axis through angles [a0, a1]: U is the
 * angle direction (with arcCurve's parameter), V the generatrix's. `handed`
 * is -1 to turn the other way around the axis (a left-handed frame).
 */
export function revolveCurve(gen: NurbsCurve, O: Pt, Z: Pt, a0: number, a1: number, handed = 1): NurbsSurface {
  const z = unit(Z);
  const cols = gen.poles.map((Q) => {
    const c = add(O, mul(z, dot(sub(Q, O), z)));
    const e1 = sub(Q, c);
    const e2 = mul(cross(z, e1), handed);
    return arcCurve(c, e1, e2, a0, a1);
  });
  const arc = cols[0];
  const poles: Pt[][] = arc.poles.map((_, i) => cols.map((col) => col.poles[i]));
  const weights: number[][] = arc.poles.map((_, i) => gen.poles.map((__, j) => arc.weights![i] * (gen.weights ? gen.weights[j] : 1)));
  return { degU: 2, degV: gen.degree, knotsU: arc.knots, knotsV: gen.knots, poles, weights };
}

/** Sweeps a curve (U) along a vector: P(u, v) = C(u) + v d for v in [v0, v1]. */
export function extrudeCurve(c: NurbsCurve, d: Pt, v0: number, v1: number): NurbsSurface {
  return {
    degU: c.degree,
    degV: 1,
    knotsU: c.knots,
    knotsV: [v0, v0, v1, v1],
    poles: c.poles.map((p) => [add(p, mul(d, v0)), add(p, mul(d, v1))]),
    weights: c.weights ? c.weights.map((w) => [w, w]) : null,
  };
}

/** A straight segment as a degree-1 curve on [t0, t1]. */
export function lineCurve(a: Pt, b: Pt, t0 = 0, t1 = 1): NurbsCurve {
  return { degree: 1, knots: [t0, t0, t1, t1], poles: [a, b], weights: null };
}

/** The ruled surface between two curves (U along the curves, V from c0 to c1). */
export function ruledSurface(c0: NurbsCurve, c1: NurbsCurve): NurbsSurface | null {
  const [a, b] = compatible(c0, c1);
  if (!a) return null;
  return {
    degU: a.degree,
    degV: 1,
    knotsU: a.knots,
    knotsV: [0, 0, 1, 1],
    poles: a.poles.map((p, i) => [p, b!.poles[i]]),
    weights: a.weights || b!.weights ? a.poles.map((_, i) => [a.weights ? a.weights[i] : 1, b!.weights ? b!.weights[i] : 1]) : null,
  };
}

/** Two curves on [0, 1] with the same degree and knots (by degree elevation and knot insertion), or [null, null]. */
function compatible(c0: NurbsCurve, c1: NurbsCurve): [NurbsCurve | null, NurbsCurve | null] {
  let a = reparamCurve(clampCurve(c0), 0, 1), b = reparamCurve(clampCurve(c1), 0, 1);
  while (a.degree < b.degree) a = elevateDegree(a);
  while (b.degree < a.degree) b = elevateDegree(b);
  const merged = mergeKnots(a.knots, b.knots);
  a = refine(a, merged);
  b = refine(b, merged);
  if (a.poles.length !== b.poles.length) return [null, null];
  // Ruled surfaces need one weight per pole pair to stay exact; mismatched weights are approximated.
  if (a.weights && b.weights && a.weights.some((w, i) => Math.abs(w - b.weights![i]) > 1e-12)) return [null, null];
  return [a, b];
}

function mergeKnots(k0: number[], k1: number[]): number[] {
  const a = compressKnots(k0), b = compressKnots(k1);
  const out = new Map<number, number>();
  const put = (t: number, m: number) => {
    for (const [k, v] of out) if (Math.abs(k - t) < 1e-10) { out.set(k, Math.max(v, m)); return; }
    out.set(t, m);
  };
  a.knots.forEach((t, i) => put(t, a.mults[i]));
  b.knots.forEach((t, i) => put(t, b.mults[i]));
  return [...out.entries()].sort((x, y) => x[0] - y[0]).flatMap(([t, m]) => new Array<number>(m).fill(t));
}

/** Inserts knots until the curve's knot vector contains `target`. */
function refine(c: NurbsCurve, target: number[]): NurbsCurve {
  let knots = c.knots, hp = toH(c);
  const T = compressKnots(target);
  T.knots.forEach((t, i) => {
    const have = knots.filter((x) => Math.abs(x - t) < 1e-10).length;
    const snapped = knots.find((x) => Math.abs(x - t) < 1e-10) ?? t;
    if (T.mults[i] > have) ({ knots, hp } = insertKnotH(c.degree, knots, hp, snapped, T.mults[i] - have));
  });
  return fromH(c.degree, knots, hp, !!c.weights);
}

/** Raises a clamped curve's degree by one, exactly (via Bezier pieces). */
export function elevateDegree(c: NurbsCurve): NurbsCurve {
  const p = c.degree;
  // Split into Bezier pieces by raising every interior knot to multiplicity p.
  const { knots: ks, mults } = compressKnots(c.knots);
  let knots = c.knots, hp = toH(c);
  for (let i = 1; i < ks.length - 1; i++) if (mults[i] < p) ({ knots, hp } = insertKnotH(p, knots, hp, ks[i], p - mults[i]));
  const pieces = ks.length - 1;
  const outH: Pt[] = [];
  for (let s = 0; s < pieces; s++) {
    const seg = hp.slice(s * p, s * p + p + 1);
    const el: Pt[] = [seg[0]];
    for (let i = 1; i <= p; i++) {
      const a = i / (p + 1);
      el.push(seg[i - 1].map((x, d) => a * x + (1 - a) * seg[i][d]));
    }
    el.push(seg[p]);
    if (s > 0) el.shift();
    outH.push(...el);
  }
  const outKnots: number[] = [];
  ks.forEach((t, i) => {
    const m = i === 0 || i === ks.length - 1 ? p + 2 : p + 1;
    for (let j = 0; j < m; j++) outKnots.push(t);
  });
  return fromH(p + 1, outKnots, outH, !!c.weights);
}

// ---------- interpolation ----------

/**
 * Solves A x = B for a banded matrix whose row i has non-zeros only in
 * columns [i - w, i + w] (B-spline collocation matrices are totally
 * positive, so no pivoting is needed). Each B row is a vector.
 */
function solveBanded(A: number[][], B: number[][], w: number): number[][] {
  const n = A.length;
  const a = A.map((r) => r.slice());
  const b = B.map((r) => r.slice());
  for (let c = 0; c < n; c++) {
    const piv = a[c][c];
    if (Math.abs(piv) < 1e-300) throw new Error('Singular interpolation system');
    for (let r = c + 1; r <= Math.min(n - 1, c + w); r++) {
      const f = a[r][c] / piv;
      if (f === 0) continue;
      for (let k = c; k <= Math.min(n - 1, c + w); k++) a[r][k] -= f * a[c][k];
      for (let d = 0; d < b[r].length; d++) b[r][d] -= f * b[c][d];
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    for (let k = r + 1; k <= Math.min(n - 1, r + w); k++) {
      const f = a[r][k];
      if (f === 0) continue;
      for (let d = 0; d < b[r].length; d++) b[r][d] -= f * b[k][d];
    }
    for (let d = 0; d < b[r].length; d++) b[r][d] /= a[r][r];
  }
  return b;
}

/** Knots for interpolation at the given parameters by averaging (The NURBS Book 9.8). */
function averagedKnots(params: number[], p: number): number[] {
  const n = params.length;
  const knots = new Array<number>(n + p + 1).fill(0);
  for (let i = 0; i <= p; i++) { knots[i] = params[0]; knots[n + i] = params[n - 1]; }
  for (let j = 1; j < n - p; j++) {
    let s = 0;
    for (let i = j; i < j + p; i++) s += params[i];
    knots[j + p] = s / p;
  }
  return knots;
}

/** Global interpolation (A9.1): a polynomial curve through the points at the parameters. */
export function interpolate(points: Pt[], params: number[], degree = 3): NurbsCurve {
  const n = points.length;
  const p = Math.min(degree, n - 1);
  const knots = averagedKnots(params, p);
  const A: number[][] = [];
  for (let r = 0; r < n; r++) {
    const row = new Array<number>(n).fill(0);
    const k = findSpan(n, p, params[r], knots);
    const N = basisFuns(k, params[r], p, knots);
    for (let j = 0; j <= p; j++) row[k - p + j] = N[j];
    A.push(row);
  }
  const poles = solveBanded(A, points, p);
  return { degree: p, knots, poles, weights: null };
}

const uniform = (t0: number, t1: number, n: number) => Array.from({ length: n }, (_, i) => (i === n - 1 ? t1 : t0 + ((t1 - t0) * i) / (n - 1)));

/**
 * A cubic curve through samples of `ev` on [t0, t1], keeping the parameter
 * (the result at t is close to ev(t)), refined until it is within tol
 * halfway between samples.
 */
export function fitCurve(ev: (t: number) => Pt, t0: number, t1: number, tol: number, maxPoints = 2049): NurbsCurve {
  let n = 9;
  let best: NurbsCurve | null = null;
  for (;;) {
    const params = uniform(t0, t1, n);
    const c = interpolate(params.map(ev), params);
    let err = 0;
    for (let i = 0; i + 1 < n && err <= tol; i++) {
      const t = (params[i] + params[i + 1]) / 2;
      err = Math.max(err, distance(curvePoint(c, t), ev(t)));
    }
    best = c;
    if (err <= tol || n >= maxPoints) return best;
    n = Math.min(maxPoints, 2 * n - 1);
  }
}

/**
 * A bicubic surface through samples of `ev` on [u0, u1] x [v0, v1], keeping
 * the parameters, refined until it is within tol between samples.
 */
export function fitSurface(ev: (u: number, v: number) => Pt, u0: number, u1: number, v0: number, v1: number, tol: number, maxPoints = 129): NurbsSurface {
  let nu = 9, nv = 9;
  for (;;) {
    const us = uniform(u0, u1, nu), vs = uniform(v0, v1, nv);
    const grid = us.map((u) => vs.map((v) => ev(u, v)));
    // Interpolate along V for each u, then the resulting columns along U.
    const rows = grid.map((row) => interpolate(row, vs));
    const p = Math.min(3, nu - 1);
    const nvp = rows[0].poles.length;
    const cols: Pt[][] = [];
    for (let j = 0; j < nvp; j++) cols.push(interpolate(rows.map((r) => r.poles[j]), us).poles);
    const knotsU = averagedKnots(us, p);
    const s: NurbsSurface = { degU: p, degV: rows[0].degree, knotsU, knotsV: rows[0].knots, poles: us.map((_, i) => cols.map((c) => c[i])), weights: null };
    let errU = 0, errV = 0;
    for (let i = 0; i + 1 < nu; i++) {
      for (let j = 0; j < nv; j++) {
        const u = (us[i] + us[i + 1]) / 2;
        errU = Math.max(errU, distance(surfacePoint(s, u, vs[j]), ev(u, vs[j])));
      }
    }
    for (let i = 0; i < nu; i++) {
      for (let j = 0; j + 1 < nv; j++) {
        const v = (vs[j] + vs[j + 1]) / 2;
        errV = Math.max(errV, distance(surfacePoint(s, us[i], v), ev(us[i], v)));
      }
    }
    const doneU = errU <= tol || nu >= maxPoints, doneV = errV <= tol || nv >= maxPoints;
    if (doneU && doneV) return s;
    if (!doneU) nu = Math.min(maxPoints, 2 * nu - 1);
    if (!doneV) nv = Math.min(maxPoints, 2 * nv - 1);
  }
}
