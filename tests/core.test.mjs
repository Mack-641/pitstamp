// Headless checks of the PDF logic that does not need a window. Run with `npm test`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFString, PDFArray } from 'pdf-lib';
import { buildPdf, extractAnnots } from '../src/export.js';
import { rotatePage, deletePage, movePage, extractPages, parsePageRange } from '../src/pageops.js';

const HEIGHT = 842;
const toPdf = (_page, x, y) => [x, HEIGHT - y];

async function sample(pages = 3) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([595, HEIGHT + i]); // each page a different height, to tell them apart
  return doc.save();
}
const heights = async (bytes) => (await PDFDocument.load(bytes)).getPages().map((p) => p.getHeight());
const list = (result) => (Array.isArray(result) ? result : result.annots);

const SHAPES = [
  { type: 'rect', page: 0, x: 50, y: 60, w: 100, h: 40, color: '#d32f2f', width: 2 },
  { type: 'ellipse', page: 0, x: 200, y: 60, w: 80, h: 40, color: '#1a73e8', width: 3 },
  { type: 'check', page: 1, x: 50, y: 50, w: 16, h: 16, color: '#111111', width: 2 },
  { type: 'cross', page: 1, x: 90, y: 50, w: 16, h: 16, color: '#111111', width: 2 },
  { type: 'line', page: 2, x1: 10, y1: 10, x2: 200, y2: 80, color: '#111111', width: 2 },
  { type: 'arrow', page: 2, x1: 10, y1: 100, x2: 200, y2: 180, color: '#111111', width: 2 },
  { type: 'ink', page: 2, pts: [[10, 200], [40, 230], [80, 210]], color: '#111111', width: 2 },
];

test('annotations survive a save and reopen', async () => {
  const saved = await buildPdf(await sample(), SHAPES, toPdf);
  assert.equal(new TextDecoder().decode(saved.slice(0, 5)), '%PDF-');
  const back = list(await extractAnnots(saved));
  assert.deepEqual(back.map((a) => `${a.type}@${a.page}`), SHAPES.map((a) => `${a.type}@${a.page}`));
  const cross = back.find((a) => a.type === 'cross');
  assert.equal(cross.x, 90);
  assert.equal(cross.color, '#111111');
});

test('saving twice does not duplicate annotations', async () => {
  const once = await buildPdf(await sample(), SHAPES, toPdf);
  const reopened = await extractAnnots(once);
  const base = Array.isArray(reopened) ? once : reopened.bytes ?? once;
  const twice = await buildPdf(base, list(reopened), toPdf);
  assert.equal(list(await extractAnnots(twice)).length, SHAPES.length);
});

test('flattening leaves nothing editable behind', async () => {
  const flat = await buildPdf(await sample(), SHAPES, toPdf, { flatten: true });
  assert.equal(list(await extractAnnots(flat)).length, 0);
});

test('hostile annotation data in a PDF is rejected or clamped', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, HEIGHT]);
  const payloads = [
    { type: 'script', x: 1, y: 1, w: 1, h: 1 },
    { type: 'sig', x: 1, y: 1, w: 10, h: 10, src: 'javascript:alert(1)' },
    { type: 'rect', x: 'NaN', y: 1, w: 1, h: 1 },
    { type: 'rect', x: 10, y: 10, w: 20, h: 20, color: 'url(evil)', width: 1e9 },
  ];
  const refs = payloads.map((p) => doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Square', Rect: [0, 0, 10, 10], Pitstamp: PDFString.of(JSON.stringify(p)),
  })));
  page.node.set(PDFName.of('Annots'), doc.context.obj(refs));
  const back = list(await extractAnnots(await doc.save()));
  assert.equal(back.length, 1, 'only the well-formed rectangle is accepted');
  assert.match(back[0].color, /^#[0-9a-f]{6}$/i);
  assert.ok(back[0].width < 1000);
  assert.ok(!back.some((a) => a.type === 'sig'));
});

test('page operations', async () => {
  const bytes = await sample(3);
  assert.deepEqual(await heights(await deletePage(bytes, 1)), [842, 844]);
  assert.deepEqual((await heights(await movePage(bytes, 0, 2))).slice().sort(), [842, 843, 844]);
  assert.notDeepEqual(await heights(await movePage(bytes, 0, 2)), [842, 843, 844]);
  assert.deepEqual(await heights(await extractPages(bytes, [2, 0])).then((h) => h.slice().sort()), [842, 844]);
  const rotated = await PDFDocument.load(await rotatePage(bytes, 0));
  assert.equal(rotated.getPage(0).getRotation().angle, 90);
  assert.equal(rotated.getPage(1).getRotation().angle, 0);
});

test('page ranges', () => {
  assert.deepEqual(parsePageRange('1-3, 5', 6), [0, 1, 2, 4]);
  assert.deepEqual(parsePageRange('4-', 6), [3, 4, 5]);
  assert.throws(() => parsePageRange('0', 6));
  assert.throws(() => parsePageRange('2-9', 6));
  assert.throws(() => parsePageRange('abc', 6));
});
