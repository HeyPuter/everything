// IGES export and import. Exports are read back by this reader and checked
// against the model; the fixtures in fixtures/iges were written by another
// IGES writer (OpenCascade's, in trimmed-surface and B-rep modes) from a plate
// with a hole and a filleted edge (one in inches), a loft and a revolved
// spline profile.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import init from 'replicad-opencascadejs';
import { ModelBuilder } from '../src/kernel/build';
import { AssemblyBuilder, type AsmSceneItem } from '../src/kernel/assembly';
import { type Sh, getOc, setOc, subShapes } from '../src/kernel/occ';
import { exportIges, importIges } from '../src/kernel/iges';
import { readStep } from '../src/kernel/stepfile';
import { placementMatrix } from '../src/assembly/compose';
import { EXAMPLES } from '../src/app/examples';
import { newSurfaceFeature } from '../src/model/surfaces';
import type { Feature, SkEntity } from '../src/model/types';
import {
  type NurbsCurve, angleToParam, arcCurve, clampCurve, curveDomain, curvePoint, distance, elevateDegree, fitCurve, isoCurve, paramToAngle, reverseCurve, revolveCurve,
  surfaceDomain, surfacePoint, transposeSurface,
} from '../src/formats/iges/nurbs';
import { IgesWriter, asciiOnly, igesReal, writeIges } from '../src/formats/iges/write';
import { IgesError, parseIges, tokenize } from '../src/formats/iges/parse';
import { convertIges, curveEnd, curveStart } from '../src/formats/iges/convert';
import { circle, extrude, polygon, rect, req, revolve, sketch } from './helpers';

beforeAll(async () => {
  setOc(await init());
});

const text = (data: Uint8Array) => new TextDecoder().decode(data);
const fixture = (name: string) => text(readFileSync(new URL(`./fixtures/iges/${name}`, import.meta.url)));

/** Volume integrated to a tight tolerance (rational surfaces need it). */
function volume(shape: Sh): number {
  const oc = getOc();
  const p = new oc.GProp_GProps();
  try {
    oc.BRepGProp.VolumeProperties(shape.wrapped, p, 1e-9, true, false);
    return Math.abs(p.Mass());
  } finally {
    p.delete();
  }
}

async function built(features: Feature[]): Promise<ModelBuilder> {
  const b = new ModelBuilder();
  const res = await b.build(req(features));
  expect(res.status.filter((s) => !s.ok)).toEqual([]);
  return b;
}

/** Imports through the regular import feature, as the app does after converting. */
async function imported(step: string) {
  const b = new ModelBuilder();
  const res = await b.build(req([{ id: 'i', name: 'i', type: 'import', format: 'step', blob: 'b', fileName: 'x.igs' }], { blobs: { b: step } }));
  expect(res.status[0]).toMatchObject({ ok: true });
  return { faces: res.faces, shape: b.currentShapes().body! };
}

const types = (faces: ({ type: string } | { desc: { type: string } })[]) => new Set(faces.map((f) => ('desc' in f ? f.desc.type : f.type)));

describe('IGES NURBS geometry', () => {
  it('writes exact arcs whose parameter maps to the angle', () => {
    const c = [1, 2, 3], e1 = [4, 0, 0], e2 = [0, 0, 4];
    const arc = arcCurve(c, e1, e2, -0.3, 4.1);
    for (const t of [-0.3, 0.2, 1.3, 2.9, 4.1]) {
      const u = angleToParam(-0.3, 4.1, t);
      expect(paramToAngle(-0.3, 4.1, u)).toBeCloseTo(t, 12);
      const p = curvePoint(arc, u);
      const want = c.map((x, i) => x + Math.cos(t) * e1[i] + Math.sin(t) * e2[i]);
      expect(distance(p, want)).toBeLessThan(1e-12);
    }
  });

  it('revolves a generatrix exactly (a sphere from a half circle)', () => {
    const gen = arcCurve([0, 0, 0], [5, 0, 0], [0, 0, 5], -Math.PI / 2, Math.PI / 2);
    const s = revolveCurve(gen, [0, 0, 0], [0, 0, 1], 0, 2 * Math.PI);
    for (const u of [0, 1, 2.5, 5, 6.28]) for (const v of [-1.5, -0.2, 0.7, 1.5]) {
      expect(Math.hypot(...surfacePoint(s, angleToParam(0, 2 * Math.PI, u), angleToParam(-Math.PI / 2, Math.PI / 2, v)))).toBeCloseTo(5, 12);
    }
  });

  it('clamps an unclamped B-spline and raises its degree without moving it', () => {
    const c: NurbsCurve = { degree: 3, knots: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], poles: [[0, 0, 0], [1, 2, 0], [3, 3, 1], [4, 0, 2], [6, -1, 1], [7, 2, 0]], weights: [1, 2, 1, 0.5, 1, 1] };
    const k = clampCurve(c);
    const [a, b] = curveDomain(c);
    expect(curveDomain(k)).toEqual([a, b]);
    expect(k.knots.slice(0, 4)).toEqual([a, a, a, a]);
    const e = elevateDegree(k);
    for (let i = 0; i <= 10; i++) {
      const t = a + ((b - a) * i) / 10;
      expect(distance(curvePoint(k, t), curvePoint(c, t))).toBeLessThan(1e-12);
      expect(distance(curvePoint(e, t), curvePoint(c, t))).toBeLessThan(1e-12);
    }
  });

  it('interpolates curves within the tolerance it is given', () => {
    const ev = (t: number) => [Math.cos(t) * 10, Math.sin(3 * t), t * t];
    const c = fitCurve(ev, 0, 2, 1e-7);
    for (let i = 0; i <= 50; i++) expect(distance(curvePoint(c, (2 * i) / 50), ev((2 * i) / 50))).toBeLessThan(2e-7);
  });
});

describe('IGES file format', () => {
  it('writes reals with a decimal point, and only 7-bit text', () => {
    expect(igesReal(0)).toBe('0.');
    expect(igesReal(-0)).toBe('0.');
    expect(igesReal(3)).toBe('3.');
    expect(igesReal(-2.5)).toBe('-2.5');
    expect(igesReal(1e-7)).toBe('1.E-7');
    expect(igesReal(1.5e21)).toBe('1.5E21');
    expect(asciiOnly('Straße Ünit 🙂')).toBe('Stra_e Unit __');
  });

  it('writes fixed 80-column sections with sequence numbers and a matching terminate line', () => {
    const w = new IgesWriter();
    const long = 'x'.repeat(150);
    w.add(110, [0, 0, 0, { real: 1 }, { real: 2 }, { real: 3 }]);
    w.add(406, [1, `${long.length}H${long}`], { form: 15 });
    const out = w.toString({ name: "O'Brien, Bracket", fileName: 'b.igs', resolution: 1e-6, date: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) });
    const lines = out.trimEnd().split('\n');
    for (const l of lines) expect(l).toHaveLength(80);
    const counts: Record<string, number> = {};
    for (const l of lines) {
      const s = l[72];
      counts[s] = (counts[s] ?? 0) + 1;
      expect(Number(l.slice(73))).toBe(counts[s]);
    }
    expect(lines.at(-1)!.slice(0, 32)).toBe(`S${'1'.padStart(7, '0')}G${String(counts.G).padStart(7, '0')}D${String(counts.D).padStart(7, '0')}P${String(counts.P).padStart(7, '0')}`);
    // Read back: the long string spans lines, the name keeps its comma.
    const f = parseIges(out);
    expect(f.global[2]).toBe("16HO'Brien, Bracket");
    expect(f.global[17]).toBe('15H20260102.030405');
    expect(f.entities.get(3)!.params[1]).toBe(`150H${long}`);
    expect(f.entities.get(1)!.params.map(Number)).toEqual([0, 0, 0, 1, 2, 3]);
  });

  it('reads other delimiters, D exponents and strings holding delimiters', () => {
    expect(tokenize('5Ha;b,c;2.D1;;/', ';', '/')).toEqual(['5Ha;b,c', '2.D1', '', '']);
    const G = (s: string) => s.padEnd(72) + 'G0000001';
    const file = [
      ''.padEnd(72) + 'S0000001',
      G("1H;;1H/;4Hname;6Hb;.igs;;;32;38;6;308;15;;1.;1;2HIN;1;0.01;;0.0001;100./"),
      '     110       1       0       0       0       0       0       000000000D0000001',
      '     110       0       0       1       0                               0D0000002',
      '110;1.D0;2.;3.;4.;5.;6./                                               1P0000001',
      'S0000001G0000001D0000002P0000001'.padEnd(72) + 'T0000001',
    ].join('\r\n');
    const f = parseIges(file);
    expect(f.unit).toBe(25.4);
    expect(f.resolution).toBe(0.0001);
    expect(f.entities.get(1)!.params.map((p) => Number(p.replace('D', 'E')))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('says why a file cannot be read', () => {
    expect(() => parseIges('ISO-10303-21;\nHEADER;')).toThrow(IgesError);
    expect(() => parseIges('\u0000\u0001binary')).toThrow(/binary IGES/);
    expect(() => parseIges(''.padEnd(72) + 'C0000001\n')).toThrow(/compressed IGES/);
    // Only curves: nothing to import as a body.
    const w = new IgesWriter();
    w.add(110, [0, 0, 0, 1, 1, 1]);
    expect(() => convertIges(parseIges(w.toString({ name: 'x', fileName: 'x.igs', resolution: 1e-6 })))).toThrow(/only curves or points/);
  });
});

/** A unit square plane patch (128) as a trimmed face (144) bounded by `loop`. */
function squareFace(w: IgesWriter, loop: (srf: number) => number, opts: { status?: string } = {}) {
  const srf = w.add(128, [1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 10, 0, 0, 1, 0, 1], { status: '00010000' });
  return w.add(144, [srf, 1, 0, loop(srf)], { status: opts.status ?? '00000000' });
}

const lines = (w: IgesWriter, pts: number[][]) => pts.map((p, i) => w.add(110, [...p, ...pts[(i + 1) % pts.length]], { status: '00010000' }));
const convert = (w: IgesWriter) => convertIges(parseIges(w.toString({ name: 't', fileName: 't.igs', resolution: 1e-6 })));

describe('IGES entities', () => {
  it('reads a trimmed plane, building model-space edges from a boundary given only in parameter space', () => {
    const w = new IgesWriter();
    squareFace(w, (srf) => {
      // A triangle in (u, v) from 0 to 1: CPTR is 0.
      const uv = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
      const segs = lines(w, uv);
      const comp = w.add(102, [3, ...segs], { status: '00010500' });
      return w.add(142, [1, srf, comp, 0, 1], { status: '00010500' });
    });
    const m = convert(w);
    expect(m.faces).toHaveLength(1);
    expect(m.faces[0].surface.kind).toBe('plane');
    const loop = m.faces[0].loops[0];
    expect(loop).toHaveLength(3);
    expect(distance(curveStart(loop[0]), [0, 0, 0])).toBeLessThan(1e-9);
    expect(distance(curveEnd(loop[0]), [10, 0, 0])).toBeLessThan(1e-9);
    expect(distance(curveEnd(loop[1]), [0, 10, 0])).toBeLessThan(1e-9);
  });

  it('places curves with their transformation, and reads bounded surfaces and subfigures', () => {
    const w = new IgesWriter();
    // 124: a quarter turn about z, then up 5.
    const tr = w.add(124, [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 5]);
    // A 143 bounded plane: a square through a 141 boundary whose pieces run the other way (SENSE 2).
    const srf = w.add(128, [1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 10, 0, 0, 1, 0, 1], { status: '00010000' });
    const comp = w.add(102, [4, ...lines(w, [[0, 0, 0], [0, 10, 0], [10, 10, 0], [10, 0, 0]])], { status: '00010000' });
    const bnd = w.add(141, [0, 2, srf, 1, comp, 2, 0], { status: '00010000' });
    w.add(143, [0, srf, 1, bnd]);
    // A face bounded by a full circle of radius 2, placed by the 124.
    const s2 = w.add(128, [1, 1, 1, 1, 0, 0, 1, 0, 0, -5, -5, 5, 5, -5, -5, 5, 5, 1, 1, 1, 1, -5, -5, 0, 5, -5, 0, -5, 5, 0, 5, 5, 0, -5, 5, -5, 5], { status: '00010000' });
    const arc = w.add(100, [0, 0, 0, 2, 0, 2, 0], { status: '00010000' });
    w.add(144, [s2, 1, 0, w.add(142, [1, s2, 0, arc, 2], { status: '00010000' })]);
    // 308/408: a unit square bounded plane, twice as large and moved 100 along x.
    const sqc = w.add(102, [4, ...lines(w, [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]])], { status: '00010000' });
    const sub = w.add(108, [0, 0, 1, 0, sqc, 0, 0, 0, 0], { form: 1, status: '00010000' });
    const def = w.add(308, [0, '3HSUB', 1, sub], { status: '00010200' });
    w.add(408, [def, 100, 0, 0, 2]);
    // The arc's directory entry names the transformation (field 7).
    const file = w.toString({ name: 't', fileName: 't.igs', resolution: 1e-6 }).split('\n')
      .map((l) => (l[72] === 'D' && Number(l.slice(73)) === arc ? l.slice(0, 48) + String(tr).padStart(8) + l.slice(56) : l)).join('\n');
    const m = convertIges(parseIges(file));
    expect(m.skipped).toBe(0);
    expect(m.faces).toHaveLength(3);
    const [bounded, round, instance] = m.faces;
    // The 141's reversed pieces run head to tail.
    const loop = bounded.loops[0];
    for (let i = 0; i < loop.length; i++) expect(distance(curveEnd(loop[i]), curveStart(loop[(i + 1) % loop.length]))).toBeLessThan(1e-9);
    // The circle turned a quarter and lifted to z = 5.
    const c = round.loops[0][0];
    expect(c).toMatchObject({ kind: 'circle', r: 2 });
    expect(distance((c as { c: number[] }).c, [0, 0, 5])).toBeLessThan(1e-12);
    expect(distance(curveStart(c), [0, 2, 5])).toBeLessThan(1e-12);
    expect(instance.surface.kind).toBe('plane');
    const xs = instance.loops[0].map((k) => curveStart(k)[0]).sort((a, b) => a - b);
    expect(xs[0]).toBeCloseTo(100, 12);
    expect(xs[3]).toBeCloseTo(102, 12);
  });

  it('reads conics and parametric splines exactly', () => {
    const w = new IgesWriter();
    const s2 = w.add(128, [1, 1, 1, 1, 0, 0, 1, 0, 0, -9, -9, 9, 9, -9, -9, 9, 9, 1, 1, 1, 1, -9, -9, 0, 9, -9, 0, -9, 9, 0, 9, 9, 0, -9, 9, -9, 9], { status: '00010000' });
    // 104: the ellipse x^2/16 + y^2/4 = 1, a full turn from (4, 0).
    const ell = w.add(104, [{ real: 1 / 16 }, 0, { real: 1 / 4 }, 0, 0, -1, 0, 4, 0, 4, 0], { form: 1, status: '00010000' });
    w.add(144, [s2, 1, 0, w.add(142, [1, s2, 0, ell, 2], { status: '00010000' })]);
    // 112: x = t, y = t^2 / 2 on [0, 2] in one cubic segment, and a line back.
    const spl = w.add(112, [3, 3, 3, 1, 0, 2, 0, 1, 0, 0, 0, 0, { real: 0.5 }, 0, 0, 0, 0, 0, ...new Array(12).fill(0)], { status: '00010000' });
    const back = w.add(110, [2, 2, 0, 0, 0, 0], { status: '00010000' });
    w.add(144, [s2, 1, 0, w.add(142, [1, s2, 0, w.add(102, [2, spl, back], { status: '00010000' }), 2], { status: '00010000' })]);
    const m = convert(w);
    expect(m.faces).toHaveLength(2);
    expect(m.faces[0].loops[0][0]).toMatchObject({ kind: 'ellipse', r1: 4, r2: 2 });
    const sp = m.faces[1].loops[0][0];
    expect(sp.kind).toBe('nurbs');
    if (sp.kind === 'nurbs') for (const t of [0, 0.3, 1.1, 2]) {
      const p = curvePoint(sp.n, t);
      expect(p[0]).toBeCloseTo(t, 12);
      expect(p[1]).toBeCloseTo((t * t) / 2, 12);
    }
  });

  it('reads a bicubic parametric spline surface (114) patch by patch', () => {
    const w = new IgesWriter();
    // One patch on [0, 2] x [0, 1]: x = s, y = t, z = s t^2 (coefficient of s^1 t^2 is the 10th, index 9).
    const co = (axis: number) => Array.from({ length: 16 }, (_, i) => (axis === 0 && i === 1 ? 1 : axis === 1 && i === 4 ? 1 : axis === 2 && i === 9 ? 1 : 0));
    const patch = [...co(0), ...co(1), ...co(2)];
    const dummy = new Array(48).fill(0);
    w.add(114, [3, 1, 1, 1, 0, 2, 0, 1, ...patch, ...dummy, ...dummy, ...dummy]);
    const m = convert(w);
    expect(m.faces).toHaveLength(1);
    const s = m.faces[0].surface;
    expect(s.kind).toBe('nurbs');
    if (s.kind === 'nurbs') for (const [u, v] of [[0, 0], [0.5, 0.25], [2, 1], [1.3, 0.8]]) {
      expect(distance(surfacePoint(s.n, u, v), [u, v, u * v * v])).toBeLessThan(1e-12);
    }
  });

  it('leaves out blanked entities unless every face is blanked', () => {
    const square = (w: IgesWriter, status: string) => squareFace(w, (srf) => w.add(142, [1, srf, 0, w.add(102, [4, ...lines(w, [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]])], { status: '00010000' }), 2], { status: '00010500' }), { status });
    const a = new IgesWriter();
    square(a, '00000000');
    square(a, '01000000');
    expect(convert(a).faces).toHaveLength(1);
    const b = new IgesWriter();
    square(b, '01000000');
    expect(convert(b).faces).toHaveLength(1);
  });

  it('skips a face whose B-splines have weights that are not positive, keeping the others', () => {
    for (const bad of [0, -1]) {
      const w = new IgesWriter();
      squareFace(w, (srf) => w.add(142, [1, srf, 0, w.add(102, [4, ...lines(w, [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]])], { status: '00010000' }), 2], { status: '00010000' }));
      // A side that is a rational quadratic with a middle weight of `bad`.
      squareFace(w, (srf) => {
        const side = w.add(126, [2, 2, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, { real: bad }, 1, 0, 0, 0, 5, -1, 0, 10, 0, 0, 0, 1, 0, 0, 0], { status: '00010000' });
        const rest = lines(w, [[10, 0, 0], [10, 10, 0], [0, 10, 0], [0, 0, 0]]).slice(0, 3);
        return w.add(142, [1, srf, 0, w.add(102, [4, side, ...rest], { status: '00010000' }), 2], { status: '00010000' });
      });
      // A surface with a weight of `bad`.
      const srf = w.add(128, [1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 1, { real: bad }, 1, 1, 0, 0, 0, 10, 0, 0, 0, 10, 0, 10, 10, 0, 0, 1, 0, 1]);
      const m = convert(w);
      expect(m.faces).toHaveLength(1);
      expect(m.skipped).toBe(2);
      expect(m.problems).toEqual([expect.stringMatching(/curve has invalid weights/), expect.stringMatching(new RegExp(`^128#${srf}: .*surface has invalid weights`))]);
    }
  });
});

describe('IGES with the geometry kernel', () => {
  const revolved = (): SkEntity[] => [
    { id: 'p0', t: 'point', x: 2, y: 0 }, { id: 'p1', t: 'point', x: 8, y: 2 }, { id: 'p2', t: 'point', x: 10, y: 10 }, { id: 'p3', t: 'point', x: 4, y: 18 }, { id: 'p4', t: 'point', x: 2, y: 12 },
    { id: 'sp', t: 'spline', pts: ['p0', 'p1', 'p2', 'p3'] }, { id: 'l1', t: 'line', a: 'p3', b: 'p4' }, { id: 'l2', t: 'line', a: 'p4', b: 'p0' },
    { id: 'a1', t: 'point', x: 0, y: -5 }, { id: 'a2', t: 'point', x: 0, y: 25 }, { id: 'ax', t: 'line', a: 'a1', b: 'a2', construction: true },
  ];
  const parts: [string, () => Promise<ModelBuilder>][] = [
    ...EXAMPLES.map((ex) => [ex.name, async () => { const d = ex.make(); return built(d.features); }] as [string, () => Promise<ModelBuilder>]),
    ['a revolved spline profile', () => built([sketch('S1', revolved()), revolve('R1', 'S1', 250)])],
    ['an extruded spline profile', () => built([sketch('S1', revolved().slice(0, 8)), extrude('E1', 'S1', 7)])],
  ];

  for (const [name, make] of parts) {
    it(`exports ${name} and reads it back with the same volume and faces`, async () => {
      const b = await make();
      const body = b.currentShapes().body!;
      const data = b.exportIges(name);
      const file = parseIges(text(data));
      expect(file.global[2]).toBe(`${name.length}H${name}`);
      const r = await importIges(text(data), name);
      expect(r).toMatchObject({ solids: 1, sheets: 0, skipped: 0, faces: subShapes(body, 'face').length });
      const back = await imported(r.step);
      expect(volume(back.shape) / volume(body)).toBeCloseTo(1, 7);
      // Planes, cylinders and the like come back as themselves.
      const want = types(b.currentShapes().faces);
      for (const t of ['plane', 'cylinder', 'cone', 'torus', 'sphere']) if (want.has(t)) expect(types(back.faces)).toContain(t);
    });
  }

  it('writes each boundary twice, in model space and on the surface, and the two agree', async () => {
    const b = await built(EXAMPLES[1].make().features);
    const file = parseIges(text(b.exportIges('Flange')));
    const all = [...file.entities.values()];
    const cos = all.filter((e) => e.type === 142);
    expect(all.filter((e) => e.type === 144)).toHaveLength(subShapes(b.currentShapes().body!, 'face').length);
    // Every boundary has a parameter-space curve, preferred equally (PREF 3).
    expect(cos.every((e) => Number(e.params[2]) > 0 && Number(e.params[4]) === 3)).toBe(true);
    // Rebuilt from the parameter-space curves alone, the faces close into the same solid.
    const only2d = text(b.exportIges('Flange'));
    const m2 = convertIges(parseIges(only2d.replace(/^142,1,(\d+),(\d+),\d+,3;/gm, (all: string, srf: string, pc: string) => `142,1,${srf},${pc},0,1;`.padEnd(all.length))));
    expect(m2.skipped).toBe(0);
    const ref = convertIges(file);
    // Same corner points either way.
    m2.faces.forEach((f, i) => f.loops.forEach((l, j) => l.forEach((c, k) => {
      const want = ref.faces[i].loops[j][k];
      if (want) expect(distance(curveStart(c), curveStart(want))).toBeLessThan(1e-6);
    })));
  });

  it('reads files from another IGES writer: trimmed surfaces in inches, B-rep solids, B-spline lofts and revolved splines', async () => {
    const plate = 6000 - Math.PI * 9 * 10 - 10 * (16 - 4 * Math.PI);
    for (const [file, vol, want] of [
      ['plate-faces-inch.igs', plate, ['plane', 'cylinder']],
      ['plate-brep.igs', plate, ['plane', 'cylinder']],
      ['loft-faces.igs', 4113.199133465324, ['bspline', 'plane']],
      ['revolve-faces.igs', 17961.866781636614, ['revolution', 'plane']],
    ] as const) {
      const r = await importIges(fixture(file), file);
      expect(r, file).toMatchObject({ solids: 1, sheets: 0, skipped: 0 });
      const back = await imported(r.step);
      expect(volume(back.shape) / vol, file).toBeCloseTo(1, 7);
      for (const t of want) expect(types(back.faces), file).toContain(t);
    }
  });

  it('exports an assembly with each component as a named, coloured group', async () => {
    const a = new AssemblyBuilder();
    await a.build([
      { key: 'box', features: [sketch('S1', rect(0, 0, 20, 10)), extrude('E1', 'S1', 10)], blobs: {}, quality: 0 },
      { key: 'pin', features: [sketch('S1', circle(0, 0, 3)), extrude('E1', 'S1', 30)], blobs: {}, quality: 0 },
    ]);
    const item = (part: string, p: [number, number, number], name: string, color: string): AsmSceneItem => ({ part, m: placementMatrix({ p, q: [0, 0, 0, 1] }), name, color });
    a.setScene([item('box', [0, 0, 0], 'bracket<1>', '#ff0000'), item('box', [40, 0, 0], 'bracket<2>', '#ff0000'), item('pin', [0, 0, 20], 'pin<1>', '#0080ff')]);
    const data = a.exportIges('Assy');
    const file = parseIges(text(data));
    const all = [...file.entities.values()];
    const groups = all.filter((e) => e.type === 402 && e.form === 7);
    expect(groups).toHaveLength(3);
    const names = all.filter((e) => e.type === 406 && e.form === 15).map((e) => e.params[1]);
    expect(names).toEqual(['10Hbracket<1>', '10Hbracket<2>', '6Hpin<1>']);
    // Two colours, each a 314 the faces point to.
    const colors = all.filter((e) => e.type === 314);
    expect(colors.map((c) => c.params.map(Number))).toEqual([[100, 0, 0], [0, 50.2, 100]]);
    const faces = all.filter((e) => e.type === 144);
    expect(new Set(faces.map((f) => -f.color))).toEqual(new Set(colors.map((c) => c.de)));
    // Grouped faces are logically dependent, so readers take them once (through their group).
    expect(faces.every((f) => f.subordinate === 2)).toBe(true);
    const r = await importIges(text(data), 'Assy');
    expect(r.solids).toBe(3);
    const read = await readStep(r.step);
    expect(subShapes(read, 'solid').reduce((s, x) => s + volume(x), 0)).toBeCloseTo(4000 + Math.PI * 9 * 30, 4);
  });

  it('exports surface bodies, which read back as surfaces', async () => {
    const sheet: Feature[] = [
      sketch('S2', [{ id: 'q0', t: 'point', x: -5, y: 20 }, { id: 'q1', t: 'point', x: 25, y: 20 }, { id: 'ql', t: 'line', a: 'q0', b: 'q1' }]),
      { ...newSurfaceFeature('surfaceExtrude', 'F1', 'F1', 10), sketch: 'S2', depth: 30 } as Feature,
    ];
    const b = await built([sketch('S1', rect(0, 0, 20, 10)), extrude('E1', 'S1', 10), ...sheet]);
    const r = await importIges(text(b.exportIges('Sheet')), 'Sheet');
    expect(r).toMatchObject({ solids: 1, sheets: 1, faces: 7 });
  });

  it('reads a closed shell inside another as a hollow, not a second solid', async () => {
    const b = await built([sketch('S1', rect(0, 0, 20, 20)), extrude('E1', 'S1', 20)]);
    const outer = b.currentShapes().body!;
    const oc = getOc();
    // A hollow cube: the outer box with a smaller box cut from its middle.
    const inner = new oc.BRepPrimAPI_MakeBox(new oc.gp_Pnt(5, 5, 5), 10, 10, 10);
    const cutter = new oc.BRepAlgoAPI_Cut(outer.wrapped, inner.Shape(), new oc.Message_ProgressRange());
    const hollow = { wrapped: cutter.Shape() } as Sh;
    expect(subShapes(hollow, 'shell')).toHaveLength(2);
    const r = await importIges(text(exportIges([{ shape: hollow }], 'Hollow')), 'Hollow');
    expect(r.solids).toBe(1);
    expect(volume(await readStep(r.step))).toBeCloseTo(8000 - 1000, 6);
    // A cube floating in the hollow is a solid of its own again.
    const core = new oc.BRepPrimAPI_MakeBox(new oc.gp_Pnt(8, 8, 8), 4, 4, 4);
    const both = await importIges(text(exportIges([{ shape: hollow }, { shape: { wrapped: core.Shape() } as Sh }], 'Nested')), 'Nested');
    expect(both.solids).toBe(2);
    const solids = subShapes(await readStep(both.step), 'solid').map(volume).sort((a, b) => a - b);
    expect(solids[0]).toBeCloseTo(64, 6);
    expect(solids[1]).toBeCloseTo(7000, 6);
    inner.delete();
    cutter.delete();
    core.delete();
  });

  it('reads a solid in the notch of another (inside its box, outside its material) as a solid of its own', async () => {
    const u = await built([sketch('S1', polygon([[0, 0], [30, 0], [30, 30], [20, 30], [20, 10], [10, 10], [10, 30], [0, 30]])), extrude('E1', 'S1', 10)]);
    const block = await built([sketch('S1', rect(12, 12, 18, 28)), extrude('E1', 'S1', 10)]);
    const items = [u, block].map((b) => ({ shape: b.currentShapes().body! }));
    const r = await importIges(text(exportIges(items, 'Notch')), 'Notch');
    expect(r.solids).toBe(2);
    const solids = subShapes(await readStep(r.step), 'solid').map(volume).sort((a, b) => a - b);
    expect(solids[0]).toBeCloseTo(6 * 16 * 10, 6);
    expect(solids[1]).toBeCloseTo((900 - 200) * 10, 6);
  });

  it('keeps the trimmed part of a B-spline surface read as a torus, whichever way its normal points', async () => {
    // A band round the inside of a torus (R 40, r 30), half a turn: the trimmed
    // part of a closed surface, whose other side is a valid face too.
    const [R, r, t0, t1] = [40, 30, Math.PI - 0.4, Math.PI + 0.4];
    const band = revolveCurve(arcCurve([R, 0, 0], [r, 0, 0], [0, 0, r], t0, t1), [0, 0, 0], [0, 0, 1], 0, Math.PI);
    const want = Math.PI * r * (R * (t1 - t0) + r * (Math.sin(t1) - Math.sin(t0)));
    // Transposed, the same band has its normal the other way.
    for (const s of [band, transposeSurface(band)]) {
      const [u0, u1, v0, v1] = surfaceDomain(s);
      // The boundary runs counterclockwise in (u, v), as IGES has it.
      const model = [isoCurve(s, 'u', v0), isoCurve(s, 'v', u1), reverseCurve(isoCurve(s, 'u', v1)), reverseCurve(isoCurve(s, 'v', u0))].map((curve) => ({ curve }));
      const file = writeIges([{ faces: [{ surface: s, loops: [{ model, param: null }] }] }], { name: 'Band', fileName: 'band.igs', resolution: 1e-6 });
      expect(convertIges(parseIges(file)).faces[0].surface.kind).toBe('torus');
      const read = await readStep((await importIges(file, 'Band')).step);
      const oc = getOc();
      const p = new oc.GProp_GProps();
      oc.BRepGProp.SurfaceProperties(read.wrapped, p, 1e-9, false);
      expect(p.Mass() / want).toBeCloseTo(1, 6);
      p.delete();
    }
  });

  it('reads a part a fraction of a millimetre across with all its faces, whatever resolution its file gives', async () => {
    // The example bracket at a thousandth of its size (60 micrometres long).
    const b = await built(EXAMPLES[0].make().features);
    const oc = getOc();
    const trsf = new oc.gp_Trsf();
    trsf.SetScale(new oc.gp_Pnt(0, 0, 0), 0.001);
    const small = { wrapped: new oc.BRepBuilderAPI_Transform(b.currentShapes().body!.wrapped, trsf, true, false).Shape() } as Sh;
    // A resolution of half a micrometre: about the size of its smaller edges.
    const file = text(exportIges([{ shape: small }], 'Small')).replace(',0.000001,', ',0.000500,');
    expect(parseIges(file).resolution).toBe(5e-4);
    const r = await importIges(file, 'Small');
    expect(r).toMatchObject({ solids: 1, sheets: 0, faces: subShapes(small, 'face').length });
    expect(volume(await readStep(r.step)) / volume(small)).toBeCloseTo(1, 6);
    trsf.delete();
  });

  it('leaves out faces with no area rather than reading them as surfaces or solids of their own', async () => {
    // Shelling a smooth loft outwards leaves four sliver faces of no area where the rounds meet the top.
    const b = await built([
      sketch('A', rect(-10, -10, 10, 10)),
      { id: 'P1', name: 'P1', type: 'plane', ref: { kind: 'base', plane: 'front' }, offset: 20, flip: false },
      sketch('B', circle(0, 0, 5), { kind: 'feature', id: 'P1' }),
      { id: 'L', name: 'L', type: 'loft', profiles: ['A', 'B'], cut: false, ruled: false },
      { id: 'SH', name: 'SH', type: 'shell', faces: [], thickness: 1, outward: true },
    ]);
    const body = b.currentShapes().body!;
    const r = await importIges(text(b.exportIges('Shelled')), 'Shelled');
    expect(r).toMatchObject({ solids: 1, sheets: 0, faces: subShapes(body, 'face').length - 4 });
    expect(volume(await readStep(r.step)) / volume(body)).toBeCloseTo(1, 4);
  }, 60_000);

  it('says what is wrong with a file it cannot import', async () => {
    await expect(importIges('not an IGES file', 'x')).rejects.toThrow(/not an IGES file/);
    const w = new IgesWriter();
    w.add(110, [0, 0, 0, 1, 1, 1]);
    await expect(importIges(w.toString({ name: 'x', fileName: 'x.igs', resolution: 1e-6 }), 'x')).rejects.toThrow(/only curves or points/);
    const empty = new ModelBuilder();
    expect(() => empty.exportIges('x')).toThrow(/no geometry/);
  });

  it('writes the same file twice for the same part and date', async () => {
    const b = await built([sketch('S1', rect(0, 0, 10, 10)), extrude('E1', 'S1', 5)]);
    const date = new Date(Date.UTC(2026, 10, 30));
    const body = b.currentShapes().body!;
    expect(text(exportIges([{ shape: body }], 'A', { date }))).toBe(text(exportIges([{ shape: body }], 'A', { date })));
    // writeIges directly: a face without loops is left out rather than written unbounded.
    expect(writeIges([{ faces: [] }], { name: 'e', fileName: 'e.igs', resolution: 1e-6, date })).toContain('T0000001');
  });
});
