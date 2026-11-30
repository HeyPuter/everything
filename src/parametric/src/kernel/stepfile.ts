// Reading and writing STEP text with the geometry kernel's translators.

import { FeatureError } from './errors';
import { type Sh, getOc, isEmpty, wrap } from './occ';

/** A STEP file of a shape (millimetres); its product is named `name`. */
export function writeStepShape(shape: Sh, name?: string): Uint8Array {
  const oc = getOc();
  const writer = new oc.STEPControl_Writer();
  oc.Interface_Static.SetIVal('write.step.schema', 5);
  oc.Interface_Static.SetCVal('write.step.unit', 'MM');
  const progress = new oc.Message_ProgressRange();
  try {
    writer.Transfer(shape.wrapped, oc.STEPControl_StepModelType.STEPControl_AsIs, true, progress);
    const done = writer.Write('/export.step');
    if (done !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) throw new FeatureError('STEP export failed');
    const data: Uint8Array = oc.FS.readFile('/export.step');
    oc.FS.unlink('/export.step');
    return name ? namedStep(data, name) : data;
  } finally {
    writer.delete();
    progress.delete();
  }
}

/**
 * The writer names the product (and the file) after itself ("Open CASCADE
 * STEP translator 8.0 1"), which other CAD systems then show as the part's
 * name. Only the header and the product entity carry these strings.
 */
function namedStep(data: Uint8Array, name: string): Uint8Array {
  const text = new TextDecoder().decode(data);
  const value = stepString(name);
  const named = text
    .replace(/'Open CASCADE STEP translator [^']*'/g, () => value)
    .replace(/FILE_NAME\('Open CASCADE Shape Model',('[^']*'),\('Author'\)/, (_m, time: string) => `FILE_NAME(${value},${time},('')`);
  return new TextEncoder().encode(named);
}

/** A STEP string literal: quotes and backslashes doubled, other than printable ASCII as \X2\ (UTF-16) hex. */
export function stepString(s: string): string {
  let out = '';
  let wide = '';
  const flush = () => { if (wide) { out += `\\X2\\${wide}\\X0\\`; wide = ''; } };
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c <= 0x7e) {
      flush();
      out += c === 0x27 ? "''" : c === 0x5c ? '\\\\' : s[i];
    } else if (c >= 0x20) wide += c.toString(16).toUpperCase().padStart(4, '0');
  }
  flush();
  return `'${out}'`;
}

/** The shape in STEP text. */
export async function readStep(text: string): Promise<Sh> {
  const oc = getOc();
  const name = `/import-${Date.now()}.step`;
  oc.FS.writeFile(name, text);
  const reader = new oc.STEPControl_Reader();
  const progress = new oc.Message_ProgressRange();
  try {
    if (reader.ReadFile(name) !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) throw new FeatureError('The STEP file could not be read');
    reader.TransferRoots(progress);
    const shape = wrap(reader.OneShape());
    if (isEmpty(shape)) throw new FeatureError('The STEP file contains no geometry');
    return shape;
  } finally {
    reader.delete();
    progress.delete();
    try { oc.FS.unlink(name); } catch { /* already removed */ }
  }
}
