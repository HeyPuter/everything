// Writes IGES 5.3 files: trimmed NURBS surfaces (144 over 128) bounded by
// curves on the surface (142) that carry both the model-space edge curves
// (110 lines and 126 B-splines) and the same boundary in the surface's
// parameter space. Bodies of an assembly become named, coloured groups (402).

import { type NurbsCurve, type NurbsSurface, type Pt, curveDomain, distance, simplifyCurve, simplifySurface, surfaceDomain } from './nurbs';

/** A model-space boundary piece: a straight segment or a curve. */
export type EdgeCurve = { line: [Pt, Pt] } | { curve: NurbsCurve };

export interface IgesLoop {
  /** Model-space pieces in order, head to tail. */
  model: EdgeCurve[];
  /** The same loop in the surface's (u, v) space, or null to leave it to the reader. */
  param: NurbsCurve[] | null;
}

export interface IgesFace {
  surface: NurbsSurface;
  /** The outer loop first, then holes. */
  loops: IgesLoop[];
}

export interface IgesBody {
  name?: string;
  /** RGB in 0..1. */
  color?: [number, number, number];
  faces: IgesFace[];
}

export interface IgesWriteOptions {
  /** The model's name, written as the sending product's name. */
  name: string;
  fileName: string;
  /** Distances closer than this are the same point (millimetres). */
  resolution: number;
  date?: Date;
  /** Put each body in a named group (for assemblies). */
  groups?: boolean;
}

// ---------- formatting ----------

/** An IGES real: always with a decimal point, shortest round-trip digits. */
export function igesReal(x: number): string {
  if (!Number.isFinite(x) || x === 0) return '0.';
  let s = String(x);
  if (s.includes('e')) {
    const [m, e] = s.split('e');
    s = `${m.includes('.') ? m : `${m}.`}E${e.replace('+', '')}`;
  } else if (!s.includes('.')) s += '.';
  return s;
}

/** IGES text is 7-bit: accents are dropped and anything else becomes '_'. */
export function asciiOnly(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '_');
}

export const hollerith = (s: string) => {
  const a = asciiOnly(s);
  return `${a.length}H${a}`;
};

type Param = number | string | { real: number };

const fmt = (p: Param): string => (typeof p === 'number' ? (Number.isInteger(p) ? String(p) : igesReal(p)) : typeof p === 'string' ? p : igesReal(p.real));
const R = (x: number): Param => ({ real: x });

const pad = (s: string | number, w: number) => String(s).padStart(w, ' ');
const seq = (letter: string, n: number) => `${letter}${String(n).padStart(7, '0')}`;

interface Entry {
  type: number;
  form: number;
  params: Param[];
  status: string;
  color: number;
  label: string;
}

/** Collects entities and writes the five sections of an IGES file. */
export class IgesWriter {
  private entries: Entry[] = [];
  private maxCoord = 0;

  /** Adds an entity; returns its directory entry pointer. */
  add(type: number, params: Param[], opts: { form?: number; status?: string; color?: number; label?: string } = {}): number {
    this.entries.push({ type, form: opts.form ?? 0, params, status: opts.status ?? '00000000', color: opts.color ?? 0, label: opts.label ?? '' });
    return this.entries.length * 2 - 1;
  }

  /** Sets one entity's status (after it is known to be grouped). */
  setStatus(de: number, status: string) {
    this.entries[(de - 1) / 2].status = status;
  }

  note(p: Pt) {
    for (const x of p) this.maxCoord = Math.max(this.maxCoord, Math.abs(x));
  }

  toString(o: IgesWriteOptions): string {
    const lines: string[] = [];
    // Start section.
    const start = ['Parametric IGES export: trimmed NURBS surfaces.'];
    start.forEach((s, i) => lines.push(`${asciiOnly(s).slice(0, 72).padEnd(72)}${seq('S', i + 1)}`));
    // Global section.
    const d = o.date ?? new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}.${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
    const global: Param[] = [
      '1H,', '1H;', hollerith(o.name), hollerith(o.fileName), hollerith('Parametric'), hollerith('Parametric IGES 1.0'),
      32, 308, 15, 308, 15, hollerith(o.name), R(1), 2, hollerith('MM'), 1, R(0.01), hollerith(stamp),
      R(o.resolution), R(this.maxCoord || 1), '', '', 11, 0, hollerith(stamp),
    ];
    const g = this.pack(global, 72);
    g.forEach((s, i) => lines.push(`${s.padEnd(72)}${seq('G', i + 1)}`));
    // Parameter data first, to know each entity's pointer and line count.
    const pd: string[] = [];
    const ptr: number[] = [], count: number[] = [];
    this.entries.forEach((e, i) => {
      const de = i * 2 + 1;
      const body = this.pack([e.type, ...e.params], 64);
      ptr.push(pd.length + 1);
      count.push(body.length);
      for (const s of body) pd.push(`${s.padEnd(64)} ${String(de).padStart(7, '0')}${seq('P', pd.length + 1)}`);
    });
    const dir: string[] = [];
    this.entries.forEach((e, i) => {
      const n = i * 2 + 1;
      dir.push(`${pad(e.type, 8)}${pad(ptr[i], 8)}${pad(0, 8)}${pad(0, 8)}${pad(0, 8)}${pad(0, 8)}${pad(0, 8)}${pad(0, 8)}${e.status}${seq('D', n)}`);
      dir.push(`${pad(e.type, 8)}${pad(0, 8)}${pad(e.color, 8)}${pad(count[i], 8)}${pad(e.form, 8)}${' '.repeat(16)}${pad(asciiOnly(e.label).slice(0, 8), 8)}${pad(0, 8)}${seq('D', n + 1)}`);
    });
    lines.push(...dir, ...pd);
    lines.push(`${seq('S', start.length)}${seq('G', g.length)}${seq('D', dir.length)}${seq('P', pd.length)}`.padEnd(72) + seq('T', 1));
    return lines.join('\n') + '\n';
  }

  /**
   * Splits a record into lines of at most `width` characters. Parameters are
   * never split across lines, except strings longer than a line.
   */
  private pack(params: Param[], width: number): string[] {
    const out: string[] = [];
    let cur = '';
    params.forEach((p, i) => {
      let tok = fmt(p) + (i === params.length - 1 ? ';' : ',');
      if (cur.length + tok.length <= width) { cur += tok; return; }
      if (cur) out.push(cur);
      cur = '';
      while (tok.length > width) { out.push(tok.slice(0, width)); tok = tok.slice(width); }
      cur = tok;
    });
    if (cur) out.push(cur);
    return out;
  }
}

// ---------- entities ----------

const DEP = '00010000'; // physically dependent geometry
const DEP_PARAM = '00010500'; // physically dependent, in a parameter space

function closedCurve(c: NurbsCurve): boolean {
  const [a, b] = curveDomain(c);
  const p0 = c.poles[0], p1 = c.poles[c.poles.length - 1];
  return a < b && distance(p0, p1) < 1e-9 * (1 + Math.abs(p0[0]) + Math.abs(p0[1]));
}

/** 126: a rational B-spline curve; 2D curves are written in the z = 0 plane. */
function bsplineCurve(w: IgesWriter, curve: NurbsCurve, status: string): number {
  const c = simplifyCurve(curve);
  const n = c.poles.length, p = c.degree;
  const planar = c.poles[0].length === 2;
  const params: Param[] = [n - 1, p, planar ? 1 : 0, closedCurve(c) ? 1 : 0, c.weights ? 0 : 1, 0];
  for (const k of c.knots) params.push(R(k));
  for (let i = 0; i < n; i++) params.push(R(c.weights ? c.weights[i] : 1));
  for (const q of c.poles) {
    if (!planar) w.note(q);
    params.push(R(q[0]), R(q[1]), R(planar ? 0 : q[2]));
  }
  const [t0, t1] = curveDomain(c);
  params.push(R(t0), R(t1), R(0), R(0), R(planar ? 1 : 0));
  return w.add(126, params, { status });
}

function lineEntity(w: IgesWriter, a: Pt, b: Pt): number {
  w.note(a);
  w.note(b);
  return w.add(110, [R(a[0]), R(a[1]), R(a[2]), R(b[0]), R(b[1]), R(b[2])], { status: DEP });
}

/** 128: a rational B-spline surface. */
function bsplineSurface(w: IgesWriter, surface: NurbsSurface): number {
  const s = simplifySurface(surface);
  const nu = s.poles.length, nv = s.poles[0].length;
  const closedU = s.poles[0].every((p, j) => distance(p, s.poles[nu - 1][j]) < 1e-9);
  const closedV = s.poles.every((row) => distance(row[0], row[nv - 1]) < 1e-9);
  const params: Param[] = [nu - 1, nv - 1, s.degU, s.degV, closedU ? 1 : 0, closedV ? 1 : 0, s.weights ? 0 : 1, 0, 0];
  for (const k of s.knotsU) params.push(R(k));
  for (const k of s.knotsV) params.push(R(k));
  // Weights and poles with U varying fastest.
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) params.push(R(s.weights ? s.weights[i][j] : 1));
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const q = s.poles[i][j];
      w.note(q);
      params.push(R(q[0]), R(q[1]), R(q[2]));
    }
  }
  const [u0, u1, v0, v1] = surfaceDomain(s);
  params.push(R(u0), R(u1), R(v0), R(v1));
  return w.add(128, params, { status: DEP });
}

/** One curve, or a 102 composite of several. */
function composite(w: IgesWriter, des: number[], status: string): number {
  return des.length === 1 ? des[0] : w.add(102, [des.length, ...des], { status });
}

function trimmedFace(w: IgesWriter, f: IgesFace, status: string, color: number): number {
  const srf = bsplineSurface(w, f.surface);
  const bounds = f.loops.map((loop) => {
    const model = composite(w, loop.model.map((e) => ('line' in e ? lineEntity(w, e.line[0], e.line[1]) : bsplineCurve(w, e.curve, DEP))), DEP);
    const param = loop.param?.length ? composite(w, loop.param.map((c) => bsplineCurve(w, c, DEP_PARAM)), DEP_PARAM) : 0;
    // Created by projection (1); both representations are equally good (3), else the model curve (2).
    return w.add(142, [1, srf, param, model, param ? 3 : 2], { status: DEP_PARAM });
  });
  return w.add(144, [srf, 1, bounds.length - 1, bounds[0], ...bounds.slice(1)], { status, color });
}

/** The IGES text of bodies made of trimmed faces. */
export function writeIges(bodies: IgesBody[], o: IgesWriteOptions): string {
  const w = new IgesWriter();
  const colors = new Map<string, number>();
  const colorOf = (rgb?: [number, number, number]) => {
    if (!rgb) return 0;
    const key = rgb.map((x) => Math.round(x * 1000)).join(',');
    let de = colors.get(key);
    if (!de) {
      de = w.add(314, rgb.map((x) => R(Math.round(Math.min(1, Math.max(0, x)) * 10000) / 100)), { status: '00000200' });
      colors.set(key, de);
    }
    return -de;
  };
  for (const b of bodies) {
    if (!b.faces.length) continue;
    const color = colorOf(b.color);
    const faces = b.faces.filter((f) => f.loops.length && f.loops[0].model.length).map((f) => trimmedFace(w, f, o.groups ? '00020000' : '00000000', color));
    if (o.groups && faces.length) {
      const props: Param[] = [];
      if (b.name) props.push(0, 1, w.add(406, [1, hollerith(b.name)], { form: 15, status: '00010000' }));
      w.add(402, [faces.length, ...faces, ...props], { form: 7, color, label: b.name ?? '' });
    }
  }
  return w.toString(o);
}

