import { describe, it, expect, beforeAll } from 'vitest';
import { JSDOM } from 'jsdom';
import { unzipSync, strFromU8 } from 'fflate';
import { convertHanword } from '../src/lib/hwp/index.js';
import { hwpx } from './helpers/hwp-fixtures.js';

// A converted Hanword file is meant to be an editable copy. The editor opens a DOCX outside its editing subset
// as a read-only preview, so each case here converts a document and opens the result with the editor's reader.
beforeAll(() => {
  const { window } = new JSDOM('');
  globalThis.DOMParser = window.DOMParser;
  globalThis.XMLSerializer ??= window.XMLSerializer;
});
const file = (bytes, name = '문서.hwpx') => new File([bytes], name);
async function converted(bytes, name) {
  const { DocxPackage } = await import('../src/engine/docx.js');
  const { blob, warnings } = await convertHanword(file(bytes, name));
  const docx = new Uint8Array(await blob.arrayBuffer());
  const pkg = await DocxPackage.open(docx, { bestEffort: true });
  return { pkg, warnings, xml: (part = 'word/document.xml') => strFromU8(unzipSync(docx)[part]) };
}
function expectEditable(pkg) {
  expect(pkg.previewIssues || []).toEqual([]);
  expect(pkg.readOnly).toBeFalsy();
}
const rect = (wrap, pos, extra = '') => `<hp:rect textWrap="${wrap}"><hp:sz width="7200" height="3600"/><hp:pos treatAsChar="0" ${pos}/><hp:lineShape width="100" color="#000000"/>${extra}</hp:rect>`;
const body = (...content) => hwpx({ sections: [`<hp:p><hp:run>${content.join('')}<hp:t>Body text</hp:t></hp:run></hp:p>`] });

describe('converted Hanword drawings open for editing', () => {
  // flowWithText ("keep within the page area") was written as layoutInCell off: the editor takes that only on an
  // object text does not wrap around, so a wrapped one made the whole document a read-only preview.
  it.each([
    ['top-and-bottom wrapping against the paragraph', rect('TOP_AND_BOTTOM', 'horzRelTo="COLUMN" vertRelTo="PARA" flowWithText="0"')],
    ['top-and-bottom wrapping against the page', rect('TOP_AND_BOTTOM', 'horzRelTo="PAPER" horzAlign="CENTER" vertRelTo="PAPER" vertOffset="5669" flowWithText="0"')],
    ['square wrapping', rect('SQUARE', 'horzRelTo="COLUMN" vertRelTo="PARA" horzOffset="1000" vertOffset="1000" flowWithText="0"')],
    ['no wrapping', rect('IN_FRONT_OF_TEXT', 'horzRelTo="PAPER" vertRelTo="PARA" horzOffset="1000" vertOffset="1000" flowWithText="0"')],
  ])('opens an object not kept within the page area: %s', async (_, shape) => {
    const { pkg, xml } = await converted(body(shape));
    expectEditable(pkg);
    expect(xml()).toContain('layoutInCell="1"');
  });
  // The editor reads left, center and right alignment only: inside and outside (the binding side and the outer side)
  // made the document a read-only preview. They are left and right on a right-hand page.
  it.each([
    ['INSIDE', 'left', 0], ['OUTSIDE', 'right', 0], ['INSIDE', null, 3000], ['OUTSIDE', null, 3000],
  ])('opens an object aligned to the %s of the page', async (align, expected, offset) => {
    const { pkg, xml, warnings } = await converted(body(rect('TOP_AND_BOTTOM', `horzRelTo="PAGE" horzAlign="${align}" horzOffset="${offset}" vertRelTo="PAGE" vertOffset="2000"`)));
    expectEditable(pkg);
    const position = /<wp:positionH relativeFrom="margin">(.*?)<\/wp:positionH>/.exec(xml())[1];
    // The default page leaves 42520 units between its margins; the object is 7200 wide.
    if (expected === 'right') expect(position).toBe('<wp:align>right</wp:align>');
    else expect(position).toBe(`<wp:posOffset>${(align === 'INSIDE' ? offset : 42520 - 7200 - offset) * 127}</wp:posOffset>`);
    expect(warnings).toContain('Objects aligned to the inside or outside of the page are placed at its left or right.');
  });
});
