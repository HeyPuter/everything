// Converts IGES entities into faces in millimetres: surfaces with their
// boundary loops of model-space curves. Trimmed surfaces (144), bounded
// surfaces (143), bounded planes (108), untrimmed surfaces, manifold solid
// B-reps (186) and subfigure instances (408) are read; curves and points on
// their own are not bodies and are left out.

import { IgesError, type IgesEntity, type IgesFile, int, num } from './parse';
import {
  type NurbsCurve, type NurbsSurface, type Pt, add, arcCurve, clampCurve, clampSurface, cross, curveDomain, curvePoint, distance, dot,
  elevateDegree, extrudeCurve, fitCurve, isoCurve, lineCurve, mapCurve, mapSurface, mul, norm, reparamCurve, reverseCurve, revolveCurve, ruledSurface, sub,
  surfaceDomain, surfacePoint, unit,
} from './nurbs';

export type Curve3 =
  | { kind: 'line'; a: Pt; b: Pt }
  /** c + r (cos t x + sin t y) for t from a0 to a1 (x, y orthonormal). */
  | { kind: 'circle'; c: Pt; x: Pt; y: Pt; r: number; a0: number; a1: number }
  | { kind: 'ellipse'; c: Pt; x: Pt; y: Pt; r1: number; r2: number; a0: number; a1: number }
  | { kind: 'nurbs'; n: NurbsCurve };

export type Surf =
  | { kind: 'plane'; o: Pt; z: Pt; x: Pt }
  | { kind: 'cylinder'; o: Pt; z: Pt; x: Pt; r: number }
  /** Radius r at o, growing along z at the semi-angle (radians, positive). */
  | { kind: 'cone'; o: Pt; z: Pt; x: Pt; r: number; angle: number }
  | { kind: 'sphere'; o: Pt; z: Pt; x: Pt; r: number }
  | { kind: 'torus'; o: Pt; z: Pt; x: Pt; R: number; r: number }
  | { kind: 'revolution'; curve: Curve3; o: Pt; z: Pt }
  | { kind: 'extrusion'; curve: Curve3; d: Pt }
  | { kind: 'nurbs'; n: NurbsSurface };

export interface TrimmedFace {
  surface: Surf;
  /** False when the surface's normal is the other way round from the file's surface (the loops run counterclockwise about that one). */
  sense: boolean;
  /** Loops of model-space curves, head to tail; the outer one first. */
  loops: Curve3[][];
}

export interface BrepFace { surface: Surf; sense: boolean; loops: { e: number; fwd: boolean }[][] }
export interface Brep {
  vertices: Pt[];
  edges: { curve: Curve3; v0: number; v1: number }[];
  /** The outer shell first, then voids. */
  shells: BrepFace[][];
}

export interface IgesModel {
  faces: TrimmedFace[];
  breps: Brep[];
  /** Faces that could not be read. */
  skipped: number;
  problems: string[];
  /** The file's resolution in millimetres (0 when it gives none). */
  resolution: number;
  /** Largest coordinate, for tolerances. */
  size: number;
}

// ---------- transforms: [R (3x3, row-major) | T] ----------

type Mat = number[];
const IDENT: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const scaleMat = (s: number): Mat => [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0];
const apply = (m: Mat, p: Pt): Pt => [
  m[0] * p[0] + m[1] * p[1] + m[2] * (p[2] ?? 0) + m[3],
  m[4] * p[0] + m[5] * p[1] + m[6] * (p[2] ?? 0) + m[7],
  m[8] * p[0] + m[9] * p[1] + m[10] * (p[2] ?? 0) + m[11],
];
const applyDir = (m: Mat, d: Pt): Pt => [m[0] * d[0] + m[1] * d[1] + m[2] * d[2], m[4] * d[0] + m[5] * d[1] + m[6] * d[2], m[8] * d[0] + m[9] * d[1] + m[10] * d[2]];
/** a after b. */
function compose(a: Mat, b: Mat): Mat {
  const o = new Array<number>(12);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) o[r * 4 + c] = a[r * 4] * b[c] + a[r * 4 + 1] * b[4 + c] + a[r * 4 + 2] * b[8 + c];
    o[r * 4 + 3] = a[r * 4] * b[3] + a[r * 4 + 1] * b[7] + a[r * 4 + 2] * b[11] + a[r * 4 + 3];
  }
  return o;
}
/** How much a transform scales lengths (uniform scaling assumed). */
const scaleOf = (m: Mat) => Math.cbrt(Math.abs(m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]))) || 1;

const perpendicular = (z: Pt): Pt => unit(Math.abs(z[0]) < 0.9 ? cross(z, [1, 0, 0]) : cross(z, [0, 1, 0]));

// ---------- curves ----------

export function curveStart(c: Curve3): Pt {
  switch (c.kind) {
    case 'line': return c.a;
    case 'circle': return add(c.c, add(mul(c.x, c.r * Math.cos(c.a0)), mul(c.y, c.r * Math.sin(c.a0))));
    case 'ellipse': return add(c.c, add(mul(c.x, c.r1 * Math.cos(c.a0)), mul(c.y, c.r2 * Math.sin(c.a0))));
    case 'nurbs': return curvePoint(c.n, curveDomain(c.n)[0]);
  }
}

export function curveEnd(c: Curve3): Pt {
  switch (c.kind) {
    case 'line': return c.b;
    case 'circle': return add(c.c, add(mul(c.x, c.r * Math.cos(c.a1)), mul(c.y, c.r * Math.sin(c.a1))));
    case 'ellipse': return add(c.c, add(mul(c.x, c.r1 * Math.cos(c.a1)), mul(c.y, c.r2 * Math.sin(c.a1))));
    case 'nurbs': return curvePoint(c.n, curveDomain(c.n)[1]);
  }
}

export function reverse(c: Curve3): Curve3 {
  switch (c.kind) {
    case 'line': return { kind: 'line', a: c.b, b: c.a };
    // Mirror the angle: t -> -t with y -> -y keeps the points.
    case 'circle': return { ...c, y: mul(c.y, -1), a0: -c.a1, a1: -c.a0 };
    case 'ellipse': return { ...c, y: mul(c.y, -1), a0: -c.a1, a1: -c.a0 };
    case 'nurbs': return { kind: 'nurbs', n: reverseCurve(c.n) };
  }
}

/** A curve as one NURBS (exact). */
export function toNurbs(c: Curve3): NurbsCurve {
  switch (c.kind) {
    case 'line': return lineCurve(c.a, c.b);
    case 'circle': return arcCurve(c.c, mul(c.x, c.r), mul(c.y, c.r), c.a0, c.a1);
    case 'ellipse': return arcCurve(c.c, mul(c.x, c.r1), mul(c.y, c.r2), c.a0, c.a1);
    case 'nurbs': return c.n;
  }
}

/** Joins curves end to end into one NURBS (degree raised to the highest, C0 joins). */
export function joinNurbs(list: NurbsCurve[]): NurbsCurve {
  if (list.length === 1) return clampCurve(list[0]);
  const deg = Math.max(...list.map((c) => c.degree));
  let t = 0;
  const parts = list.map((c0) => {
    let c = clampCurve(c0);
    while (c.degree < deg) c = elevateDegree(c);
    const len = Math.max(1e-9, distance(c.poles[0], c.poles[c.poles.length - 1]) || 1);
    c = reparamCurve(c, t, t + len);
    t += len;
    return c;
  });
  const rational = parts.some((c) => c.weights);
  const poles: Pt[] = [...parts[0].poles];
  const weights: number[] = [...(parts[0].weights ?? parts[0].poles.map(() => 1))];
  const knots = parts[0].knots.slice(0, -1);
  for (const c of parts.slice(1)) {
    let w = c.weights ?? c.poles.map(() => 1);
    // Scale the weights so the shared pole has one weight (the curve is unchanged).
    const f = weights[weights.length - 1] / w[0];
    w = w.map((x) => x * f);
    poles.push(...c.poles.slice(1));
    weights.push(...w.slice(1));
    knots.push(...c.knots.slice(deg + 1, -1));
  }
  knots.push(t);
  return { degree: deg, knots, poles, weights: rational ? weights : null };
}

const near = (a: Pt, b: Pt, tol: number) => distance(a, b) <= tol;

/** Orders a loop head to tail, reversing pieces drawn the other way. */
function orientLoop(loop: Curve3[], tol: number): Curve3[] {
  const out: Curve3[] = [];
  for (let i = 0; i < loop.length; i++) {
    let c = loop[i];
    if (out.length) {
      const prev = curveEnd(out[out.length - 1]);
      if (!near(curveStart(c), prev, tol) && near(curveEnd(c), prev, tol)) c = reverse(c);
    } else if (loop.length > 1) {
      // The first piece: it must lead into the second.
      const next = loop[1];
      const e = curveEnd(c);
      if (!near(e, curveStart(next), tol) && !near(e, curveEnd(next), tol)) {
        const s = curveStart(c);
        if (near(s, curveStart(next), tol) || near(s, curveEnd(next), tol)) c = reverse(c);
      }
    }
    out.push(c);
  }
  return out;
}

const isDegenerate = (c: Curve3, tol: number) => {
  if (c.kind === 'line') return near(c.a, c.b, tol);
  if (c.kind === 'circle') return c.r <= tol;
  if (c.kind === 'nurbs') return c.n.poles.every((p) => near(p, c.n.poles[0], tol));
  return false;
};

// ---------- the converter ----------

export function convertIges(file: IgesFile): IgesModel {
  return new Converter(file).run();
}

class Converter {
  private faces: TrimmedFace[] = [];
  private breps: Brep[] = [];
  private skipped = 0;
  private problems: string[] = [];
  private tol: number;
  private size = 0;
  private transforms = new Map<number, Mat>();

  constructor(private file: IgesFile) {
    this.tol = Math.max((file.resolution || 0) * file.unit, 1e-6);
  }

  private ent(de: number): IgesEntity {
    const e = this.file.entities.get(de);
    if (!e) throw new IgesError(`Entity ${de} is missing`);
    return e;
  }

  private p(e: IgesEntity, i: number, fallback = 0) { return num(e.params[i], fallback); }
  private ip(e: IgesEntity, i: number, fallback = 0) { return int(e.params[i], fallback); }

  /** The transform an entity's coordinates are placed with (its 124, after the parent's). */
  private placed(e: IgesEntity, parent: Mat): Mat {
    return e.transform > 0 ? compose(parent, this.matrix(e.transform)) : parent;
  }

  private matrix(de: number, depth = 0): Mat {
    const hit = this.transforms.get(de);
    if (hit) return hit;
    const e = this.ent(de);
    if (e.type !== 124 || depth > 50) return IDENT;
    const v = Array.from({ length: 12 }, (_, i) => this.p(e, i, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0][i]));
    const m = e.transform > 0 && e.transform !== de ? compose(this.matrix(e.transform, depth + 1), v) : v;
    this.transforms.set(de, m);
    return m;
  }

  private note(p: Pt) {
    for (const x of p) this.size = Math.max(this.size, Math.abs(x));
  }

  run(): IgesModel {
    const all = [...this.file.entities.values()];
    const units = scaleMat(this.file.unit);
    const isRoot = (e: IgesEntity) => e.subordinate === 0 || e.subordinate === 2;
    const visible = all.filter((e) => isRoot(e) && !e.blank);
    // Everything blanked: take what there is (some systems blank whole models).
    const roots = (visible.some((e) => FACE_TYPES.has(e.type)) ? visible : all.filter(isRoot)).filter((e) => e.use !== 5);
    for (const e of roots) this.root(e, units, 0);
    if (!this.faces.length && !this.breps.length) {
      const curves = all.some((e) => [100, 102, 104, 106, 110, 112, 126].includes(e.type));
      throw new IgesError(this.skipped
        ? `None of the surfaces in this IGES file could be read (${this.problems[0] ?? 'unsupported entities'}).`
        : curves ? 'This IGES file has only curves or points: there are no surfaces or solids to import.' : 'This IGES file has no surfaces or solids to import.');
    }
    return { faces: this.faces, breps: this.breps, skipped: this.skipped, problems: this.problems, resolution: (this.file.resolution || 0) * this.file.unit, size: this.size };
  }

  private fail(e: IgesEntity, err: unknown) {
    this.skipped++;
    const msg = err instanceof Error ? err.message : String(err);
    if (this.problems.length < 20) this.problems.push(`${e.type}#${e.de}: ${msg}`);
  }

  private root(e: IgesEntity, m: Mat, depth: number) {
    if (depth > 20) return;
    try {
      switch (e.type) {
        case 144: this.trimmed(e, m); break;
        case 143: this.bounded(e, m); break;
        case 186: this.msbo(e, m); break;
        case 108: if (e.form === 1) this.boundedPlane(e, m); break;
        // An untrimmed surface on its own is a face over its whole domain.
        case 128: case 118: case 120: case 122: case 114: this.untrimmed(e, m); break;
        case 408: this.instance(e, m, depth); break;
        default: break;
      }
    } catch (err) {
      this.fail(e, err);
    }
  }

  // ----- faces -----

  private trimmed(e: IgesEntity, parent: Mat) {
    const m = this.placed(e, parent);
    const { surf, nurbs, sense } = this.surface(this.ip(e, 0), m);
    const n1 = this.ip(e, 1), n2 = this.ip(e, 2);
    const loops: Curve3[][] = [];
    if (n1 === 0) {
      if (!nurbs) throw new IgesError('an unbounded surface has no outer boundary');
      loops.push(naturalLoop(nurbs, this.tol));
    } else loops.push(this.curveOnSurface(this.ip(e, 3), m, nurbs));
    for (let i = 0; i < n2; i++) loops.push(this.curveOnSurface(this.ip(e, 4 + i), m, nurbs));
    this.addFace(surf, sense, loops);
  }

  private bounded(e: IgesEntity, parent: Mat) {
    const m = this.placed(e, parent);
    const { surf, sense } = this.surface(this.ip(e, 1), m);
    const n = this.ip(e, 2);
    const loops: Curve3[][] = [];
    for (let i = 0; i < n; i++) {
      const b = this.ent(this.ip(e, 3 + i));
      const bm = this.placed(b, m);
      const k = this.ip(b, 3);
      const loop: Curve3[] = [];
      let at = 4;
      for (let j = 0; j < k; j++) {
        const crv = this.ip(b, at), sense = this.ip(b, at + 1, 1), nk = this.ip(b, at + 2);
        let cs = this.curves(crv, bm);
        if (sense === 2) cs = cs.reverse().map(reverse);
        loop.push(...cs);
        at += 3 + nk;
      }
      loops.push(loop);
    }
    this.addFace(surf, sense, loops);
  }

  private boundedPlane(e: IgesEntity, parent: Mat) {
    const m = this.placed(e, parent);
    const { surf } = this.surface(e.de, parent);
    const ptr = this.ip(e, 4);
    if (!ptr) return;
    this.addFace(surf, true, [this.curves(ptr, m)]);
  }

  private untrimmed(e: IgesEntity, m: Mat) {
    const { surf, nurbs, sense } = this.surface(e.de, m);
    if (!nurbs) throw new IgesError('an unbounded surface has no boundary');
    this.addFace(surf, sense, [naturalLoop(nurbs, this.tol)]);
  }

  private addFace(surface: Surf, sense: boolean, loops: Curve3[][]) {
    const clean = loops.map((l) => orientLoop(l.filter((c) => !isDegenerate(c, this.tol * 0.01)).map((c) => recogniseCurve(c, this.tol)), Math.max(this.tol * 10, 1e-4))).filter((l) => l.length);
    if (!clean.length) throw new IgesError('the face has no boundary');
    for (const l of clean) for (const c of l) this.note(curveStart(c));
    this.faces.push({ surface, sense, loops: clean });
  }

  /** A 142's boundary as model-space curves; from the parameter-space curve when there is no model-space one. */
  private curveOnSurface(de: number, parent: Mat, nurbs: NurbsSurface | null): Curve3[] {
    const e = this.ent(de);
    if (e.type !== 142) return this.curves(de, parent);
    const m = this.placed(e, parent);
    const bptr = this.ip(e, 2), cptr = this.ip(e, 3);
    if (cptr) {
      try {
        return this.curves(cptr, m);
      } catch (err) {
        if (!bptr || !nurbs) throw err;
      }
    }
    if (!bptr || !nurbs) throw new IgesError('a boundary has no curve');
    return this.paramCurves(bptr).map((c2) => {
      const [a, b] = curveDomain(c2);
      const ev = (t: number) => { const q = curvePoint(c2, t); return surfacePoint(nurbs, q[0], q[1]); };
      return { kind: 'nurbs', n: fitCurve(ev, a, b, Math.max(this.tol, 1e-7)) } as Curve3;
    });
  }

  /** Curves in a surface's parameter space, as 2D NURBS. */
  private paramCurves(de: number): NurbsCurve[] {
    return this.curves(de, IDENT, true).map((c) => mapCurve(toNurbs(c), (p) => [p[0], p[1]]));
  }

  // ----- curves -----

  /** Model-space curve pieces in order (composites flattened). */
  curves(de: number, parent: Mat, param = false, depth = 0): Curve3[] {
    const e = this.ent(de);
    if (depth > 50) throw new IgesError('composite curves nest too deeply');
    const m = param ? IDENT : this.placed(e, parent);
    const s = scaleOf(m);
    switch (e.type) {
      case 110: return [{ kind: 'line', a: apply(m, [this.p(e, 0), this.p(e, 1), this.p(e, 2)]), b: apply(m, [this.p(e, 3), this.p(e, 4), this.p(e, 5)]) }];
      case 100: {
        const zt = this.p(e, 0);
        const c = [this.p(e, 1), this.p(e, 2)], a = [this.p(e, 3), this.p(e, 4)], b = [this.p(e, 5), this.p(e, 6)];
        const r = Math.hypot(a[0] - c[0], a[1] - c[1]);
        const a0 = Math.atan2(a[1] - c[1], a[0] - c[0]);
        let a1 = Math.atan2(b[1] - c[1], b[0] - c[0]);
        if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-9 * Math.max(1, r)) a1 = a0 + 2 * Math.PI;
        while (a1 <= a0 + 1e-12) a1 += 2 * Math.PI;
        const x = applyDir(m, [1, 0, 0]), y = applyDir(m, [0, 1, 0]);
        return [{ kind: 'circle', c: apply(m, [c[0], c[1], zt]), x: unit(x), y: unit(y), r: r * s, a0, a1 }];
      }
      case 102: {
        const n = this.ip(e, 0);
        const out: Curve3[] = [];
        for (let i = 0; i < n; i++) out.push(...this.curves(this.ip(e, 1 + i), m, param, depth + 1));
        return out;
      }
      case 104: return [this.conic(e, m)];
      case 106: return this.polyline(e, m);
      case 112: return [{ kind: 'nurbs', n: mapCurve(this.parametricSpline(e), (p) => apply(m, p)) }];
      case 126: {
        const n = this.bspline(e);
        return [{ kind: 'nurbs', n: param ? n : mapCurve(n, (p) => apply(m, p)) }];
      }
      case 116: throw new IgesError('a boundary is a single point');
      default: throw new IgesError(`curve type ${e.type} is not supported`);
    }
  }

  private bspline(e: IgesEntity): NurbsCurve {
    const K = this.ip(e, 0), M = this.ip(e, 1);
    const poly = this.ip(e, 4) === 1;
    const nk = K + M + 2;
    if (K < 0 || M < 1 || K + 1 < M || nk > 1e7) throw new IgesError('a B-spline curve has invalid sizes');
    let at = 6;
    const knots = Array.from({ length: nk }, (_, i) => this.p(e, at + i));
    at += nk;
    const weights = Array.from({ length: K + 1 }, (_, i) => this.p(e, at + i, 1));
    at += K + 1;
    const poles = Array.from({ length: K + 1 }, (_, i) => [this.p(e, at + 3 * i), this.p(e, at + 3 * i + 1), this.p(e, at + 3 * i + 2)]);
    at += 3 * (K + 1);
    const v0 = this.p(e, at, knots[M]), v1 = this.p(e, at + 1, knots[K + 1]);
    const c: NurbsCurve = { degree: M, knots, poles, weights: poly || weights.every((w) => w === 1) ? null : weights };
    if (c.weights && weights.some((w) => !(w > 0))) throw new IgesError('a B-spline curve has invalid weights');
    return clampCurve(c, Math.min(v0, v1), Math.max(v0, v1));
  }

  private parametricSpline(e: IgesEntity): NurbsCurve {
    const deg = 3, ndim = this.ip(e, 2), n = this.ip(e, 3);
    if (n < 1 || n > 1e6) throw new IgesError('a parametric spline has no segments');
    const T = Array.from({ length: n + 1 }, (_, i) => this.p(e, 4 + i));
    let at = 5 + n;
    const poles: Pt[] = [];
    const knots: number[] = [T[0], T[0], T[0], T[0]];
    for (let i = 0; i < n; i++) {
      const h = T[i + 1] - T[i];
      const co = Array.from({ length: 12 }, (_, k) => this.p(e, at + k));
      at += 12;
      // Power basis in s = t - T[i] to Bezier over [0, h].
      const axis = (k: number) => {
        const a = co[4 * k], b = co[4 * k + 1] * h, c = co[4 * k + 2] * h * h, d = co[4 * k + 3] * h * h * h;
        return [a, a + b / 3, a + (2 * b) / 3 + c / 3, a + b + c + d];
      };
      const xs = axis(0), ys = axis(1), zs = ndim === 2 ? [0, 0, 0, 0] : axis(2);
      const bez = [0, 1, 2, 3].map((k) => [xs[k], ys[k], zs[k]]);
      if (i === 0) poles.push(bez[0]);
      poles.push(bez[1], bez[2], bez[3]);
      if (i < n - 1) knots.push(T[i + 1], T[i + 1], T[i + 1]);
    }
    knots.push(T[n], T[n], T[n], T[n]);
    return { degree: deg, knots, poles, weights: null };
  }

  private conic(e: IgesEntity, m: Mat): Curve3 {
    const [A, B, C, D, E, F, zt, x1, y1, x2, y2] = Array.from({ length: 11 }, (_, i) => this.p(e, i));
    // Centre and axes of A x^2 + B xy + C y^2 + D x + E y + F = 0.
    const det = 4 * A * C - B * B;
    let theta = 0.5 * Math.atan2(B, A - C);
    // The major axis along x' (the smaller coefficient there).
    const along = (t: number) => A * Math.cos(t) ** 2 + B * Math.cos(t) * Math.sin(t) + C * Math.sin(t) ** 2;
    if (Math.abs(along(theta)) > Math.abs(along(theta + Math.PI / 2))) theta += Math.PI / 2;
    const cs = Math.cos(theta), sn = Math.sin(theta);
    const local = (x: number, y: number, cx: number, cy: number) => [(x - cx) * cs + (y - cy) * sn, -(x - cx) * sn + (y - cy) * cs];
    const s = scaleOf(m);
    if (e.form === 1 || (e.form === 0 && det > 0)) {
      const cx = (B * E - 2 * C * D) / det, cy = (B * D - 2 * A * E) / det;
      const Fc = A * cx * cx + B * cx * cy + C * cy * cy + D * cx + E * cy + F;
      const Ar = A * cs * cs + B * cs * sn + C * sn * sn, Cr = A * sn * sn - B * cs * sn + C * cs * cs;
      const ra = Math.sqrt(-Fc / Ar), rb = Math.sqrt(-Fc / Cr);
      if (!(ra > 0) || !(rb > 0)) throw new IgesError('an ellipse has invalid coefficients');
      const [p0x, p0y] = local(x1, y1, cx, cy), [p1x, p1y] = local(x2, y2, cx, cy);
      const a0 = Math.atan2(p0y / rb, p0x / ra);
      let a1 = Math.atan2(p1y / rb, p1x / ra);
      if (Math.hypot(x1 - x2, y1 - y2) <= 1e-9 * Math.max(ra, rb)) a1 = a0 + 2 * Math.PI;
      while (a1 <= a0 + 1e-12) a1 += 2 * Math.PI;
      const X = unit(applyDir(m, [cs, sn, 0])), Y = unit(applyDir(m, [-sn, cs, 0]));
      const c = apply(m, [cx, cy, zt]);
      if (Math.abs(ra - rb) <= 1e-12 * ra) return { kind: 'circle', c, x: X, y: Y, r: ra * s, a0, a1 };
      return { kind: 'ellipse', c, x: X, y: Y, r1: ra * s, r2: rb * s, a0, a1 };
    }
    // Parabolas and hyperbolas: sampled along x' or y' between the end points.
    const ev = (t: number): Pt => {
      // Solve the conic for the other coordinate near the straight path between the ends.
      const x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t;
      // Newton along the conic's gradient from the chord point.
      let px = x, py = y;
      for (let k = 0; k < 30; k++) {
        const f = A * px * px + B * px * py + C * py * py + D * px + E * py + F;
        const gx = 2 * A * px + B * py + D, gy = B * px + 2 * C * py + E;
        const g2 = gx * gx + gy * gy;
        if (g2 < 1e-300) break;
        px -= (f * gx) / g2; py -= (f * gy) / g2;
        if (Math.abs(f) < 1e-14) break;
      }
      return apply(m, [px, py, zt]);
    };
    return { kind: 'nurbs', n: fitCurve(ev, 0, 1, Math.max(this.tol, 1e-7)) };
  }

  private polyline(e: IgesEntity, m: Mat): Curve3[] {
    const ip = this.ip(e, 0), n = this.ip(e, 1);
    if (n < 2 || n > 1e7) throw new IgesError('a polyline has too few points');
    const pts: Pt[] = [];
    if (ip === 1) {
      const zt = this.p(e, 2);
      for (let i = 0; i < n; i++) pts.push([this.p(e, 3 + 2 * i), this.p(e, 4 + 2 * i), zt]);
    } else {
      const stride = ip === 3 ? 6 : 3;
      for (let i = 0; i < n; i++) pts.push([this.p(e, 2 + stride * i), this.p(e, 3 + stride * i), this.p(e, 4 + stride * i)]);
    }
    const w = pts.map((p) => apply(m, p));
    if (e.form === 63 && !near(w[0], w[w.length - 1], 1e-12)) w.push(w[0]);
    const out: Curve3[] = [];
    for (let i = 0; i + 1 < w.length; i++) if (!near(w[i], w[i + 1], 1e-12)) out.push({ kind: 'line', a: w[i], b: w[i + 1] });
    return out;
  }

  /** A curve entity as a single NURBS (composites joined). */
  private singleCurve(de: number, m: Mat): { curve: Curve3; nurbs: NurbsCurve } {
    const cs = orientLoop(this.curves(de, m), Math.max(this.tol * 10, 1e-6));
    if (cs.length === 1) return { curve: cs[0], nurbs: toNurbs(cs[0]) };
    const n = joinNurbs(cs.map(toNurbs));
    return { curve: { kind: 'nurbs', n }, nurbs: n };
  }

  // ----- surfaces -----

  /** A surface entity: its exact form for STEP, and NURBS where it has a parametrisation (for natural boundaries and parameter-space curves). */
  private surface(de: number, parent: Mat): { surf: Surf; nurbs: NurbsSurface | null; sense: boolean } {
    const e = this.ent(de);
    const m = this.placed(e, parent);
    const s = scaleOf(m);
    switch (e.type) {
      case 128: {
        const n = mapSurface(this.bsplineSurface(e), (p) => apply(m, p));
        return withSense(recogniseNurbs(n, this.tol), n);
      }
      case 108: {
        const A = this.p(e, 0), B = this.p(e, 1), C = this.p(e, 2), D = this.p(e, 3);
        const l2 = A * A + B * B + C * C;
        if (!(l2 > 0)) throw new IgesError('a plane has no normal');
        const n = [A, B, C];
        const o = apply(m, mul(n, D / l2));
        const z = unit(applyDir(m, n));
        return { surf: { kind: 'plane', o, z, x: perpendicular(z) }, nurbs: null, sense: true };
      }
      case 190: case 192: case 194: case 196: case 198: return { surf: this.analytic(e, m, s), nurbs: null, sense: true };
      case 118: {
        const c0 = this.singleCurve(this.ip(e, 0), m).nurbs;
        let c1 = this.singleCurve(this.ip(e, 1), m).nurbs;
        if (this.ip(e, 2) === 1) c1 = reverseCurve(c1);
        const n = ruledSurface(c0, c1);
        if (!n) throw new IgesError('a ruled surface could not be built');
        return withSense(recogniseNurbs(n, this.tol), n);
      }
      case 120: {
        const axis = this.curves(this.ip(e, 0), m)[0];
        if (axis?.kind !== 'line') throw new IgesError('a surface of revolution has no axis line');
        const g = this.singleCurve(this.ip(e, 1), m);
        const a0 = this.p(e, 2), a1 = this.p(e, 3, 2 * Math.PI);
        const o = axis.a, z = unit(sub(axis.b, axis.a));
        const n = revolveCurve(g.nurbs, o, z, Math.min(a0, a1), Math.max(a0, a1));
        return withSense(revolution(g.curve, o, z, this.tol), n);
      }
      case 122: {
        const g = this.singleCurve(this.ip(e, 0), m);
        const end = apply(m, [this.p(e, 1), this.p(e, 2), this.p(e, 3)]);
        const d = sub(end, curveStart(g.curve));
        const n = extrudeCurve(reparamCurve(g.nurbs, 0, 1), d, 0, 1);
        return withSense(extrusion(g.curve, d, this.tol), n);
      }
      case 114: {
        const n = mapSurface(this.parametricSurface(e), (p) => apply(m, p));
        return withSense(recogniseNurbs(n, this.tol), n);
      }
      case 140: throw new IgesError('offset surfaces are not supported');
      default: throw new IgesError(`surface type ${e.type} is not supported`);
    }
  }

  private bsplineSurface(e: IgesEntity): NurbsSurface {
    const K1 = this.ip(e, 0), K2 = this.ip(e, 1), M1 = this.ip(e, 2), M2 = this.ip(e, 3);
    const poly = this.ip(e, 6) === 1;
    const n1 = K1 + M1 + 2, n2 = K2 + M2 + 2;
    if (K1 < 0 || K2 < 0 || M1 < 1 || M2 < 1 || (K1 + 1) * (K2 + 1) > 4e6) throw new IgesError('a B-spline surface has invalid sizes');
    let at = 9;
    const knotsU = Array.from({ length: n1 }, (_, i) => this.p(e, at + i));
    at += n1;
    const knotsV = Array.from({ length: n2 }, (_, i) => this.p(e, at + i));
    at += n2;
    const nu = K1 + 1, nv = K2 + 1;
    const weights: number[][] = Array.from({ length: nu }, () => new Array<number>(nv).fill(1));
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) weights[i][j] = this.p(e, at + j * nu + i, 1);
    at += nu * nv;
    const poles: Pt[][] = Array.from({ length: nu }, () => new Array<Pt>(nv));
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const k = at + 3 * (j * nu + i);
        poles[i][j] = [this.p(e, k), this.p(e, k + 1), this.p(e, k + 2)];
      }
    }
    at += 3 * nu * nv;
    const range: [number, number, number, number] = [this.p(e, at, knotsU[M1]), this.p(e, at + 1, knotsU[K1 + 1]), this.p(e, at + 2, knotsV[M2]), this.p(e, at + 3, knotsV[K2 + 1])];
    const rational = !poly && weights.some((r) => r.some((w) => w !== 1));
    if (rational && weights.some((r) => r.some((w) => !(w > 0)))) throw new IgesError('a B-spline surface has invalid weights');
    const s: NurbsSurface = { degU: M1, degV: M2, knotsU, knotsV, poles, weights: rational ? weights : null };
    return clampSurface(s, [Math.min(range[0], range[1]), Math.max(range[0], range[1]), Math.min(range[2], range[3]), Math.max(range[2], range[3])]);
  }

  /**
   * 114: bicubic polynomial patches. Each patch has 16 coefficients per axis
   * for s^k t^l (s = u - TU(i), t = v - TV(j)), listed with k varying
   * fastest; patches are listed by u segment, then v segment, each list
   * ending with an unused patch.
   */
  private parametricSurface(e: IgesEntity): NurbsSurface {
    const M = this.ip(e, 2), N = this.ip(e, 3);
    if (M < 1 || N < 1 || (M + 1) * (N + 1) > 1e6) throw new IgesError('a parametric spline surface has no patches');
    const TU = Array.from({ length: M + 1 }, (_, i) => this.p(e, 4 + i));
    const TV = Array.from({ length: N + 1 }, (_, i) => this.p(e, 5 + M + i));
    let at = 6 + M + N;
    const poles: Pt[][] = Array.from({ length: 3 * M + 1 }, () => new Array<Pt>(3 * N + 1));
    // Power basis to Bernstein for a cubic on [0, 1].
    const P = [[1, 0, 0, 0], [1, 1 / 3, 0, 0], [1, 2 / 3, 1 / 3, 0], [1, 1, 1, 1]];
    for (let i = 0; i <= M; i++) {
      for (let j = 0; j <= N; j++) {
        const base = at;
        at += 48;
        if (i === M || j === N) continue;
        const hu = TU[i + 1] - TU[i], hv = TV[j + 1] - TV[j];
        const coef = (ax: number, k: number, l: number) => this.p(e, base + ax * 16 + l * 4 + k) * hu ** k * hv ** l;
        for (let r = 0; r < 4; r++) {
          for (let c = 0; c < 4; c++) {
            const pt = [0, 1, 2].map((ax) => {
              let v = 0;
              for (let k = 0; k < 4; k++) for (let l = 0; l < 4; l++) v += P[r][k] * P[c][l] * coef(ax, k, l);
              return v;
            });
            poles[3 * i + r][3 * j + c] = pt;
          }
        }
      }
    }
    const knots = (T: number[]) => [T[0], ...T.flatMap((t) => [t, t, t]), T[T.length - 1]];
    return { degU: 3, degV: 3, knotsU: knots(TU), knotsV: knots(TV), poles, weights: null };
  }

  private analytic(e: IgesEntity, m: Mat, s: number): Surf {
    const point = (de: number): Pt => { const q = this.ent(de); return apply(this.placed(q, m), [this.p(q, 0), this.p(q, 1), this.p(q, 2)]); };
    const dir = (de: number): Pt => { const q = this.ent(de); return unit(applyDir(this.placed(q, m), [this.p(q, 0), this.p(q, 1), this.p(q, 2)])); };
    const frame = (z: Pt, refPtr: number) => {
      if (!refPtr) return perpendicular(z);
      const r = dir(refPtr);
      const x = sub(r, mul(z, dot(r, z)));
      return norm(x) > 1e-12 ? unit(x) : perpendicular(z);
    };
    switch (e.type) {
      case 190: { const z = dir(this.ip(e, 1)); return { kind: 'plane', o: point(this.ip(e, 0)), z, x: frame(z, e.form === 1 ? this.ip(e, 2) : 0) }; }
      case 192: { const z = dir(this.ip(e, 1)); return { kind: 'cylinder', o: point(this.ip(e, 0)), z, x: frame(z, e.form === 1 ? this.ip(e, 3) : 0), r: this.p(e, 2) * s }; }
      case 194: {
        const z = dir(this.ip(e, 1));
        return { kind: 'cone', o: point(this.ip(e, 0)), z, x: frame(z, e.form === 1 ? this.ip(e, 4) : 0), r: this.p(e, 2) * s, angle: (this.p(e, 3) * Math.PI) / 180 };
      }
      case 196: {
        const z = e.form === 1 && this.ip(e, 2) ? dir(this.ip(e, 2)) : [0, 0, 1];
        return { kind: 'sphere', o: point(this.ip(e, 0)), z, x: frame(z, e.form === 1 ? this.ip(e, 3) : 0), r: this.p(e, 1) * s };
      }
      default: {
        const z = dir(this.ip(e, 1));
        return { kind: 'torus', o: point(this.ip(e, 0)), z, x: frame(z, e.form === 1 ? this.ip(e, 4) : 0), R: this.p(e, 2) * s, r: this.p(e, 3) * s };
      }
    }
  }

  // ----- solids -----

  private msbo(e: IgesEntity, parent: Mat) {
    const m = this.placed(e, parent);
    const brep: Brep = { vertices: [], edges: [], shells: [] };
    const vIndex = new Map<string, number>(), eIndex = new Map<string, number>();
    const vertex = (list: number, i: number) => {
      const key = `${list}:${i}`;
      let k = vIndex.get(key);
      if (k == null) {
        const v = this.ent(list);
        const vm = this.placed(v, m);
        const at = 1 + 3 * (i - 1);
        const p = apply(vm, [this.p(v, at), this.p(v, at + 1), this.p(v, at + 2)]);
        this.note(p);
        k = brep.vertices.push(p) - 1;
        vIndex.set(key, k);
      }
      return k;
    };
    const edge = (list: number, i: number) => {
      const key = `${list}:${i}`;
      let k = eIndex.get(key);
      if (k == null) {
        const el = this.ent(list);
        const em = this.placed(el, m);
        const at = 1 + 5 * (i - 1);
        const cs = this.curves(this.ip(el, at), em);
        const v0 = vertex(this.ip(el, at + 1), this.ip(el, at + 2)), v1 = vertex(this.ip(el, at + 3), this.ip(el, at + 4));
        const curve = recogniseCurve(cs.length === 1 ? cs[0] : { kind: 'nurbs' as const, n: joinNurbs(orientLoop(cs, 1e-6).map(toNurbs)) }, this.tol);
        k = brep.edges.push({ curve, v0, v1 }) - 1;
        eIndex.set(key, k);
      }
      return k;
    };
    const shell = (de: number, sense: boolean): BrepFace[] => {
      const sh = this.ent(de);
      const sm = this.placed(sh, m);
      const n = this.ip(sh, 0);
      const out: BrepFace[] = [];
      for (let i = 0; i < n; i++) {
        const fd = this.ip(sh, 1 + 2 * i), of = this.ip(sh, 2 + 2 * i, 1) === 1;
        try {
          const f = this.ent(fd);
          const fm = this.placed(f, sm);
          const { surf, sense: same } = this.surface(this.ip(f, 0), fm);
          const nl = this.ip(f, 1);
          const loops: { e: number; fwd: boolean }[][] = [];
          for (let l = 0; l < nl; l++) {
            const lp = this.ent(this.ip(f, 3 + l));
            const ne = this.ip(lp, 0);
            const loop: { e: number; fwd: boolean }[] = [];
            let at = 1;
            for (let k = 0; k < ne; k++) {
              const type = this.ip(lp, at), list = this.ip(lp, at + 1), ndx = this.ip(lp, at + 2), o = this.ip(lp, at + 3, 1);
              const nk = this.ip(lp, at + 4);
              at += 5 + 2 * nk;
              if (type === 1) continue; // a vertex loop
              loop.push({ e: edge(list, ndx), fwd: o === 1 });
            }
            if (loop.length) loops.push(loop);
          }
          if (loops.length) out.push({ surface: surf, sense: (of === sense) === same, loops });
        } catch (err) {
          this.fail(this.ent(fd), err);
        }
      }
      return out;
    };
    brep.shells.push(shell(this.ip(e, 0), this.ip(e, 1, 1) === 1));
    const nv = this.ip(e, 2);
    for (let i = 0; i < nv; i++) brep.shells.push(shell(this.ip(e, 3 + 2 * i), this.ip(e, 4 + 2 * i, 1) === 1));
    if (brep.shells[0].length) this.breps.push(brep);
  }

  private instance(e: IgesEntity, parent: Mat, depth: number) {
    const def = this.ent(this.ip(e, 0));
    if (def.type !== 308) return;
    const sc = this.p(e, 4, 1) || 1;
    const local: Mat = [sc, 0, 0, this.p(e, 1), 0, sc, 0, this.p(e, 2), 0, 0, sc, this.p(e, 3)];
    const m = compose(this.placed(e, parent), local);
    const n = this.ip(def, 2);
    const dm = this.placed(def, m);
    for (let i = 0; i < n; i++) {
      const child = this.file.entities.get(this.ip(def, 3 + i));
      if (child) this.root(child, dm, depth + 1);
    }
  }
}

const FACE_TYPES = new Set([144, 143, 186, 108, 128, 118, 120, 122, 114, 408]);

/** The boundary of a NURBS surface's whole domain, without collapsed sides. */
function naturalLoop(s: NurbsSurface, tol: number): Curve3[] {
  const [u0, u1, v0, v1] = surfaceDomain(s);
  const sides = [
    isoCurve(s, 'u', v0),
    isoCurve(s, 'v', u1),
    reverseCurve(isoCurve(s, 'u', v1)),
    reverseCurve(isoCurve(s, 'v', u0)),
  ];
  return sides.filter((c) => !c.poles.every((p) => distance(p, c.poles[0]) <= tol)).map((n) => ({ kind: 'nurbs', n }) as Curve3);
}

// ---------- recognising exact surfaces ----------

/** The normal of an exact surface at a point on it (as the kernel orients it), or null where it has none. */
function exactNormal(s: Surf, p: Pt): Pt | null {
  if (s.kind === 'plane') return s.z;
  if (s.kind !== 'cylinder' && s.kind !== 'cone' && s.kind !== 'sphere' && s.kind !== 'torus') return null;
  const d = sub(p, s.o);
  const h = dot(d, s.z);
  const radial = sub(d, mul(s.z, h));
  const rho = norm(radial);
  if (s.kind === 'sphere') return norm(d) > 0 ? unit(d) : null;
  if (!(rho > 0)) return null;
  if (s.kind === 'cylinder') return mul(radial, 1 / rho);
  if (s.kind === 'cone') return sub(mul(radial, Math.cos(s.angle) / rho), mul(s.z, Math.sin(s.angle)));
  const n = sub(d, mul(radial, s.R / rho));
  return norm(n) > 0 ? unit(n) : null;
}

/**
 * An exact surface recognised from a NURBS one, and whether it faces the same
 * way: boundaries run counterclockwise about the file's surface normal, and
 * the exact surface's own orientation (its axis) may be the other way round.
 */
function withSense(surf: Surf, n: NurbsSurface): { surf: Surf; nurbs: NurbsSurface; sense: boolean } {
  const [u0, u1, v0, v1] = surfaceDomain(n);
  for (const [fu, fv] of [[0.5, 0.5], [0.31, 0.63], [0.71, 0.27]]) {
    const u = u0 + (u1 - u0) * fu, v = v0 + (v1 - v0) * fv;
    const hu = (u1 - u0) * 1e-6, hv = (v1 - v0) * 1e-6;
    const su = sub(surfacePoint(n, u + hu, v), surfacePoint(n, u - hu, v));
    const sv = sub(surfacePoint(n, u, v + hv), surfacePoint(n, u, v - hv));
    const normal = cross(su, sv);
    const want = exactNormal(surf, surfacePoint(n, u, v));
    // Skip a point where the NURBS is degenerate (a pole) or the exact surface has no normal.
    if (!want || !(norm(normal) > 1e-6 * norm(su) * norm(sv))) continue;
    const c = dot(unit(normal), want);
    if (Math.abs(c) > 0.5) return { surf, nurbs: n, sense: c > 0 };
  }
  return { surf, nurbs: n, sense: true };
}

/** A NURBS surface as a plane, cylinder, cone, sphere or torus when it is one (checked on a grid of points); else NURBS. */
function recogniseNurbs(n: NurbsSurface, tol: number): Surf {
  const pts = n.poles.flat();
  const o = pts[0];
  const size = Math.max(...pts.map((p) => distance(p, o)), 1e-9);
  const eps = Math.max(tol, size * 1e-9);
  let x: Pt | null = null, z: Pt | null = null;
  for (const p of pts) {
    const d = sub(p, o);
    if (!x) { if (norm(d) > eps * 100) x = unit(d); continue; }
    const c = cross(x, d);
    if (norm(c) > eps * 100) { z = unit(c); break; }
  }
  if (!x) return { kind: 'nurbs', n };
  // Coplanar control points: a plane.
  if (!z || pts.every((p) => Math.abs(dot(sub(p, o), z!)) <= eps)) return z ? { kind: 'plane', o, z, x } : { kind: 'nurbs', n };
  return revolved(n, eps) ?? { kind: 'nurbs', n };
}

/** The circle through three points: centre, unit normal, radius (null when they are in a line). */
function circleThrough(a: Pt, b: Pt, c: Pt): { c: Pt; n: Pt; r: number } | null {
  const ab = sub(b, a), ac = sub(c, a);
  const nn = cross(ab, ac);
  const l2 = dot(nn, nn);
  if (l2 < 1e-24 * dot(ab, ab) * dot(ac, ac) || l2 === 0) return null;
  const centre = add(a, mul(add(mul(cross(nn, ab), dot(ac, ac)), mul(cross(ac, nn), dot(ab, ab))), 1 / (2 * l2)));
  return { c: centre, n: unit(nn), r: distance(centre, a) };
}

/**
 * A NURBS curve as the line or circular arc it is (exporters write both as
 * B-splines; the exact type keeps edges recognisable), else unchanged.
 */
export function recogniseCurve(c: Curve3, tol: number): Curve3 {
  if (c.kind !== 'nurbs') return c;
  const n = c.n;
  const [t0, t1] = curveDomain(n);
  const N = 16;
  const pts = Array.from({ length: N + 1 }, (_, i) => curvePoint(n, t0 + ((t1 - t0) * i) / N));
  const a = pts[0], b = pts[N];
  const size = Math.max(...pts.map((p) => distance(p, a)), 1e-12);
  const eps = Math.max(tol, size * 1e-9);
  const chord = distance(a, b);
  // A line: every point on the chord, in order.
  if (chord > eps * 10) {
    const d = unit(sub(b, a));
    let along = -Infinity, straight = true;
    for (const p of pts) {
      const s = dot(sub(p, a), d);
      if (norm(sub(sub(p, a), mul(d, s))) > eps || s < along - eps) { straight = false; break; }
      along = s;
    }
    if (straight && n.poles.every((p) => norm(cross(sub(p, a), d)) <= eps * 10)) return { kind: 'line', a, b };
  }
  // A circle through three of the points (a third of the way apart, so a closed one works too).
  const circle = circleThrough(pts[0], pts[Math.round(N / 3)], pts[Math.round((2 * N) / 3)]);
  if (!circle || circle.r < eps * 100) return c;
  const mids = Array.from({ length: 2 * N }, (_, i) => curvePoint(n, t0 + ((t1 - t0) * (i + 0.5)) / (2 * N)));
  if ([...pts, ...mids].some((p) => Math.abs(distance(p, circle.c) - circle.r) > eps || Math.abs(dot(sub(p, circle.c), circle.n)) > eps)) return c;
  // Turning direction: the normal makes the points go counterclockwise.
  const x = unit(sub(a, circle.c));
  let z = circle.n;
  const turn = (p: Pt, q: Pt) => dot(cross(sub(p, circle.c), sub(q, circle.c)), z);
  if (turn(pts[0], pts[1]) < 0) z = mul(z, -1);
  const y = cross(z, x);
  let angle = 0, prev = 0;
  for (const p of pts.slice(1)) {
    const d = sub(p, circle.c);
    const t = Math.atan2(dot(d, y), dot(d, x));
    let step = t - prev;
    while (step < -Math.PI) step += 2 * Math.PI;
    while (step > Math.PI) step -= 2 * Math.PI;
    // Always turning one way.
    if (step < -1e-9) return c;
    angle += step;
    prev = t;
  }
  if (angle < 1e-9) return c;
  return { kind: 'circle', c: circle.c, x, y, r: circle.r, a0: 0, a1: Math.min(angle, 2 * Math.PI) };
}

/** Distance from a point to an exact surface of revolution. */
function offSurface(s: Surf, p: Pt): number {
  if (s.kind === 'plane' || s.kind === 'nurbs' || s.kind === 'revolution' || s.kind === 'extrusion') return Infinity;
  const d = sub(p, s.o);
  const h = dot(d, s.z);
  const rho = norm(sub(d, mul(s.z, h)));
  switch (s.kind) {
    case 'cylinder': return Math.abs(rho - s.r);
    case 'cone': return Math.abs((rho - (s.r + h * Math.tan(s.angle))) * Math.cos(s.angle));
    case 'sphere': return Math.abs(norm(d) - s.r);
    case 'torus': return Math.abs(Math.hypot(rho - s.R, h) - s.r);
  }
}

/**
 * A NURBS surface whose iso-curves one way are circles about one axis, as
 * the cylinder, cone, sphere or torus it is (exporters write these as
 * rational B-splines; the exact type keeps holes and fillets recognisable).
 */
function revolved(n: NurbsSurface, eps: number): Surf | null {
  const [u0, u1, v0, v1] = surfaceDomain(n);
  const at = (dir: 'u' | 'v', t: number, s: number) => (dir === 'u' ? surfacePoint(n, u0 + (u1 - u0) * t, v0 + (v1 - v0) * s) : surfacePoint(n, u0 + (u1 - u0) * s, v0 + (v1 - v0) * t));
  const fracs = [0, 0.13, 0.31, 0.5, 0.69, 0.87, 1];
  for (const dir of ['u', 'v'] as const) {
    // Circles along `dir` at several positions across it.
    const circles: { c: Pt; n: Pt; r: number }[] = [];
    let ok = true;
    for (const s of [0.07, 0.5, 0.93]) {
      // Not the two ends: on a full circle they are one point.
      const c = circleThrough(at(dir, 0.1, s), at(dir, 0.45, s), at(dir, 0.8, s));
      if (!c || fracs.some((t) => Math.abs(distance(at(dir, t, s), c.c) - c.r) > eps) || fracs.some((t) => Math.abs(dot(sub(at(dir, t, s), c.c), c.n)) > eps)) { ok = false; break; }
      circles.push(c);
    }
    if (!ok) continue;
    const Z = circles[0].n;
    if (circles.some((c) => norm(cross(c.n, Z)) > 1e-7)) continue;
    const O = circles[0].c;
    if (circles.some((c) => norm(cross(sub(c.c, O), Z)) > eps)) continue;
    // The generatrix in (height along the axis, distance from it).
    const gen = fracs.map((s) => {
      const p = at(dir, 0, s);
      const d = sub(p, O);
      const h = dot(d, Z);
      return { p, h, rho: norm(sub(d, mul(Z, h))) };
    });
    const radial = sub(gen[3].p, add(O, mul(Z, gen[3].h)));
    const X = norm(radial) > eps ? unit(radial) : perpendicular(Z);
    const foot = (h: number) => add(O, mul(Z, h));
    let cand: Surf | null = null;
    const first = gen[0], last = gen[gen.length - 1];
    if (gen.every((g) => Math.abs(g.rho - first.rho) <= eps)) cand = { kind: 'cylinder', o: foot(first.h), z: Z, x: X, r: first.rho };
    else if (Math.abs(last.h - first.h) > eps) {
      const slope = (last.rho - first.rho) / (last.h - first.h);
      if (gen.every((g) => Math.abs(first.rho + slope * (g.h - first.h) - g.rho) <= eps)) {
        // The cone's axis points the way its radius grows.
        cand = { kind: 'cone', o: foot(first.h), z: slope < 0 ? mul(Z, -1) : Z, x: X, r: first.rho, angle: Math.atan(Math.abs(slope)) };
      }
    }
    if (!cand) {
      // A circular generatrix: centred on the axis (sphere) or off it (torus).
      const c2 = circleThrough([first.h, first.rho, 0], [gen[3].h, gen[3].rho, 0], [last.h, last.rho, 0]);
      if (c2) {
        const [hc, rc] = c2.c;
        cand = Math.abs(rc) <= eps ? { kind: 'sphere', o: foot(hc), z: Z, x: X, r: c2.r } : { kind: 'torus', o: foot(hc), z: Z, x: X, R: rc, r: c2.r };
      }
    }
    if (!cand) continue;
    let good = true;
    for (const a of fracs) for (const b of fracs) if (good && offSurface(cand, at(dir, a, b)) > eps * 10) good = false;
    if (good) return cand;
  }
  return null;
}

/** A surface of revolution as a cylinder, cone, sphere or torus when its generatrix allows. */
function revolution(g: Curve3, o: Pt, z: Pt, tol: number): Surf {
  const toAxis = (p: Pt) => { const h = dot(sub(p, o), z); return { h, foot: add(o, mul(z, h)), r: distance(p, add(o, mul(z, h))) }; };
  if (g.kind === 'line') {
    const d = sub(g.b, g.a);
    const L = norm(d);
    const A = toAxis(g.a), B = toAxis(g.b);
    // Coplanar with the axis (a meridian line).
    const radial = sub(g.a, A.foot);
    const xr = norm(radial) > tol ? unit(radial) : perpendicular(z);
    const off = Math.abs(dot(d, cross(z, xr)));
    if (L > tol && off <= tol * 10) {
      if (Math.abs(A.r - B.r) <= tol) return A.r > tol ? { kind: 'cylinder', o: A.foot, z, x: xr, r: A.r } : { kind: 'revolution', curve: g, o, z };
      if (Math.abs(A.h - B.h) <= tol) return { kind: 'plane', o: A.foot, z, x: xr };
      // Radius grows along the cone's own axis.
      const grows = (B.r - A.r) * (B.h - A.h) > 0;
      const zz = grows ? z : mul(z, -1);
      const angle = Math.atan2(Math.abs(B.r - A.r), Math.abs(B.h - A.h));
      return { kind: 'cone', o: A.foot, z: zz, x: xr, r: A.r, angle };
    }
  }
  if (g.kind === 'circle') {
    const n = cross(g.x, g.y);
    const C = toAxis(g.c);
    // The circle's plane contains the axis.
    if (Math.abs(dot(n, z)) <= 1e-9 && Math.abs(dot(sub(g.c, o), n)) <= tol) {
      const radial = sub(g.c, C.foot);
      const xr = norm(radial) > tol ? unit(radial) : perpendicular(z);
      if (C.r <= tol) return { kind: 'sphere', o: C.foot, z, x: xr, r: g.r };
      return { kind: 'torus', o: C.foot, z, x: xr, R: C.r, r: g.r };
    }
  }
  return { kind: 'revolution', curve: g, o, z };
}

/** A tabulated cylinder as a plane or cylinder when its directrix allows. */
function extrusion(g: Curve3, d: Pt, tol: number): Surf {
  if (g.kind === 'line') {
    const z = cross(sub(g.b, g.a), d);
    if (norm(z) > tol * tol) return { kind: 'plane', o: g.a, z: unit(z), x: unit(sub(g.b, g.a)) };
  }
  if (g.kind === 'circle') {
    const n = cross(g.x, g.y);
    if (norm(cross(n, unit(d))) <= 1e-9) return { kind: 'cylinder', o: g.c, z: n, x: g.x, r: g.r };
  }
  return { kind: 'extrusion', curve: g, d };
}

