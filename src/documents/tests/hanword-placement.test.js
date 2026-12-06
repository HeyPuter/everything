import { describe, it, expect, beforeAll } from 'vitest';
import { JSDOM } from 'jsdom';
import { unzipSync, strFromU8 } from 'fflate';
import { parseHwpx } from '../src/lib/hwp/hwpx.js';
import { modelToDocx } from '../src/lib/hwp/docx.js';
import { hwpx } from './helpers/hwp-fixtures.js';

beforeAll(() => { globalThis.DOMParser = new JSDOM('').window.DOMParser; });
const EMU = 127;
const documentOf = (sections) => new DOMParser().parseFromString(strFromU8(unzipSync(modelToDocx(parseHwpx(hwpx({ sections }))))['word/document.xml']), 'application/xml');
const elements = (node, name) => [...node.getElementsByTagNameNS('*', name)];
/** Each anchored drawing's horizontal and vertical position: its frame and either an alignment or an offset in Hanword units. */
const positions = (doc) => elements(doc, 'anchor').map((anchor) => ['positionH', 'positionV'].map((name) => {
  const pos = elements(anchor, name)[0], align = elements(pos, 'align')[0], offset = elements(pos, 'posOffset')[0];
  return `${pos.getAttribute('relativeFrom')}:${align ? align.textContent : Number(offset.textContent) / EMU}`;
}));
// A4 with 30 mm side margins, and 20 mm + 15 mm above and below the text: a text area of 42520 by 64348.
const SECTION = '<hp:secPr><hp:pagePr width="59528" height="84188"><hp:margin left="8504" right="8504" top="5670" bottom="4250" header="4250" footer="5670"/></hp:pagePr></hp:secPr>';
const rect = (pos, wrap = 'IN_FRONT_OF_TEXT') => `<hp:rect textWrap="${wrap}"><hp:sz width="6000" height="4000"/><hp:pos treatAsChar="0" ${pos}/><hp:lineShape width="100" color="#000000"/></hp:rect>`;
const body = (...content) => [`<hp:p><hp:run>${SECTION}${content.join('')}<hp:t>Body</hp:t></hp:run></hp:p>`];

describe('Hanword object placement', () => {
  // Hancom's render of an object "5000 from the right, 6500 from the bottom" of the page area ends 5000 units before
  // the right margin and 6500 above the bottom one; a centered object's offset moves it from the centered place.
  // Both were written as offsets from the left and top edges.
  it('measures the offset of a right- or bottom-aligned object in from that edge', () => {
    const doc = documentOf(body(rect('horzRelTo="PAGE" horzAlign="RIGHT" horzOffset="5000" vertRelTo="PAGE" vertAlign="BOTTOM" vertOffset="6500"')));
    expect(positions(doc)).toEqual([[`margin:${42520 - 6000 - 5000}`, `margin:${64348 - 4000 - 6500}`]]);
  });
  it('measures the offset of a centered object from the centered place', () => {
    const doc = documentOf(body(rect('horzRelTo="PAPER" horzAlign="CENTER" horzOffset="7000" vertRelTo="PAPER" vertAlign="CENTER" vertOffset="-3000"')));
    expect(positions(doc)).toEqual([[`page:${(59528 - 6000) / 2 + 7000}`, `page:${(84188 - 4000) / 2 - 3000}`]]);
  });
  it('places a centered object in its column from the column width', () => {
    const doc = documentOf(body(rect('horzRelTo="COLUMN" horzAlign="CENTER" horzOffset="7000" vertRelTo="PARA" vertAlign="TOP" vertOffset="8000"')));
    expect(positions(doc)).toEqual([[`column:${(42520 - 6000) / 2 + 7000}`, 'paragraph:8000']]);
  });
  it('keeps plain alignment for an aligned object without an offset', () => {
    const doc = documentOf(body(rect('horzRelTo="PAGE" horzAlign="RIGHT" vertRelTo="PAPER" vertAlign="BOTTOM"'), rect('horzRelTo="COLUMN" horzAlign="CENTER" vertRelTo="PARA"')));
    expect(positions(doc)).toEqual([['margin:right', 'page:bottom'], ['column:center', 'paragraph:0']]);
  });
  it('measures a paragraph-relative offset from the paragraph top whatever its alignment says', () => {
    const doc = documentOf(body(rect('horzRelTo="COLUMN" vertRelTo="PARA" vertAlign="BOTTOM" vertOffset="1200"'), rect('horzRelTo="COLUMN" vertRelTo="PARA" vertAlign="CENTER"')));
    expect(positions(doc)).toEqual([['column:0', 'paragraph:1200'], ['column:0', 'paragraph:0']]);
  });
  it('takes a table cell as the column of an object aligned in it', () => {
    const cell = `<hp:tbl rowCnt="1" colCnt="1"><hp:inMargin left="500" right="500" top="100" bottom="100"/><hp:tr><hp:tc><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="20000" height="9000"/><hp:subList><hp:p><hp:run>${rect('horzRelTo="COLUMN" horzAlign="RIGHT" horzOffset="1000" vertRelTo="PARA"')}</hp:run></hp:p></hp:subList></hp:tc></hp:tr></hp:tbl>`;
    const doc = documentOf(body(cell));
    expect(positions(doc)).toEqual([[`column:${20000 - 500 - 500 - 6000 - 1000}`, 'paragraph:0']]);
  });
  it('keeps a page-wide band beside a top-and-bottom object offset from the right margin', () => {
    const doc = documentOf(body(rect('horzRelTo="PAGE" horzAlign="RIGHT" horzOffset="5000" vertRelTo="PAGE" vertOffset="2000"', 'TOP_AND_BOTTOM')));
    const anchor = elements(doc, 'anchor')[0];
    // Text has no room on either side: the distances reach the edges of the text column from the object's place.
    expect([anchor.getAttribute('distL'), anchor.getAttribute('distR')].map((n) => Number(n) / EMU)).toEqual([42520 - 6000 - 5000, 5000]);
    expect(positions(doc)).toEqual([[`margin:${42520 - 6000 - 5000}`, 'margin:2000']]);
  });
});
