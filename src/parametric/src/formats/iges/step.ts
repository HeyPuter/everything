// Writes converted IGES faces as STEP (AP214) for the geometry kernel's STEP
// reader, which builds the faces' topology and parameter-space curves and
// repairs small gaps. Trimmed surfaces become faces of an open shell (sewn
// together afterwards); IGES B-rep solids keep their shared edges.

import { type NurbsCurve, type NurbsSurface, type Pt, compressKnots, cross, curveDomain, curvePoint, distance, norm, simplifyCurve, simplifySurface, unit } from './nurbs';
import { type Brep, type Curve3, type IgesModel, type Surf, curveEnd, curveStart } from './convert';
import { asciiOnly, igesReal as real } from './write';

const ref = (id: number) => `#${id}`;
const list = (ids: number[]) => `(${ids.map(ref).join(',')})`;
const reals = (xs: number[]) => `(${xs.map(real).join(',')})`;
const ints = (xs: number[]) => `(${xs.join(',')})`;
const str = (s: string) => `'${asciiOnly(s).replace(/'/g, "''").replace(/\\/g, '\\\\')}'`;

class StepWriter {
  lines: string[] = [];
  private n = 0;
  add(body: string): number {
    this.lines.push(`#${++this.n}=${body};`);
    return this.n;
  }
  point(p: Pt) { return this.add(`CARTESIAN_POINT('',${reals([p[0], p[1], p[2] ?? 0])})`); }
  dir(d: Pt) { return this.add(`DIRECTION('',${reals(unit(d))})`); }
  axis2(o: Pt, z: Pt, x: Pt) { return this.add(`AXIS2_PLACEMENT_3D('',${ref(this.point(o))},${ref(this.dir(z))},${ref(this.dir(x))})`); }

  bsplineCurve(c0: NurbsCurve): number {
    const c = simplifyCurve(c0);
    const { knots, mults } = compressKnots(c.knots);
    const pts = list(c.poles.map((p) => this.point(p)));
    if (!c.weights) return this.add(`B_SPLINE_CURVE_WITH_KNOTS('',${c.degree},${pts},.UNSPECIFIED.,.F.,.F.,${ints(mults)},${reals(knots)},.UNSPECIFIED.)`);
    return this.add(`(BOUNDED_CURVE()B_SPLINE_CURVE(${c.degree},${pts},.UNSPECIFIED.,.F.,.F.)B_SPLINE_CURVE_WITH_KNOTS(${ints(mults)},${reals(knots)},.UNSPECIFIED.)CURVE()GEOMETRIC_REPRESENTATION_ITEM()RATIONAL_B_SPLINE_CURVE(${reals(c.weights)})REPRESENTATION_ITEM(''))`);
  }

  bsplineSurface(s0: NurbsSurface): number {
    const s = simplifySurface(s0);
    const u = compressKnots(s.knotsU), v = compressKnots(s.knotsV);
    const net = `(${s.poles.map((row) => list(row.map((p) => this.point(p)))).join(',')})`;
    if (!s.weights) return this.add(`B_SPLINE_SURFACE_WITH_KNOTS('',${s.degU},${s.degV},${net},.UNSPECIFIED.,.F.,.F.,.F.,${ints(u.mults)},${ints(v.mults)},${reals(u.knots)},${reals(v.knots)},.UNSPECIFIED.)`);
    const w = `(${s.weights.map((r) => reals(r)).join(',')})`;
    return this.add(`(BOUNDED_SURFACE()B_SPLINE_SURFACE(${s.degU},${s.degV},${net},.UNSPECIFIED.,.F.,.F.,.F.)B_SPLINE_SURFACE_WITH_KNOTS(${ints(u.mults)},${ints(v.mults)},${reals(u.knots)},${reals(v.knots)},.UNSPECIFIED.)GEOMETRIC_REPRESENTATION_ITEM()RATIONAL_B_SPLINE_SURFACE(${w})REPRESENTATION_ITEM('')SURFACE())`);
  }

  /** A curve's unbounded geometry (edges are bounded by their vertices). */
  curve(c: Curve3): number {
    switch (c.kind) {
      case 'line': {
        const d = [c.b[0] - c.a[0], c.b[1] - c.a[1], c.b[2] - c.a[2]];
        return this.add(`LINE('',${ref(this.point(c.a))},${ref(this.add(`VECTOR('',${ref(this.dir(d))},${real(norm(d) || 1)})`))})`);
      }
      case 'circle': return this.add(`CIRCLE('',${ref(this.axis2(c.c, cross(c.x, c.y), c.x))},${real(c.r)})`);
      case 'ellipse': {
        // STEP ellipses have the major axis along x.
        if (c.r1 >= c.r2) return this.add(`ELLIPSE('',${ref(this.axis2(c.c, cross(c.x, c.y), c.x))},${real(c.r1)},${real(c.r2)})`);
        return this.add(`ELLIPSE('',${ref(this.axis2(c.c, cross(c.x, c.y), c.y))},${real(c.r2)},${real(c.r1)})`);
      }
      case 'nurbs': return this.bsplineCurve(c.n);
    }
  }

  surface(s: Surf): number {
    switch (s.kind) {
      case 'plane': return this.add(`PLANE('',${ref(this.axis2(s.o, s.z, s.x))})`);
      case 'cylinder': return this.add(`CYLINDRICAL_SURFACE('',${ref(this.axis2(s.o, s.z, s.x))},${real(s.r)})`);
      case 'cone': return this.add(`CONICAL_SURFACE('',${ref(this.axis2(s.o, s.z, s.x))},${real(s.r)},${real(s.angle)})`);
      case 'sphere': return this.add(`SPHERICAL_SURFACE('',${ref(this.axis2(s.o, s.z, s.x))},${real(s.r)})`);
      case 'torus': return this.add(`TOROIDAL_SURFACE('',${ref(this.axis2(s.o, s.z, s.x))},${real(s.R)},${real(s.r)})`);
      case 'revolution': {
        const ax = this.add(`AXIS1_PLACEMENT('',${ref(this.point(s.o))},${ref(this.dir(s.z))})`);
        return this.add(`SURFACE_OF_REVOLUTION('',${ref(this.curve(s.curve))},${ref(ax)})`);
      }
      case 'extrusion': return this.add(`SURFACE_OF_LINEAR_EXTRUSION('',${ref(this.curve(s.curve))},${ref(this.add(`VECTOR('',${ref(this.dir(s.d))},${real(norm(s.d) || 1)})`))})`);
      case 'nurbs': return this.bsplineSurface(s.n);
    }
  }
}

/** A point halfway along a curve's parameter range (for matching seams). */
function midPoint(c: Curve3): Pt {
  switch (c.kind) {
    case 'line': return c.a.map((x, i) => (x + c.b[i]) / 2);
    case 'circle': { const t = (c.a0 + c.a1) / 2; return c.c.map((x, i) => x + c.r * (Math.cos(t) * c.x[i] + Math.sin(t) * c.y[i])); }
    case 'ellipse': { const t = (c.a0 + c.a1) / 2; return c.c.map((x, i) => x + c.r1 * Math.cos(t) * c.x[i] + c.r2 * Math.sin(t) * c.y[i]); }
    case 'nurbs': { const [a, b] = curveDomain(c.n); return curvePoint(c.n, (a + b) / 2); }
  }
}

/**
 * A trimmed face: each loop gets its own vertices (joined where pieces meet)
 * and edges. A piece that runs back along an earlier piece of the loop (the
 * seam of a closed surface) reuses that edge the other way round.
 */
function trimmedFace(w: StepWriter, surface: Surf, sense: boolean, loops: Curve3[][], tol: number): number {
  const surf = w.surface(surface);
  const bounds = loops.map((loop, li) => {
    const n = loop.length;
    // The vertex between piece i-1 and piece i: the middle of the two ends.
    const pts: Pt[] = [];
    for (let i = 0; i < n; i++) {
      const prevEnd = curveEnd(loop[(i + n - 1) % n]), start = curveStart(loop[i]);
      pts.push(distance(prevEnd, start) <= tol * 100 ? prevEnd.map((x, k) => (x + start[k]) / 2) : start);
    }
    // Ends that meet are one vertex (a seam's ends are shared with the pieces around it).
    const vid: number[] = [];
    const made: { p: Pt; id: number }[] = [];
    for (const p of pts) {
      const hit = made.find((m) => distance(m.p, p) <= tol * 10);
      if (hit) { vid.push(hit.id); continue; }
      const id = w.add(`VERTEX_POINT('',${ref(w.point(p))})`);
      made.push({ p, id });
      vid.push(id);
    }
    const mids = loop.map(midPoint);
    const edges: { id: number; a: number; b: number; mid: Pt }[] = [];
    const oes = loop.map((c, i) => {
      const a = vid[i], b = vid[(i + 1) % n];
      const back = edges.find((e) => e.a === b && e.b === a && distance(e.mid, mids[i]) <= tol * 10);
      if (back) return w.add(`ORIENTED_EDGE('',*,*,${ref(back.id)},.F.)`);
      const id = w.add(`EDGE_CURVE('',${ref(a)},${ref(b)},${ref(w.curve(c))},.T.)`);
      edges.push({ id, a, b, mid: mids[i] });
      return w.add(`ORIENTED_EDGE('',*,*,${ref(id)},.T.)`);
    });
    const el = w.add(`EDGE_LOOP('',${list(oes)})`);
    return w.add(`${li === 0 ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',${ref(el)},.T.)`);
  });
  return w.add(`ADVANCED_FACE('',${list(bounds)},${ref(surf)},${sense ? '.T.' : '.F.'})`);
}

function brepSolid(w: StepWriter, b: Brep): number {
  const verts = b.vertices.map((p) => w.add(`VERTEX_POINT('',${ref(w.point(p))})`));
  const edges = b.edges.map((e) => w.add(`EDGE_CURVE('',${ref(verts[e.v0])},${ref(verts[e.v1])},${ref(w.curve(e.curve))},.T.)`));
  const shells = b.shells.map((faces) => {
    const ids = faces.map((f) => {
      const surf = w.surface(f.surface);
      const bounds = f.loops.map((loop, li) => {
        const oes = loop.map((x) => w.add(`ORIENTED_EDGE('',*,*,${ref(edges[x.e])},${x.fwd ? '.T.' : '.F.'})`));
        return w.add(`${li === 0 ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',${ref(w.add(`EDGE_LOOP('',${list(oes)})`))},.T.)`);
      });
      return w.add(`ADVANCED_FACE('',${list(bounds)},${ref(surf)},${f.sense ? '.T.' : '.F.'})`);
    });
    return w.add(`CLOSED_SHELL('',${list(ids)})`);
  });
  if (shells.length === 1) return w.add(`MANIFOLD_SOLID_BREP('',${ref(shells[0])})`);
  const voids = shells.slice(1).map((s) => w.add(`ORIENTED_CLOSED_SHELL('',*,${ref(s)},.F.)`));
  return w.add(`BREP_WITH_VOIDS('',${ref(shells[0])},${list(voids)})`);
}

/** STEP text of the converted model, in millimetres. */
export function modelToStep(model: IgesModel, name: string, tol: number): string {
  const w = new StepWriter();
  const appCtx = w.add(`APPLICATION_CONTEXT('core data for automotive mechanical design processes')`);
  w.add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${ref(appCtx)})`);
  const prodCtx = w.add(`PRODUCT_CONTEXT('',${ref(appCtx)},'mechanical')`);
  const prod = w.add(`PRODUCT(${str(name)},${str(name)},'',(${ref(prodCtx)}))`);
  const pdf = w.add(`PRODUCT_DEFINITION_FORMATION('','',${ref(prod)})`);
  const pdc = w.add(`PRODUCT_DEFINITION_CONTEXT('part definition',${ref(appCtx)},'design')`);
  const pd = w.add(`PRODUCT_DEFINITION('design','',${ref(pdf)},${ref(pdc)})`);
  const pds = w.add(`PRODUCT_DEFINITION_SHAPE('','',${ref(pd)})`);
  const lu = w.add(`(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))`);
  const au = w.add(`(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))`);
  const su = w.add(`(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())`);
  const unc = w.add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(${real(tol)}),${ref(lu)},'distance_accuracy_value','')`);
  const gctx = w.add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${ref(unc)}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${ref(lu)},${ref(au)},${ref(su)}))REPRESENTATION_CONTEXT('',''))`);
  const items: number[] = [w.axis2([0, 0, 0], [0, 0, 1], [1, 0, 0])];
  for (const b of model.breps) items.push(brepSolid(w, b));
  if (model.faces.length) {
    const faces = model.faces.map((f) => trimmedFace(w, f.surface, f.sense, f.loops, tol));
    items.push(w.add(`SHELL_BASED_SURFACE_MODEL('',(${ref(w.add(`OPEN_SHELL('',${list(faces)})`))}))`));
  }
  const rep = w.add(`ADVANCED_BREP_SHAPE_REPRESENTATION('',${list(items)},${ref(gctx)})`);
  w.add(`SHAPE_DEFINITION_REPRESENTATION(${ref(pds)},${ref(rep)})`);
  return [
    'ISO-10303-21;',
    'HEADER;',
    `FILE_DESCRIPTION(('IGES model'),'2;1');`,
    `FILE_NAME(${str(name)},'',(''),(''),'Parametric','Parametric','');`,
    `FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));`,
    'ENDSEC;',
    'DATA;',
    ...w.lines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n');
}
