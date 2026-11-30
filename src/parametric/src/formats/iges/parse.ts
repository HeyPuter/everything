// Reads the sections of an IGES file (ASCII fixed format): the global
// parameters, the directory entries and each entity's parameters.

export class IgesError extends Error {}

export interface IgesEntity {
  /** Directory entry pointer (its odd line number in the D section). */
  de: number;
  type: number;
  form: number;
  /** Pointer to a 124 transformation, or 0. */
  transform: number;
  /** A colour number (1-8), a negative pointer to a 314 colour, or 0. */
  color: number;
  blank: boolean;
  /** 0 independent, 1 physically dependent, 2 logically dependent, 3 both. */
  subordinate: number;
  /** 0 geometry, 1 annotation, 2 definition, 3 other, 4 logical, 5 2D parametric, 6 construction. */
  use: number;
  label: string;
  /** The parameters after the entity type, as raw tokens. */
  readonly params: string[];
}

export interface IgesFile {
  global: string[];
  entities: Map<number, IgesEntity>;
  /** Millimetres per model unit. */
  unit: number;
  /** The file's resolution (smallest distinguishable distance), in model units. */
  resolution: number;
}

/** Splits a free-format record into tokens (Hollerith strings kept whole). */
export function tokenize(text: string, pd = ',', rd = ';'): string[] {
  const out: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && text[i] === ' ') i++;
    // A Hollerith string: digits, 'H', then that many characters.
    const m = /^(\d+)H/.exec(text.slice(i, i + 12));
    if (m) {
      const len = Number(m[1]);
      const start = i + m[0].length;
      out.push(`${m[0]}${text.slice(start, start + len)}`);
      i = start + len;
      while (i < n && text[i] === ' ') i++;
      if (text[i] === rd) return out;
      if (text[i] === pd) i++;
      continue;
    }
    let j = i;
    while (j < n && text[j] !== pd && text[j] !== rd) j++;
    out.push(text.slice(i, j).trim());
    if (j >= n || text[j] === rd) return out;
    i = j + 1;
  }
  return out;
}

export function holleriths(tok: string | undefined): string {
  const m = /^(\d+)H([\s\S]*)$/.exec(tok ?? '');
  return m ? m[2].slice(0, Number(m[1])) : '';
}

export function num(tok: string | undefined, fallback = 0): number {
  if (tok == null) return fallback;
  const t = tok.trim();
  if (!t) return fallback;
  const v = Number(t.replace(/[dD]/, 'E'));
  return Number.isFinite(v) ? v : fallback;
}

export function int(tok: string | undefined, fallback = 0): number {
  return Math.trunc(num(tok, fallback));
}

const UNITS: Record<number, number> = { 1: 25.4, 2: 1, 4: 304.8, 5: 1609344, 6: 1000, 7: 1e6, 8: 0.0254, 9: 0.001, 10: 10, 11: 2.54e-5 };
const UNIT_NAMES: Record<string, number> = { IN: 25.4, INCH: 25.4, MM: 1, FT: 304.8, MI: 1609344, M: 1000, KM: 1e6, MIL: 0.0254, UM: 0.001, MICRON: 0.001, CM: 10, UIN: 2.54e-5 };

export function parseIges(text: string): IgesFile {
  if (/^\x00|\x00/.test(text.slice(0, 200))) throw new IgesError('This is a binary IGES file, which Parametric cannot read. Save it as ASCII IGES.');
  const lines = text.split(/\r\n|\r|\n/);
  const sections: Record<string, string[]> = { S: [], G: [], D: [], P: [], T: [], C: [] };
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const line = raw.length < 80 ? raw.padEnd(80) : raw;
    const s = line[72];
    if (s in sections) sections[s].push(line);
  }
  if (sections.C.length || (!sections.D.length && /^.{72}C/m.test(text))) throw new IgesError('This is a compressed IGES file, which Parametric cannot read. Save it as uncompressed IGES.');
  if (!sections.D.length || !sections.P.length) throw new IgesError('This is not an IGES file, or it has no entities.');

  // Global section: the delimiters come first.
  const gtext = sections.G.map((l) => l.slice(0, 72)).join('');
  // The first two parameters name them ("1H," and "1H;"), or are empty for the defaults.
  let pd = ',', rd = ';';
  let i = gtext.search(/\S/);
  if (i < 0) i = 0;
  if (gtext.startsWith('1H', i)) { pd = gtext[i + 2]; i += 3; }
  while (gtext[i] === ' ') i++;
  if (gtext[i] === pd) i++;
  while (gtext[i] === ' ') i++;
  if (gtext.startsWith('1H', i)) rd = gtext[i + 2];
  const global = tokenize(gtext, pd, rd);

  const entities = new Map<number, IgesEntity>();
  const P = sections.P;
  const field = (l: string, k: number) => l.slice(k * 8, k * 8 + 8);
  for (let i = 0; i + 1 < sections.D.length; i += 2) {
    const a = sections.D[i], b = sections.D[i + 1];
    const de = i + 1;
    const type = int(field(a, 0));
    const ptr = int(field(a, 1));
    const status = field(a, 8).replace(/ /g, '0').padStart(8, '0');
    const count = int(field(b, 3));
    const form = int(field(b, 4));
    // Parameters are split into tokens when first read (large files have many unused entities).
    let cache: string[] | null = null;
    const params = () => {
      if (!cache) cache = ptr > 0 && count > 0 ? tokenize(P.slice(ptr - 1, ptr - 1 + count).map((l) => l.slice(0, 64)).join(''), pd, rd).slice(1) : [];
      return cache;
    };
    entities.set(de, {
      de, type, form,
      transform: int(field(a, 6)),
      color: int(field(b, 2)),
      blank: status.slice(0, 2) === '01',
      subordinate: int(status.slice(2, 4)),
      use: int(status.slice(4, 6)),
      label: field(b, 7).trim(),
      get params() { return params(); },
    });
  }
  const unitFlag = int(global[13], 2);
  const unitName = holleriths(global[14]).trim().toUpperCase();
  const unit = UNITS[unitFlag] ?? UNIT_NAMES[unitName] ?? 1;
  const resolution = num(global[18], 0);
  return { global, entities, unit, resolution };
}
