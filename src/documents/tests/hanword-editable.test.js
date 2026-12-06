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

describe('converted Hanword text opens for editing', () => {
  // Hanword's spacing is a share of the font size, up to half of it. A Hangul syllable has that to spare; a period,
  // an "i" or a space does not, and one glyph drawn before the one in front of it made the editor refuse the document.
  const condensed = (spacing, ratio, text) => hwpx({
    header: `<hh:charPr id="0" height="1100" textColor="#000000"><hh:ratio hangul="${ratio}" latin="${ratio}"/><hh:spacing hangul="${spacing}" latin="${spacing}"/></hh:charPr><hh:paraPr id="0"><hh:align horizontal="LEFT"/></hh:paraPr><hh:style id="0" name="본문" paraPrIDRef="0" charPrIDRef="0"/>`,
    sections: [`<hp:p paraPrIDRef="0" styleIDRef="0"><hp:run charPrIDRef="0"><hp:t>${text}</hp:t></hp:run></hp:p>`],
  });
  const runs = (xml) => [...xml.matchAll(/<w:r><w:rPr>(.*?)<\/w:rPr><w:t [^>]*>(.*?)<\/w:t><\/w:r>/g)].map(([, properties, text]) => [text, Number(/<w:spacing w:val="(-?\d+)"/.exec(properties)[1])]);
  it('eases very tight spacing for narrow characters only', async () => {
    const { pkg, xml, warnings } = await converted(condensed(-28, 95, '재난 안전, 2015년 i.e. |상황|'));
    expectEditable(pkg);
    // -28% of 11 pt is -62 twentieths of a point. At 95% width a space, a thin letter or small punctuation takes 0.2
    // of the size (-42) and a bar 0.15 (-31); digits and other letters take 0.3 (-63), more than is asked.
    expect(runs(xml())).toEqual([['재난', -62], [' ', -42], ['안전', -62], [', ', -42], ['2015년', -62], [' i.', -42], ['e', -62], ['. ', -42], ['|', -31], ['상황', -62], ['|', -31]]);
    expect(warnings).toContain('Very tight character spacing is eased for narrow characters, which cannot overlap in the editor.');
  });
  it('keeps ordinary condensed text in one run', async () => {
    const { pkg, xml, warnings } = await converted(condensed(-10, 95, '재난 안전, 2015년 i.e. 상황'));
    expectEditable(pkg);
    expect(runs(xml())).toEqual([['재난 안전, 2015년 i.e. 상황', -22]]);
    expect(warnings.join(' ')).not.toContain('character spacing');
  });
  // Easing every narrow character at once widened text that fitted (a report at -17% gained a page), and a run cut
  // at every comma grew its XML by 42%.
  it('leaves spaces, digits, letters and punctuation alone at a spacing they can take', async () => {
    const { pkg, xml } = await converted(condensed(-17, 90, '재난 안전 2015년 (file) 상황, 끝.|'));
    expectEditable(pkg);
    // -17% of 11 pt is -37; only the bar (0.15 of the size at 90% width: -30) is eased.
    expect(runs(xml())).toEqual([['재난 안전 2015년 (file) 상황, 끝.', -37], ['|', -30]]);
  });
  it('treats Hangul jamo, ideographs and full-width forms as wide, and symbols as half-wide', async () => {
    const { xml } = await converted(condensed(-40, 100, '\u1100\u1161한字（→①'));
    // -40% of 11 pt is -88; the arrow and the circled digit take 0.3 of the size (-66).
    expect(runs(xml())).toEqual([['\u1100\u1161한字（', -88], ['→①', -66]]);
  });
});

describe('converted Hanword borders, breaks and spacing open for editing', () => {
  // The editor draws plain, dashed, double and thin-thick lines; any other line type made the document read-only.
  const framed = (type, where) => {
    const header = `<hh:borderFill id="1">${['left', 'right', 'top', 'bottom'].map((side) => `<hh:${side}Border type="${type}" width="0.5 mm" color="#000000"/>`).join('')}</hh:borderFill><hh:paraPr id="0"/><hh:paraPr id="1"><hh:border borderFillIDRef="1"/></hh:paraPr>`;
    const table = '<hp:tbl rowCnt="1" colCnt="1" borderFillIDRef="1"><hp:tr><hp:tc borderFillIDRef="1"><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="9000" height="1500"/><hp:subList><hp:p><hp:run><hp:t>cell</hp:t></hp:run></hp:p></hp:subList></hp:tc></hp:tr></hp:tbl>';
    return hwpx({ header, sections: [where === 'cell' ? `<hp:p paraPrIDRef="0"><hp:run>${table}</hp:run></hp:p>` : '<hp:p paraPrIDRef="1"><hp:run><hp:t>framed</hp:t></hp:run></hp:p>'] });
  };
  it.each([
    ['SLIM_THICK_SLIM', 'triple'], ['WAVE', 'single'], ['DOUBLE_WAVE', 'double'], ['THICK_3D', 'single'], ['THICK_3D_REV', 'single'], ['SOLID_3D', 'single'], ['SOLID_3D_REV', 'single'],
  ])('writes a %s border as a %s line, on a cell and on a paragraph', async (type, style) => {
    for (const [where, tag] of [['cell', 'tcBorders'], ['paragraph', 'pBdr']]) {
      const { pkg, xml, warnings } = await converted(framed(type, where));
      expectEditable(pkg);
      expect(new RegExp(`<w:${tag}><w:top w:val="${style}" `).test(xml())).toBe(true);
      expect(warnings).toContain('Wavy, 3D and thin-thick-thin border lines are drawn as the nearest plain, double or triple line.');
    }
  });
  it('keeps the line types the editor draws, without a warning', async () => {
    const { pkg, xml, warnings } = await converted(framed('SLIM_THICK', 'cell'));
    expectEditable(pkg);
    expect(xml()).toContain('<w:tcBorders><w:top w:val="thinThickSmallGap" ');
    expect(warnings.join(' ')).not.toContain('border lines');
  });
  // The editor breaks no page inside a table cell; its read-only preview ignored the break as well.
  it('opens a table whose cell paragraph asks for a page break', async () => {
    const cellText = (text, more = '') => `<hp:p${more}><hp:run><hp:t>${text}</hp:t></hp:run></hp:p>`;
    const table = `<hp:tbl rowCnt="1" colCnt="1"><hp:tr><hp:tc><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="9000" height="1500"/><hp:subList>${cellText('first')}${cellText('second', ' pageBreak="1"')}</hp:subList></hp:tc></hp:tr></hp:tbl>`;
    const { pkg, xml, warnings } = await converted(hwpx({ sections: [`<hp:p><hp:run>${table}</hp:run></hp:p><hp:p pageBreak="1"><hp:run><hp:t>next page</hp:t></hp:run></hp:p>`] }));
    expectEditable(pkg);
    const cell = /<w:tc>.*<\/w:tc>/.exec(xml())[0];
    expect(cell).not.toContain('<w:pageBreakBefore w:val="1"/>');
    expect(cell).toContain('>second</w:t>');
    // The break of a body paragraph stays.
    expect(xml().slice(xml().indexOf('</w:tbl>'))).toContain('<w:pageBreakBefore w:val="1"/>');
    expect(warnings).toContain('Page breaks inside table cells are not kept.');
  });
  // The editor takes paragraph spacing up to 600 pt and line spacing up to five lines.
  it('opens paragraphs whose spacing is beyond what the editor takes', async () => {
    const header = '<hh:paraPr id="0"><hh:margin><hh:prev value="70000" unit="HWPUNIT"/><hh:next value="70000" unit="HWPUNIT"/></hh:margin><hh:lineSpacing type="PERCENT" value="800"/></hh:paraPr><hh:paraPr id="1"><hh:lineSpacing type="FIXED" value="64000"/></hh:paraPr>';
    const { pkg, xml } = await converted(hwpx({ header, sections: ['<hp:p paraPrIDRef="0"><hp:run><hp:t>far apart</hp:t></hp:run></hp:p><hp:p paraPrIDRef="1"><hp:run><hp:t>tall line</hp:t></hp:run></hp:p>'] }));
    expectEditable(pkg);
    expect(xml()).toContain('<w:spacing w:before="12000" w:after="12000" w:line="1200" w:lineRule="auto"/>');
    expect(xml()).toContain('w:after="800" w:line="12000" w:lineRule="exact"/>');
  });
  // With a complex-script size beside it, the editor refuses a symbol such as "○" as a list label.
  it('opens a list whose label is a symbol with a character shape', async () => {
    const header = '<hh:charPr id="0" height="1000" textColor="#000000"/><hh:numbering id="1" start="1"><hh:paraHead start="1" level="1" numFormat="DIGIT" charPrIDRef="0">○</hh:paraHead></hh:numbering><hh:paraPr id="0"/><hh:paraPr id="1"><hh:heading type="NUMBER" idRef="1" level="0"/></hh:paraPr>';
    const { pkg, xml } = await converted(hwpx({ header, sections: ['<hp:p paraPrIDRef="1"><hp:run charPrIDRef="0"><hp:t>item</hp:t></hp:run></hp:p>'] }));
    expectEditable(pkg);
    const level = /<w:lvl w:ilvl="0">.*?<\/w:lvl>/.exec(xml('word/numbering.xml'))[0];
    expect(level).toContain('<w:lvlText w:val="○"/>');
    expect(level).toContain('<w:sz w:val="20"/>');
    expect(level).not.toContain('w:szCs');
    // Text runs keep both sizes.
    expect(xml()).toContain('<w:sz w:val="20"/><w:szCs w:val="20"/>');
  });
});

describe('converted Hanword columns open for editing', () => {
  // The editor lays out no text beside an object in a section of two or more columns: one square-wrapped object
  // there made the whole document a read-only preview of unformatted text.
  const COLUMNS = '<hp:ctrl><hp:colPr colCount="2" sameSz="1" sameGap="1000"/></hp:ctrl>';
  const object = (width, pos, wrap = 'SQUARE') => `<hp:rect textWrap="${wrap}"><hp:sz width="${width}" height="3600"/><hp:pos treatAsChar="0" ${pos}/><hp:lineShape width="100" color="#000000"/></hp:rect>`;
  const section = (...content) => hwpx({ sections: [`<hp:p><hp:run>${content.join('')}<hp:t>Body text</hp:t></hp:run></hp:p>`] });
  const WARNING = 'Objects that text wraps around in multi-column sections are placed above the text or in line with it.';
  it('puts a small wrapped object in a two-column section in line', async () => {
    const { pkg, xml, warnings } = await converted(section(COLUMNS, object(4200, 'horzRelTo="COLUMN" vertRelTo="PARA"')));
    expectEditable(pkg);
    expect(xml()).toContain('<w:cols w:num="2"');
    expect(xml()).toContain('<wp:inline ');
    expect(xml()).not.toContain('<wp:anchor ');
    expect(warnings).toContain(WARNING);
  });
  it('keeps the place of an object that takes half its column, with text above and below', async () => {
    const { pkg, xml } = await converted(section(COLUMNS, object(14400, 'horzRelTo="COLUMN" vertRelTo="PARA" vertOffset="700"')));
    expectEditable(pkg);
    expect(xml()).toContain('<wp:wrapTopAndBottom/>');
    expect(xml()).not.toContain('<wp:wrapSquare');
    expect(xml()).toMatch(/<wp:positionV relativeFrom="paragraph"><wp:posOffset>88900<\/wp:posOffset>/);
  });
  it('puts a wide object placed against the page in line: text can only go above and below one that follows a paragraph', async () => {
    const { pkg, xml } = await converted(section(COLUMNS, object(14400, 'horzRelTo="COLUMN" vertRelTo="PAPER" vertOffset="20000"')));
    expectEditable(pkg);
    expect(xml()).toContain('<wp:inline ');
    expect(xml()).not.toContain('<wp:anchor ');
  });
  it('keeps square wrapping in a single column, and other wrapping in two', async () => {
    const single = await converted(section(object(4200, 'horzRelTo="COLUMN" vertRelTo="PARA"')));
    expectEditable(single.pkg);
    expect(single.xml()).toContain('<wp:wrapSquare');
    expect(single.warnings).not.toContain(WARNING);
    const front = await converted(section(COLUMNS, object(4200, 'horzRelTo="COLUMN" vertRelTo="PARA"', 'IN_FRONT_OF_TEXT')));
    expectEditable(front.pkg);
    expect(front.xml()).toContain('<wp:wrapNone/>');
    expect(front.warnings).not.toContain(WARNING);
  });
});

describe('converted Hanword tables open for editing', () => {
  // The editor refuses a table with a gap between its cells; one such table made the whole document read-only.
  it('opens a table that has cell spacing', async () => {
    const table = '<hp:tbl rowCnt="1" colCnt="2" cellSpacing="198" borderFillIDRef="0">' + [0, 1].map((col) => `<hp:tc><hp:cellAddr colAddr="${col}" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="9000" height="1500"/><hp:subList><hp:p><hp:run><hp:t>cell ${col}</hp:t></hp:run></hp:p></hp:subList></hp:tc>`).join('').replace(/^/, '<hp:tr>') + '</hp:tr></hp:tbl>';
    const { pkg, xml, warnings } = await converted(hwpx({ sections: [`<hp:p><hp:run>${table}</hp:run></hp:p>`] }));
    expectEditable(pkg);
    expect(xml()).not.toContain('tblCellSpacing');
    expect(xml().match(/<w:tc>/g)).toHaveLength(2);
    expect(warnings).toContain('Spacing between table cells is not kept; the cells touch.');
  });
});

describe('converted Hanword text boxes open for editing', () => {
  // The editor's text boxes hold plain paragraphs: no list paragraphs, bookmarks, paragraph borders or shading, and no
  // tab stops that a tab character uses. Any one of them made the whole document a read-only preview.
  const HEADER = '<hh:charPr id="0" height="1000" textColor="#000000"/>'
    + '<hh:borderFill id="1"><hh:leftBorder type="SOLID" width="0.12 mm" color="#000000"/><hh:rightBorder type="SOLID" width="0.12 mm" color="#000000"/><hh:topBorder type="SOLID" width="0.12 mm" color="#000000"/><hh:bottomBorder type="SOLID" width="0.12 mm" color="#000000"/><hh:fillBrush><hh:winBrush faceColor="#FFFF00"/></hh:fillBrush></hh:borderFill>'
    + '<hh:tabPr id="0"/><hh:tabPr id="1"><hh:tabItem pos="8000" type="RIGHT" leader="DOT"/></hh:tabPr>'
    + '<hh:numbering id="1" start="1"><hh:paraHead start="1" level="1" numFormat="DIGIT">^1.</hh:paraHead></hh:numbering>'
    + '<hh:paraPr id="0" tabPrIDRef="0"/><hh:paraPr id="1" tabPrIDRef="0"><hh:heading type="NUMBER" idRef="1" level="0"/></hh:paraPr>'
    + '<hh:paraPr id="2" tabPrIDRef="0"><hh:border borderFillIDRef="1"/></hh:paraPr><hh:paraPr id="3" tabPrIDRef="1"/>'
    + '<hh:style id="0" name="본문" paraPrIDRef="0" charPrIDRef="0"/><hh:style id="1" name="틀" paraPrIDRef="2" charPrIDRef="0"/>';
  const p = (para, inner, style = 0) => `<hp:p paraPrIDRef="${para}" styleIDRef="${style}"><hp:run charPrIDRef="0">${inner}</hp:run></hp:p>`;
  const box = (...paragraphs) => `<hp:rect textWrap="IN_FRONT_OF_TEXT"><hp:sz width="20000" height="9000"/><hp:pos treatAsChar="0" horzRelTo="COLUMN" vertRelTo="PARA"/><hp:lineShape width="100" color="#000000"/><hp:drawText><hp:subList>${paragraphs.join('')}</hp:subList></hp:drawText></hp:rect>`;
  const open = (...content) => converted(hwpx({ header: HEADER, sections: [content.map((c) => p(0, c)).join('')] }));
  const boxed = (xml) => /<w:txbxContent>(.*?)<\/w:txbxContent>/.exec(xml)[1];

  it('writes list numbers in a text box as text, counting on with the list', async () => {
    const { pkg, xml, warnings } = await open(box(p(1, '<hp:t>one</hp:t>'), p(1, '<hp:t>two</hp:t>')), '<hp:t>body</hp:t>');
    expectEditable(pkg);
    expect([...boxed(xml()).matchAll(/<w:t [^>]*>(.*?)<\/w:t>/g)].map((m) => m[1])).toEqual(['1. ', 'one', '2. ', 'two']);
    expect(boxed(xml())).not.toMatch(/<w:numId w:val="[1-9]/);
    expect(warnings).toContain('List numbers inside text boxes are written as text.');
  });
  it('keeps a body list a list', async () => {
    const { pkg, xml, warnings } = await converted(hwpx({ header: HEADER, sections: [p(1, '<hp:t>one</hp:t>') + p(1, '<hp:t>two</hp:t>')] }));
    expectEditable(pkg);
    expect(xml()).toMatch(/<w:numId w:val="[1-9]/);
    expect(warnings.join(' ')).not.toContain('inside text boxes');
  });
  it.each([
    ['its own border and shading', p(2, '<hp:t>framed</hp:t>')],
    ['a style with a border and shading', p(0, '<hp:t>framed</hp:t>', 1)],
  ])('leaves out the frame of a text box paragraph with %s', async (_, paragraph) => {
    const { pkg, xml, warnings } = await open(box(paragraph), '<hp:t>body</hp:t>');
    expectEditable(pkg);
    expect(boxed(xml())).toContain('<w:shd w:val="clear" w:color="auto" w:fill="auto"/>');
    expect(boxed(xml())).not.toContain('FFFF00');
    expect(warnings).toContain('Paragraph borders and shading inside text boxes are not drawn.');
  });
  it('keeps the border and shading of a body paragraph', async () => {
    const { pkg, xml } = await converted(hwpx({ header: HEADER, sections: [p(2, '<hp:t>framed</hp:t>')] }));
    expectEditable(pkg);
    expect(xml()).toMatch(/<w:shd w:val="clear" w:fill="FFFF00"\/>/i);
  });
  it('sets aside the tab stops a tab in a text box would use, and keeps unused ones', async () => {
    const used = await open(box(p(3, '<hp:t>name<hp:tab/>12</hp:t>')), '<hp:t>body</hp:t>');
    expectEditable(used.pkg);
    expect(boxed(used.xml())).toContain('<w:tabs><w:tab w:val="clear" w:pos="800"/></w:tabs>');
    expect(used.warnings).toContain('Tab stops inside text boxes use the default spacing.');
    const unused = await open(box(p(3, '<hp:t>no tab</hp:t>')), '<hp:t>body</hp:t>');
    expectEditable(unused.pkg);
    expect(boxed(unused.xml())).toContain('<w:tab w:val="right" w:pos="800" w:leader="dot"/>');
  });
  // The editor takes a note reference in body text only; its preview left the note of a text box out.
  it('references a footnote of a text box beside the box, in order with the body notes', async () => {
    const note = (text) => `<hp:ctrl><hp:footNote><hp:subList>${p(0, `<hp:t>${text}</hp:t>`)}</hp:subList></hp:footNote></hp:ctrl>`;
    const { pkg, xml, warnings } = await open(box(p(0, `<hp:t>boxed</hp:t>${note('note in the box')}`)), `<hp:t>body</hp:t>${note('note in the body')}`);
    expectEditable(pkg);
    expect(boxed(xml())).not.toContain('footnoteReference');
    // One reference each, the box's first: right after the drawing in the paragraph that holds it.
    expect(xml().match(/<w:footnoteReference w:id="\d+"\/>/g)).toEqual(['<w:footnoteReference w:id="1"/>', '<w:footnoteReference w:id="2"/>']);
    expect(xml()).toMatch(/<\/w:drawing><\/w:r>(<\/mc:\w+>)*<w:r><w:footnoteReference w:id="1"\/><\/w:r>/);
    const notes = xml('word/footnotes.xml');
    expect(notes.indexOf('note in the box')).toBeGreaterThan(-1);
    expect(notes.indexOf('note in the box')).toBeLessThan(notes.indexOf('note in the body'));
    expect(warnings).toContain('Footnotes and endnotes inside text boxes are referenced beside the box.');
  });
  it('leaves a bookmark out of a text box', async () => {
    const { pkg, xml, warnings } = await open(box(p(0, '<hp:ctrl><hp:bookmark name="mark"/></hp:ctrl><hp:t>marked</hp:t>')), '<hp:ctrl><hp:bookmark name="kept"/></hp:ctrl><hp:t>body</hp:t>');
    expectEditable(pkg);
    expect(xml().match(/<w:bookmarkStart /g)).toHaveLength(1);
    expect(warnings).toContain('Bookmarks inside text boxes are not kept.');
  });
  it('opens a document whose link points at a bookmark in a text box', async () => {
    const link = '<hp:ctrl><hp:fieldBegin type="HYPERLINK" id="1"><hp:parameters><hp:stringParam name="Command">#mark</hp:stringParam></hp:parameters></hp:fieldBegin></hp:ctrl><hp:t>go</hp:t><hp:ctrl><hp:fieldEnd beginIDRef="1"/></hp:ctrl>';
    const { pkg, xml } = await open(link, box(p(0, '<hp:ctrl><hp:bookmark name="mark"/></hp:ctrl><hp:t>marked</hp:t>')));
    expectEditable(pkg);
    expect(xml()).toContain('>go</w:t>');
    expect(xml()).not.toContain('<w:bookmarkStart ');
  });
});

describe('converted Hanword drawings open for editing', () => {
  // A drawing's run takes its paragraph style's width scaling, which the editor refuses on a picture.
  it('opens an object in a paragraph whose style scales the text width', async () => {
    const header = '<hh:charPr id="0" height="1000" textColor="#000000"><hh:ratio hangul="90" latin="90"/></hh:charPr><hh:paraPr id="0"><hh:align horizontal="LEFT"/></hh:paraPr><hh:style id="0" name="본문" paraPrIDRef="0" charPrIDRef="0"/>';
    const inline = '<hp:rect><hp:sz width="7200" height="3600"/><hp:pos treatAsChar="1"/><hp:lineShape width="100" color="#000000"/></hp:rect>';
    const { pkg, xml } = await converted(hwpx({ header, sections: [`<hp:p paraPrIDRef="0" styleIDRef="0"><hp:run charPrIDRef="0">${inline}<hp:t>Text</hp:t></hp:run></hp:p>`] }));
    expectEditable(pkg);
    expect(xml('word/styles.xml')).toContain('<w:w w:val="90"/>');
    expect(xml()).toContain('<w:r><w:rPr><w:w w:val="100"/></w:rPr><w:drawing>');
  });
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
  // The editor places an object in a table cell at a position only. A wrapped one (in real files, nearly always a
  // picture alone in its cell) made the whole document a read-only preview that often left the object out.
  const cell = (content, width = 20000) => `<hp:tbl rowCnt="1" colCnt="1"><hp:inMargin left="500" right="500" top="100" bottom="100"/><hp:tr><hp:tc><hp:cellAddr colAddr="0" rowAddr="0"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="${width}" height="9000"/><hp:subList>${content}</hp:subList></hp:tc></hp:tr></hp:tbl>`;
  const para = (...content) => `<hp:p><hp:run>${content.join('')}</hp:run></hp:p>`;
  const anchors = (xml) => [...xml.matchAll(/<wp:anchor [^]*?<\/wp:anchor>/g)].map(([anchor]) => ({
    wrap: /<wp:wrap(\w+)/.exec(anchor)[1],
    h: /<wp:positionH relativeFrom="(\w+)">(?:<wp:posOffset>(-?\d+)|<wp:align>(\w+))/.exec(anchor).slice(1).filter((v) => v !== undefined).map((v, i) => i && /^-?\d+$/.test(v) ? Number(v) / 127 : v),
    v: /<wp:positionV relativeFrom="(\w+)">(?:<wp:posOffset>(-?\d+)|<wp:align>(\w+))/.exec(anchor).slice(1).filter((v) => v !== undefined).map((v, i) => i && /^-?\d+$/.test(v) ? Number(v) / 127 : v),
  }));
  it.each([
    ['SQUARE', 'horzRelTo="COLUMN" horzOffset="1500" vertRelTo="PARA" vertOffset="700"', ['column', 1500], ['paragraph', 700]],
    ['TOP_AND_BOTTOM', 'horzRelTo="COLUMN" vertRelTo="PARA"', ['column', 0], ['paragraph', 0]],
    // The cell leaves 19000 units between its margins; the object is 7200 wide.
    ['TOP_AND_BOTTOM', 'horzRelTo="COLUMN" horzAlign="CENTER" vertRelTo="PARA"', ['column', (19000 - 7200) / 2], ['paragraph', 0]],
    ['SQUARE', 'horzRelTo="COLUMN" horzAlign="RIGHT" vertRelTo="PARA" vertOffset="300"', ['column', 19000 - 7200], ['paragraph', 300]],
    ['IN_FRONT_OF_TEXT', 'horzRelTo="COLUMN" horzAlign="CENTER" vertRelTo="PARA"', ['column', (19000 - 7200) / 2], ['paragraph', 0]],
  ])('keeps a %s object alone in a table cell at its place: %s', async (wrap, pos, h, v) => {
    const { pkg, xml, warnings } = await converted(body(cell(para(rect(wrap, pos)))));
    expectEditable(pkg);
    expect(anchors(xml())).toEqual([{ wrap: 'None', h, v }]);
    expect(warnings.join(' ')).not.toContain('in line with the text');
  });
  it('keeps several wrapped objects in a cell without text at their places', async () => {
    const pos = (x) => `horzRelTo="COLUMN" horzOffset="${x}" vertRelTo="PARA" vertOffset="200"`;
    const { pkg, xml } = await converted(body(cell(para(rect('SQUARE', pos(0)), rect('TOP_AND_BOTTOM', pos(9000))) + para())));
    expectEditable(pkg);
    expect(anchors(xml()).map((a) => [a.wrap, ...a.h])).toEqual([['None', 'column', 0], ['None', 'column', 9000]]);
  });
  it.each([
    ['text in its paragraph', (shape) => para(shape, '<hp:t>Beside the object</hp:t>')],
    ['text in another paragraph of the cell', (shape) => para(shape) + para('<hp:t>Below the object</hp:t>')],
    ['a table in the cell', (shape) => para(shape) + para(cell(para('<hp:t>Inner</hp:t>'), 9000))],
  ])('puts a wrapped object in line in a cell with %s', async (_, content) => {
    const { pkg, xml, warnings } = await converted(body(cell(content(rect('SQUARE', 'horzRelTo="COLUMN" horzOffset="1500" vertRelTo="PARA" vertOffset="700"')))));
    expectEditable(pkg);
    // Text has to keep clear of the object, which the editor does in a cell only for an object on the line.
    expect(xml()).not.toContain('<wp:anchor');
    expect(xml().match(/<wp:inline /g)).toHaveLength(1);
    expect(warnings).toContain('Objects that text wraps around inside table cells are placed in line with the text.');
  });
  it('leaves an object behind or in front of the text of a cell where it is', async () => {
    const { pkg, xml, warnings } = await converted(body(cell(para(rect('BEHIND_TEXT', 'horzRelTo="COLUMN" horzOffset="1500" vertRelTo="PARA" vertOffset="700"'), '<hp:t>Over the object</hp:t>'))));
    expectEditable(pkg);
    expect(anchors(xml())).toEqual([{ wrap: 'None', h: ['column', 1500], v: ['paragraph', 700] }]);
    expect(xml()).toContain('behindDoc="1"');
    expect(warnings.join(' ')).not.toContain('in line with the text');
  });
  it('keeps wrapping for an object outside tables', async () => {
    const { pkg, xml } = await converted(body(rect('SQUARE', 'horzRelTo="COLUMN" horzOffset="1500" vertRelTo="PARA" vertOffset="700"'), cell(para('<hp:t>Cell</hp:t>'))));
    expectEditable(pkg);
    expect(anchors(xml())).toEqual([{ wrap: 'Square', h: ['column', 1500], v: ['paragraph', 700] }]);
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
