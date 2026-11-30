/* eslint-disable @typescript-eslint/no-explicit-any */
// IGES export from the geometry kernel's B-rep, and the kernel half of IGES
// import (reading the converted faces, sewing them into solids).
//
// Export writes every face as a trimmed NURBS surface. Planes, cylinders,
// cones, spheres, tori and surfaces of revolution and extrusion become exact
// rational B-spline surfaces; B-spline surfaces are copied; anything else
// (offset surfaces) is interpolated within a tight tolerance. Each boundary is
// written twice, as model-space curves and as curves in the surface's
// parameter space, so readers can use either.

import { type Sh, bbox, common, compound, cut, getOc, subShapes, volumeOf, wrap, xyz } from './occ';
import { FeatureError } from './errors';
import { readStep, writeStepShape } from './stepfile';
import { IgesError, parseIges } from '../formats/iges/parse';
import { convertIges } from '../formats/iges/convert';
import { modelToStep } from '../formats/iges/step';
import {
  type NurbsCurve, type NurbsSurface, type Pt, add, angleToParam, arcCurve, cross, curvePoint, distance, dot, extrudeCurve, fitCurve, fitSurface,
  lineCurve, mapCurve, mul, reverseCurve, reverseSurfaceU, revolveCurve, sub, surfaceDomain, surfacePoint, unit,
} from '../formats/iges/nurbs';
import { type EdgeCurve, type IgesBody, type IgesFace, type IgesLoop, writeIges } from '../formats/iges/write';

// ---------- reading OpenCascade geometry ----------

function expanded(n: number, knot: (i: number) => number, mult: (i: number) => number): number[] {
  const out: number[] = [];
  for (let i = 1; i <= n; i++) for (let m = mult(i); m > 0; m--) out.push(knot(i));
  return out;
}

/** A Geom_BSplineCurve's data, unfolded when periodic. */
function curveData(bc: any, dim: 2 | 3): NurbsCurve {
  const oc = getOc();
  let c = bc, copy = null;
  if (bc.IsPeriodic()) {
    copy = dim === 3 ? new oc.Geom_BSplineCurve(bc) : new oc.Geom2d_BSplineCurve(bc);
    copy.SetNotPeriodic();
    c = copy;
  }
  try {
    const n = c.NbPoles();
    const poles: Pt[] = [];
    for (let i = 1; i <= n; i++) {
      const p = c.Pole(i);
      poles.push(dim === 3 ? xyz(p) : [p.X(), p.Y()]);
      p.delete();
    }
    const weights = c.IsRational() ? Array.from({ length: n }, (_, i) => c.Weight(i + 1)) : null;
    return { degree: c.Degree(), knots: expanded(c.NbKnots(), (i) => c.Knot(i), (i) => c.Multiplicity(i)), poles, weights };
  } finally {
    copy?.delete();
  }
}

/** A Geom_BSplineSurface's data, unfolded when periodic (on a copy: the model's surface is left alone). */
function surfaceData(bs: any): NurbsSurface {
  const oc = getOc();
  let s = bs, copy = null;
  if (bs.IsUPeriodic() || bs.IsVPeriodic()) {
    copy = new oc.Geom_BSplineSurface(bs);
    if (copy.IsUPeriodic()) copy.SetUNotPeriodic();
    if (copy.IsVPeriodic()) copy.SetVNotPeriodic();
    s = copy;
  }
  try {
    const nu = s.NbUPoles(), nv = s.NbVPoles();
    const rational = s.IsURational() || s.IsVRational();
    const poles: Pt[][] = [], weights: number[][] = [];
    for (let i = 1; i <= nu; i++) {
      const row: Pt[] = [], wr: number[] = [];
      for (let j = 1; j <= nv; j++) {
        const p = s.Pole(i, j);
        row.push(xyz(p));
        p.delete();
        wr.push(rational ? s.Weight(i, j) : 1);
      }
      poles.push(row);
      weights.push(wr);
    }
    return {
      degU: s.UDegree(), degV: s.VDegree(),
      knotsU: expanded(s.NbUKnots(), (i) => s.UKnot(i), (i) => s.UMultiplicity(i)),
      knotsV: expanded(s.NbVKnots(), (i) => s.VKnot(i), (i) => s.VMultiplicity(i)),
      poles, weights: rational ? weights : null,
    };
  } finally {
    copy?.delete();
  }
}

/** A curve with a map from the original parameter to the NURBS parameter. */
interface MappedCurve { c: NurbsCurve; map: (t: number) => number; affine: boolean; breaks?: number[] }

const identity = (t: number) => t;

/**
 * An adaptor curve (an edge's, or a swept surface's basis curve) on [t0, t1]
 * as NURBS whose parameter is known: lines and B-splines keep theirs, arcs
 * get the tangent half-angle map, anything else is interpolated.
 */
function adaptorCurve(ad: any, t0: number, t1: number, tol: number): MappedCurve {
  const oc = getOc();
  const gc = oc.GeomAbs_CurveType;
  const ev = (t: number): Pt => { const p = ad.Value(t); const r = xyz(p); p.delete(); return r; };
  const type = ad.GetType();
  try {
    if (type === gc.GeomAbs_Line) return { c: lineCurve(ev(t0), ev(t1), t0, t1), map: identity, affine: true };
    if (type === gc.GeomAbs_Circle || type === gc.GeomAbs_Ellipse) {
      // From points: c + cos(t) e1 + sin(t) e2 is exact for both.
      const c = mul(add(ev(0), ev(Math.PI)), 0.5);
      const e1 = sub(ev(0), c), e2 = sub(ev(Math.PI / 2), c);
      return { c: arcCurve(c, e1, e2, t0, t1), map: (t) => angleToParam(t0, t1, t), affine: false, breaks: arcBreaks(t0, t1) };
    }
    if (type === gc.GeomAbs_BSplineCurve) {
      const bc = ad.BSpline();
      try { return { c: curveData(bc, 3), map: identity, affine: true }; } finally { bc.delete?.(); }
    }
  } catch {
    // Fall through to interpolation.
  }
  return { c: fitCurve(ev, t0, t1, tol), map: identity, affine: true };
}

/** A face's surface as NURBS with the maps from its (u, v) to the NURBS parameters. */
interface MappedSurface {
  s: NurbsSurface;
  mu: (u: number) => number;
  mv: (v: number) => number;
  affineU: boolean;
  affineV: boolean;
  /** Where the maps are only C1 (arc piece boundaries): curves are interpolated piecewise between them. */
  breaksU?: number[];
  breaksV?: number[];
}

/** The angles where arcCurve(..., a0, a1) changes piece. */
function arcBreaks(a0: number, a1: number): number[] {
  const n = Math.max(1, Math.ceil((a1 - a0) / (Math.PI / 2) - 1e-9));
  return Array.from({ length: n - 1 }, (_, i) => a0 + ((a1 - a0) * (i + 1)) / n);
}

/** Joins clamped cubic curves end to end (C0 joins). */
function joinCurves(parts: NurbsCurve[]): NurbsCurve {
  if (parts.length === 1) return parts[0];
  const p = parts[0].degree;
  const poles = [...parts[0].poles], knots = parts[0].knots.slice(0, -1);
  for (const c of parts.slice(1)) {
    poles.push(...c.poles.slice(1));
    knots.push(...c.knots.slice(p + 1, -1));
  }
  knots.push(parts[parts.length - 1].knots[parts[parts.length - 1].knots.length - 1]);
  return { degree: p, knots, poles, weights: null };
}

/**
 * Interpolates a mapped parameter-space curve, split where it crosses the
 * maps' piece boundaries so each piece is smooth.
 */
function fitPieces(raw: (t: number) => Pt, map: (p: Pt) => Pt, m: MappedSurface, f: number, l: number, ptol: number): NurbsCurve {
  const cuts: number[] = [];
  const N = 64;
  const samples = Array.from({ length: N + 1 }, (_, i) => raw(f + ((l - f) * i) / N));
  for (const [k, breaks] of [[0, m.breaksU ?? []], [1, m.breaksV ?? []]] as const) {
    for (const b of breaks) {
      for (let i = 0; i < N; i++) {
        const x0 = samples[i][k] - b, x1 = samples[i + 1][k] - b;
        if (x0 === 0 || x0 * x1 >= 0) continue;
        let lo = f + ((l - f) * i) / N, hi = f + ((l - f) * (i + 1)) / N;
        const sLo = Math.sign(x0);
        for (let it = 0; it < 60; it++) {
          const mid = (lo + hi) / 2;
          if (Math.sign(raw(mid)[k] - b) === sLo) lo = mid;
          else hi = mid;
        }
        cuts.push((lo + hi) / 2);
      }
    }
  }
  const ts = [f, ...cuts.filter((t) => t > f + (l - f) * 1e-9 && t < l - (l - f) * 1e-9).sort((a, b) => a - b), l];
  const parts: NurbsCurve[] = [];
  for (let i = 0; i + 1 < ts.length; i++) {
    if (ts[i + 1] - ts[i] <= (l - f) * 1e-9) continue;
    parts.push(fitCurve((t) => map(raw(t)), ts[i], ts[i + 1], ptol, 513));
  }
  return joinCurves(parts);
}

function faceSurface(face: any, u0: number, u1: number, v0: number, v1: number, tol: number): MappedSurface {
  const oc = getOc();
  const ga = oc.GeomAbs_SurfaceType;
  const ad = new oc.BRepAdaptor_Surface(face, true);
  const P = (u: number, v: number): Pt => { const p = ad.Value(u, v); const r = xyz(p); p.delete(); return r; };
  const handedness = (X: Pt, Y: Pt, Z: Pt) => (dot(Y, cross(Z, X)) < 0 ? -1 : 1);
  const angular = (a: number, b: number) => (t: number) => angleToParam(a, b, t);
  const frame = (ax3: any) => {
    const o = ax3.Location(), x = ax3.XDirection(), y = ax3.YDirection(), z = ax3.Direction();
    const r = { O: xyz(o), X: xyz(x), Y: xyz(y), Z: xyz(z) };
    o.delete(); x.delete(); y.delete(); z.delete();
    return r;
  };
  const exact = (): MappedSurface | null => {
    const t = ad.GetType();
    if (t === ga.GeomAbs_Plane) {
      const pl = ad.Plane(), pos = pl.Position();
      const { O, X, Y } = frame(pos);
      pos.delete(); pl.delete();
      const at = (u: number, v: number) => add(O, add(mul(X, u), mul(Y, v)));
      const s: NurbsSurface = { degU: 1, degV: 1, knotsU: [u0, u0, u1, u1], knotsV: [v0, v0, v1, v1], poles: [[at(u0, v0), at(u0, v1)], [at(u1, v0), at(u1, v1)]], weights: null };
      return { s, mu: identity, mv: identity, affineU: true, affineV: true };
    }
    if (t === ga.GeomAbs_Cylinder || t === ga.GeomAbs_Sphere) {
      const g = t === ga.GeomAbs_Cylinder ? ad.Cylinder() : ad.Sphere();
      const pos = g.Position();
      const { O, X, Y, Z } = frame(pos);
      const R = g.Radius();
      pos.delete(); g.delete();
      const h = handedness(X, Y, Z);
      if (t === ga.GeomAbs_Cylinder) {
        const gen = lineCurve(add(O, add(mul(X, R), mul(Z, v0))), add(O, add(mul(X, R), mul(Z, v1))), v0, v1);
        return { s: revolveCurve(gen, O, Z, u0, u1, h), mu: angular(u0, u1), mv: identity, affineU: false, affineV: true, breaksU: arcBreaks(u0, u1) };
      }
      const gen = arcCurve(O, mul(X, R), mul(Z, R), v0, v1);
      return { s: revolveCurve(gen, O, Z, u0, u1, h), mu: angular(u0, u1), mv: angular(v0, v1), affineU: false, affineV: false, breaksU: arcBreaks(u0, u1), breaksV: arcBreaks(v0, v1) };
    }
    if (t === ga.GeomAbs_Cone) {
      // gp_Cone is not in the bindings: the frame comes from points on the surface.
      const centre = (v: number) => mul(add(P(0, v), P(Math.PI, v)), 0.5);
      const Ca = centre(v0), Cb = centre(v1);
      const Z = unit(sub(Cb, Ca));
      const va = distance(P(0, v0), Ca) > distance(P(0, v1), Cb) ? v0 : v1;
      const C = centre(va);
      const X = unit(sub(P(0, va), C)), Y = unit(sub(P(Math.PI / 2, va), C));
      const gen = lineCurve(P(0, v0), P(0, v1), v0, v1);
      return { s: revolveCurve(gen, C, Z, u0, u1, handedness(X, Y, Z)), mu: angular(u0, u1), mv: identity, affineU: false, affineV: true, breaksU: arcBreaks(u0, u1) };
    }
    if (t === ga.GeomAbs_Torus) {
      const A = P(0, 0), B = P(Math.PI, 0);
      const O = mul(add(A, B), 0.5);
      const X = unit(sub(A, O)), Y = unit(sub(P(Math.PI / 2, 0), O));
      const outer = distance(A, O), inner = dot(sub(P(0, Math.PI), O), X);
      const R = (outer + inner) / 2, r = (outer - inner) / 2;
      const Z = unit(sub(P(0, Math.PI / 2), add(O, mul(X, R))));
      const gen = arcCurve(add(O, mul(X, R)), mul(X, r), mul(Z, r), v0, v1);
      return { s: revolveCurve(gen, O, Z, u0, u1, handedness(X, Y, Z)), mu: angular(u0, u1), mv: angular(v0, v1), affineU: false, affineV: false, breaksU: arcBreaks(u0, u1), breaksV: arcBreaks(v0, v1) };
    }
    if (t === ga.GeomAbs_SurfaceOfRevolution) {
      const ax = ad.AxeOfRevolution();
      const lo = ax.Location(), di = ax.Direction();
      const O = xyz(lo), Z = xyz(di);
      lo.delete(); di.delete(); ax.delete();
      const basis = ad.BasisCurve();
      try {
        const g = adaptorCurve(basis, v0, v1, tol);
        return { s: revolveCurve(g.c, O, Z, u0, u1, 1), mu: angular(u0, u1), mv: g.map, affineU: false, affineV: g.affine, breaksU: arcBreaks(u0, u1), breaksV: g.breaks };
      } finally { basis.delete?.(); }
    }
    if (t === ga.GeomAbs_SurfaceOfExtrusion) {
      const d = ad.Direction();
      const D = xyz(d);
      d.delete();
      const basis = ad.BasisCurve();
      try {
        const g = adaptorCurve(basis, u0, u1, tol);
        return { s: extrudeCurve(g.c, D, v0, v1), mu: g.map, mv: identity, affineU: g.affine, affineV: true, breaksU: g.breaks };
      } finally { basis.delete?.(); }
    }
    if (t === ga.GeomAbs_BSplineSurface) {
      const bs = ad.BSpline();
      try { return { s: surfaceData(bs), mu: identity, mv: identity, affineU: true, affineV: true }; } finally { bs.delete?.(); }
    }
    if (t === ga.GeomAbs_BezierSurface) {
      const bs = oc.GeomConvert.SurfaceToBSplineSurface(oc.BRep_Tool.Surface(face));
      try { return { s: surfaceData(bs), mu: identity, mv: identity, affineU: true, affineV: true }; } finally { bs.delete?.(); }
    }
    return null;
  };
  try {
    let m: MappedSurface | null = null;
    try { m = exact(); } catch { m = null; }
    // The conversion must reproduce the face's surface (located faces of
    // swept surfaces, and anything unexpected, fall back to interpolation).
    if (m) {
      const um = (u0 + u1) / 2, vm = (v0 + v1) / 2;
      for (const [u, v] of [[u0, v0], [u1, v1], [um, vm], [u0 * 0.3 + u1 * 0.7, v0 * 0.8 + v1 * 0.2], [u0 * 0.9 + u1 * 0.1, v0 * 0.4 + v1 * 0.6]]) {
        if (distance(surfacePoint(m.s, m.mu(u), m.mv(v)), P(u, v)) > tol * 10) { m = null; break; }
      }
    }
    return m ?? { s: fitSurface(P, u0, u1, v0, v1, tol), mu: identity, mv: identity, affineU: true, affineV: true };
  } finally {
    ad.delete();
  }
}

const isReversed = (s: any) => s.Orientation() === getOc().TopAbs_Orientation.TopAbs_REVERSED;

/** An edge's model-space curve along its own parameter. */
function edgeCurve(edge: any, tol: number): EdgeCurve {
  const oc = getOc();
  const ad = new oc.BRepAdaptor_Curve(edge);
  try {
    const f = ad.FirstParameter(), l = ad.LastParameter();
    const ev = (t: number): Pt => { const p = ad.Value(t); const r = xyz(p); p.delete(); return r; };
    if (ad.GetType() === oc.GeomAbs_CurveType.GeomAbs_Line) return { line: [ev(f), ev(l)] };
    let c: NurbsCurve | null = null;
    try {
      const r = oc.BRep_Tool.Curve(edge, 0, 0);
      const tc = new oc.Geom_TrimmedCurve(r.returnValue, f, l, true, true);
      const bc = oc.GeomConvert.CurveToBSplineCurve(tc);
      c = curveData(bc, 3);
      bc.delete?.(); tc.delete();
      // Located edges and unexpected curves: the result must run between the edge's ends.
      if (distance(c.poles[0], ev(f)) > tol * 10 || distance(c.poles[c.poles.length - 1], ev(l)) > tol * 10) c = null;
    } catch {
      c = null;
    }
    return { curve: c ?? fitCurve(ev, f, l, tol) };
  } finally {
    ad.delete();
  }
}

/** An edge's curve in the face's parameter space, mapped into the NURBS surface's parameters, along the edge's own parameter. */
function edgePcurve(edge: any, face: any, m: MappedSurface, ptol: number): { c: NurbsCurve; a: Pt; b: Pt } {
  const oc = getOc();
  // (BRep_Tool.CurveOnSurface with a face does not bind; the adaptor picks a seam's side the same way.)
  const ad = new oc.BRepAdaptor_Curve2d(edge, face);
  const f = ad.FirstParameter(), l = ad.LastParameter();
  const c2 = ad.Curve();
  try {
    const raw = (t: number): Pt => { const p = ad.Value(t); const out = [p.X(), p.Y()]; p.delete(); return out; };
    const map = (p: Pt): Pt => [m.mu(p[0]), m.mv(p[1])];
    const ev = (t: number) => map(raw(t));
    const a = ev(f), b = ev(l);
    const gc = oc.GeomAbs_CurveType;
    const type = ad.GetType();
    if (type === gc.GeomAbs_Line) {
      const p = raw(f), q = raw(l);
      // The map acts on u and v separately: lines along u or v, and any line under affine maps, stay straight.
      const straight = Math.abs(p[0] - q[0]) < 1e-12 || Math.abs(p[1] - q[1]) < 1e-12 || (m.affineU && m.affineV);
      if (straight) return { c: lineCurve(a, b, f, l), a, b };
    } else if (m.affineU && m.affineV) {
      try {
        const tc = new oc.Geom2d_TrimmedCurve(c2, f, l, true, true);
        const bc = oc.Geom2dConvert.CurveToBSplineCurve(tc);
        const c = mapCurve(curveData(bc, 2), map);
        bc.delete?.(); tc.delete();
        if (distance(curvePoint(c, c.knots[0]), a) < ptol && distance(curvePoint(c, c.knots[c.knots.length - 1]), b) < ptol) return { c, a, b };
      } catch {
        // Interpolate below.
      }
    }
    return { c: fitPieces(raw, map, m, f, l, ptol), a, b };
  } finally {
    ad.delete();
    c2.delete?.();
  }
}

interface LoopEdge { model: EdgeCurve | null; param: NurbsCurve; a: Pt; b: Pt }

/** Orders a wire's edges head to tail in the parameter plane (exploration order is not guaranteed). */
function chain(edges: LoopEdge[], tol: number): LoopEdge[] {
  if (edges.length < 2) return edges;
  const rest = edges.slice(1);
  const out = [edges[0]];
  while (rest.length) {
    const tail = out[out.length - 1].b;
    let best = -1, bestD = Infinity;
    rest.forEach((e, i) => { const d = distance(e.a, tail); if (d < bestD) { bestD = d; best = i; } });
    if (bestD > tol) return edges;
    out.push(rest.splice(best, 1)[0]);
  }
  return out;
}

function reverseEdge(e: EdgeCurve): EdgeCurve {
  return 'line' in e ? { line: [e.line[1], e.line[0]] } : { curve: reverseCurve(e.curve) };
}

function convertFace(face: any, tol: number): IgesFace {
  const oc = getOc();
  const { UMin, UMax, VMin, VMax } = oc.BRepTools.UVBounds(face, 0, 0, 0, 0);
  if (!(UMax > UMin) || !(VMax > VMin)) throw new FeatureError('A face has no area');
  const m = faceSurface(face, UMin, UMax, VMin, VMax, tol);
  const span = Math.max(UMax - UMin, VMax - VMin);
  const ptol = span * 1e-8;
  const outer = oc.BRepTools.OuterWire(face);
  const loops: { outer: boolean; edges: LoopEdge[] }[] = [];
  const wires = subShapesOriented(face, oc.TopAbs_ShapeEnum.TopAbs_WIRE);
  for (const w of wires) {
    const edges: LoopEdge[] = [];
    for (const e of subShapesOriented(w, oc.TopAbs_ShapeEnum.TopAbs_EDGE)) {
      const rev = isReversed(e);
      const pc = edgePcurve(e, face, m, ptol);
      const model = oc.BRep_Tool.Degenerated(e) ? null : edgeCurve(e, tol);
      edges.push(rev
        ? { model: model && reverseEdge(model), param: reverseCurve(pc.c), a: pc.b, b: pc.a }
        : { model, param: pc.c, a: pc.a, b: pc.b });
      e.delete();
    }
    loops.push({ outer: !outer.IsNull() && w.IsSame(outer), edges: chain(edges, span * 1e-6) });
    w.delete();
  }
  outer.delete();
  loops.sort((x, y) => Number(y.outer) - Number(x.outer));
  let s = m.s;
  let fix = (c: NurbsCurve) => c;
  // A reversed face's normal is the surface's turned over: reverse U so the
  // written surface faces outwards (mirroring the loops back to counterclockwise).
  if (isReversed(face)) {
    const [a, b] = surfaceDomain(s);
    s = reverseSurfaceU(s);
    fix = (c) => mapCurve(c, (p) => [a + b - p[0], p[1]]);
  }
  const out: IgesLoop[] = loops.filter((l) => l.edges.length).map((l) => ({
    model: l.edges.flatMap((e) => (e.model ? [e.model] : [])),
    param: l.edges.map((e) => fix(e.param)),
  }));
  return { surface: s, loops: out };
}

/** Sub-shapes with their orientation composed from the parent (seam edges appear twice). */
function subShapesOriented(shape: any, kind: any): any[] {
  const oc = getOc();
  const out: any[] = [];
  const ex = new oc.TopExp_Explorer(shape, kind, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  const cast = kind === oc.TopAbs_ShapeEnum.TopAbs_WIRE ? oc.TopoDS.Wire : oc.TopoDS.Edge;
  try {
    for (; ex.More(); ex.Next()) out.push(cast(ex.Current()));
  } finally {
    ex.delete();
  }
  return out;
}

function sizeOf(shapes: Sh[]): number {
  let d = 0;
  for (const s of shapes) {
    const b = bbox(s);
    if (b) d = Math.max(d, distance(b.min, b.max));
  }
  return d || 1;
}

function maxTolerance(shape: Sh): number {
  const oc = getOc();
  let t = 0;
  for (const v of subShapes(shape, 'vertex')) t = Math.max(t, oc.BRep_Tool.Tolerance(v.wrapped));
  return t;
}

export interface IgesExportItem { shape: Sh; name?: string; color?: string }

const hexColor = (c?: string): [number, number, number] | undefined => {
  const m = /^#?([0-9a-f]{6})$/i.exec(c ?? '');
  if (!m) return undefined;
  const n = parseInt(m[1], 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/** An IGES file of the given bodies (millimetres). Assemblies put each body in a named group. */
export function exportIges(items: IgesExportItem[], name: string, opts: { groups?: boolean; date?: Date } = {}): Uint8Array {
  if (!items.length) throw new FeatureError('There is no geometry to export');
  const size = sizeOf(items.map((i) => i.shape));
  const tol = Math.max(1e-7, size * 1e-8);
  let resolution = 1e-6;
  const bodies: IgesBody[] = items.map((it) => {
    resolution = Math.max(resolution, maxTolerance(it.shape));
    const faces = subShapes(it.shape, 'face').map((f) => convertFace(f.wrapped, tol));
    return { name: it.name, color: hexColor(it.color), faces };
  });
  const safe = name.trim() || 'Part';
  const text = writeIges(bodies, { name: safe, fileName: `${safe}.igs`, resolution: Math.min(resolution, 0.01), groups: opts.groups, date: opts.date });
  return new TextEncoder().encode(text);
}


// ---------- import ----------

export interface IgesImport {
  /** The model as STEP text, for the regular import path. */
  step: string;
  solids: number;
  /** Surface bodies (open shells) that could not be closed into solids. */
  sheets: number;
  faces: number;
  /** Faces that could not be read. */
  skipped: number;
  problems: string[];
}

/** Sews faces into shells at a tolerance; the shells, and how many edges were left unmatched. */
function sew(faces: Sh[], tol: number): { shape: Sh; free: number } {
  const oc = getOc();
  const sewing = new oc.BRepBuilderAPI_Sewing(tol, true, true, true, false);
  const progress = new oc.Message_ProgressRange();
  try {
    for (const f of faces) sewing.Add(f.wrapped);
    sewing.Perform(progress);
    return { shape: wrap(sewing.SewedShape()), free: sewing.NbFreeEdges() };
  } finally {
    sewing.delete();
    progress.delete();
  }
}

function faceArea(face: Sh): number {
  const oc = getOc();
  const p = new oc.GProp_GProps();
  try {
    oc.BRepGProp.SurfaceProperties(face.wrapped, p, false, false);
    return Math.abs(p.Mass());
  } finally {
    p.delete();
  }
}

/** Shells of a sewn result (a lone face becomes a shell of its own). */
function shellsOf(shape: Sh): Sh[] {
  const oc = getOc();
  const shells = subShapes(shape, 'shell');
  const loose = subShapes(shape, 'face', 'shell');
  for (const f of loose) {
    const b = new oc.TopoDS_Builder();
    const sh = new oc.TopoDS_Shell();
    b.MakeShell(sh);
    b.Add(sh, f.wrapped);
    b.delete();
    shells.push(wrap(sh));
  }
  return shells;
}

/** A closed shell as a solid facing outwards, or null when the shell is open. */
function solidOf(shell: Sh): Sh | null {
  const oc = getOc();
  if (!oc.BRep_Tool.IsClosed(shell.wrapped)) return null;
  const fix = new oc.ShapeFix_Solid();
  try {
    const solid = wrap(fix.SolidFromShell(oc.TopoDS.Shell(shell.wrapped)));
    return volumeOf(solid) > 0 ? solid : null;
  } catch {
    return null;
  } finally {
    fix.delete();
  }
}

/**
 * Closed shells as solids: a shell inside another one is a hollow in it (its
 * faces were written as loose surfaces, with nothing saying which side is
 * material), and a shell inside a hollow is a solid again.
 */
function nestSolids(solids: Sh[], tol: number): Sh[] {
  if (solids.length < 2) return solids;
  const items = solids.map((s) => ({ s, v: volumeOf(s), box: bbox(s) })).sort((a, b) => b.v - a.v);
  const inside = (a: typeof items[number]['box'], b: typeof items[number]['box']) =>
    !!a && !!b && a.min.every((x, k) => x >= b.min[k] - 1e-9) && a.max.every((x, k) => x <= b.max[k] + 1e-9);
  const parent = items.map(() => -1);
  for (let i = 1; i < items.length; i++) {
    // The smallest larger shell around it.
    for (let j = i - 1; j >= 0; j--) {
      if (!inside(items[i].box, items[j].box)) continue;
      let within = enclosed(items[i].s, items[j].s, tol);
      if (within === null) {
        let shared = 0;
        try { shared = volumeOf(common(items[j].s, items[i].s)); } catch { shared = 0; }
        within = shared > items[i].v * 0.999;
      }
      if (within) { parent[i] = j; break; }
    }
  }
  const depth = (i: number): number => (parent[i] < 0 ? 0 : 1 + depth(parent[i]));
  const out: Sh[] = [];
  items.forEach((it, i) => {
    if (depth(i) % 2) return;
    const holes = items.filter((_, k) => parent[k] === i);
    out.push(holes.length ? hollowed(it.s, it.v, holes) : it.s);
  });
  return out;
}

/** Whether a point (a vertex) is inside or on a solid: the distance between them is zero then. */
function holds(solid: Sh, point: Sh, tol: number): boolean {
  const oc = getOc();
  const ext = new oc.BRepExtrema_DistShapeShape();
  const progress = new oc.Message_ProgressRange();
  try {
    ext.LoadS1(solid.wrapped);
    ext.LoadS2(point.wrapped);
    ext.Perform(progress);
    return ext.IsDone() && ext.Value() <= tol;
  } finally {
    ext.delete();
    progress.delete();
  }
}

/**
 * Whether one closed shell lies inside another, from some of its vertices
 * (closed shells of one model do not cross); null when it has none.
 */
function enclosed(inner: Sh, outer: Sh, tol: number): boolean | null {
  const vs = subShapes(inner, 'vertex');
  if (!vs.length) return null;
  const n = Math.min(vs.length, 8);
  for (let k = 0; k < n; k++) if (!holds(outer, vs[Math.floor((k * vs.length) / n)], tol)) return false;
  return true;
}

/**
 * A solid with hollows: its shell, and each hollow's shell turned inwards (no
 * boolean, which is slow on spline surfaces and loses accuracy there).
 */
function hollowed(solid: Sh, volume: number, holes: { s: Sh; v: number }[]): Sh {
  const oc = getOc();
  const want = volume - holes.reduce((s, h) => s + h.v, 0);
  const mk = new oc.BRepBuilderAPI_MakeSolid(oc.TopoDS.Solid(solid.wrapped));
  try {
    for (const h of holes) for (const sh of subShapes(h.s, 'shell')) mk.Add(oc.TopoDS.Shell(sh.wrapped.Reversed()));
    const out = wrap(mk.Solid());
    if (Math.abs(volumeOf(out) - want) <= 1e-6 * volume) return out;
  } catch {
    // Cut them out below.
  } finally {
    mk.delete();
  }
  let body = solid;
  for (const h of holes) body = cut(body, h.s);
  return body;
}

/**
 * Reads an IGES file into STEP text: its faces are read by the kernel's STEP
 * reader (which repairs small gaps), sewn into shells, and closed shells
 * become solids.
 */
export async function importIges(text: string, name: string): Promise<IgesImport> {
  let model;
  try {
    model = convertIges(parseIges(text));
  } catch (e) {
    if (e instanceof IgesError) throw new FeatureError(e.message);
    throw e;
  }
  const size = model.size > 0 ? model.size : 1;
  // Sew at the file's resolution where it gives a sensible one, else 0.1 micrometre; a gap of
  // up to 0.1 mm (and 0.1% of the model) is closed if the finer tolerances leave open edges.
  // Neither is more than 0.1% of the model: a small part's file can give a resolution
  // close to the size of its smaller edges, which would then be merged away.
  const coarse = Math.min(0.1, size * 1e-3);
  const fine = Math.min(Math.max(model.resolution, 1e-4), 0.01, coarse);
  const read = await readStep(modelToStep(model, name, fine));
  const solids = subShapes(read, 'solid');
  // Faces with no area (slivers some modellers leave where blends meet) bound
  // nothing: kept, they would come in as surfaces or specks of solid of their own.
  const loose = subShapes(read, 'face', 'solid').filter((f) => faceArea(f) > fine * fine);
  const parts: Sh[] = [...solids];
  let sheets = 0;
  if (loose.length) {
    let best = sew(loose, fine);
    let tried = fine;
    for (let t = fine * 10; best.free > 0 && t <= coarse * 1.0001; t *= 10) {
      const next = sew(loose, t);
      tried = t;
      if (next.free < best.free) best = next;
    }
    // The coarsest tolerance, unless the steps above ended on it.
    if (best.free > 0 && coarse > tried * 1.0001) {
      const next = sew(loose, coarse);
      if (next.free < best.free) best = next;
    }
    const closed: Sh[] = [];
    for (const sh of shellsOf(best.shape)) {
      const solid = solidOf(sh);
      if (solid) closed.push(solid);
      else { parts.push(sh); sheets++; }
    }
    parts.unshift(...nestSolids(closed, fine));
  }
  if (!parts.length) throw new FeatureError('The IGES file contains no geometry that could be read');
  const result = parts.length === 1 ? parts[0] : compound(parts);
  const step = new TextDecoder().decode(writeStepShape(result, name));
  return {
    step,
    solids: parts.length - sheets,
    sheets,
    faces: subShapes(result, 'face').length,
    skipped: model.skipped,
    problems: model.problems,
  };
}
