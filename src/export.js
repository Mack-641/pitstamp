// Writes the overlay annotations into the PDF with pdf-lib, and reads them back.
//
// Highlights, text, drawings, shapes and notes become real PDF annotations
// (with appearance streams), so other readers can show, move or delete them.
// Each one also carries its Pitstamp description under a private /Pitstamp key,
// which is how extractAnnots() turns them back into editable objects on open.
// Signatures are drawn into the page content itself so they cannot be lifted
// off the page as an annotation.

import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts,
  concatTransformationMatrix, drawObject, popGraphicsState, pushGraphicsState,
} from 'pdf-lib';
import { ASCENT, LINE_HEIGHT, NOTE_SIZE, arrowHead, checkPoints, crossStrokes, needsUnicode, textSize } from './annots.js';

const MARKER = PDFName.of('Pitstamp');
const LEGACY_MARKERS = ['LitePDF', 'Inkwren'].map((name) => PDFName.of(name)); // the app's earlier names: still read, never written
const unicodeFontUrl = () => new URL('fonts/DejaVuSans.ttf', document.baseURI).href; // resolved when needed, so this module also loads outside a window (tests)

const n = (v) => +v.toFixed(3);
const rgb = (hex) => [1, 3, 5].map((i) => n(parseInt(hex.slice(i, i + 2), 16) / 255));
const KAPPA = 0.5523;

function pdfDate(d = new Date()) {
  const p = (v) => String(v).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

const strokeSetup = (a) => `${a.width} w 1 J 1 j ${rgb(a.color).join(' ')} RG`;
const polyline = (pts) => pts.map(([x, y], i) => `${n(x)} ${n(y)} ${i ? 'l' : 'm'}`).join(' ');

/**
 * Each builder returns the PDF-space description of one annotation:
 *   pts       points used to compute /Rect (before padding)
 *   pad       padding around pts (stroke width etc.)
 *   ops       appearance stream content, in page coordinates
 *   subtype   annotation /Subtype
 *   extra     additional annotation dictionary entries
 *   resources appearance stream resources
 * `P(x, y)` converts page units to PDF user space as [x, y].
 */
const builders = {
  highlight(a, P) {
    const quads = a.rects.map((r) => [P(r.x, r.y), P(r.x + r.w, r.y), P(r.x, r.y + r.h), P(r.x + r.w, r.y + r.h)]);
    const fill = quads.map(([tl, tr, bl, br]) => `${polyline([tl, tr, br, bl])} h f`).join(' ');
    return {
      subtype: 'Highlight',
      pts: quads.flat(),
      pad: 0,
      ops: `/GS gs ${rgb(a.color).join(' ')} rg ${fill}`,
      resources: { ExtGState: { GS: { Type: 'ExtGState', BM: 'Multiply', ca: 0.5, CA: 0.5 } } },
      extra: { QuadPoints: quads.flat(2).map(n) },
    };
  },

  text(a, P, { fonts }) {
    const { font, key, has } = needsUnicode(a.text) ? fonts.unicode : fonts.latin;
    const safe = [...a.text].map((ch) => (ch === '\n' || has(ch) ? ch : '?')).join('');
    const lines = safe.split('\n');
    const size = textSize(a);
    const w = Math.max(size.w, ...lines.map((l) => font.widthOfTextAtSize(l, a.size)));
    // Unit vectors of the page's "right" and "up" directions in PDF space,
    // so text stays upright on rotated pages.
    const o = P(a.x, a.y);
    const right = P(a.x + 1, a.y);
    const up = P(a.x, a.y - 1);
    const m = [right[0] - o[0], right[1] - o[1], up[0] - o[0], up[1] - o[1]].map(n);
    const body = lines.map((line, i) => {
      const [bx, by] = P(a.x, a.y + a.size * ASCENT + i * a.size * LINE_HEIGHT);
      return `${m.join(' ')} ${n(bx)} ${n(by)} Tm ${font.encodeText(line)} Tj`;
    }).join(' ');
    return {
      subtype: 'FreeText',
      pts: [P(a.x, a.y), P(a.x + w, a.y), P(a.x, a.y + size.h), P(a.x + w, a.y + size.h)],
      pad: 2,
      ops: `BT /${key} ${a.size} Tf ${rgb(a.color).join(' ')} rg ${body} ET`,
      resources: { Font: { [key]: font.ref } },
      contents: a.text,
      extra: {
        DA: PDFString.of(`/Helv ${a.size} Tf ${rgb(a.color).join(' ')} rg`),
        BS: { W: 0 },
      },
      noColor: true,
    };
  },

  ink(a, P) {
    const pts = a.pts.map(([x, y]) => P(x, y));
    return {
      subtype: 'Ink',
      pts,
      pad: a.width,
      ops: `${strokeSetup(a)} ${polyline(pts)} S`,
      extra: { InkList: [pts.flat().map(n)], BS: { W: a.width } },
    };
  },

  check(a, P) {
    return builders.ink({ ...a, pts: checkPoints(a) }, P);
  },

  cross(a, P) {
    const strokes = crossStrokes(a).map((s) => s.map(([x, y]) => P(x, y)));
    return {
      subtype: 'Ink',
      pts: strokes.flat(),
      pad: a.width,
      ops: `${strokeSetup(a)} ${strokes.map((s) => `${polyline(s)} S`).join(' ')}`,
      extra: { InkList: strokes.map((s) => s.flat().map(n)), BS: { W: a.width } },
    };
  },

  rect(a, P) {
    const [x1, y1] = P(a.x, a.y);
    const [x2, y2] = P(a.x + a.w, a.y + a.h);
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    return {
      subtype: 'Square',
      pts: [[x1, y1], [x2, y2]],
      pad: a.width,
      ops: `${strokeSetup(a)} ${n(x)} ${n(y)} ${n(Math.abs(x2 - x1))} ${n(Math.abs(y2 - y1))} re S`,
      extra: { BS: { W: a.width }, RD: [a.width, a.width, a.width, a.width] },
    };
  },

  ellipse(a, P) {
    const [x1, y1] = P(a.x, a.y);
    const [x2, y2] = P(a.x + a.w, a.y + a.h);
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const rx = Math.abs(x2 - x1) / 2;
    const ry = Math.abs(y2 - y1) / 2;
    const kx = rx * KAPPA;
    const ky = ry * KAPPA;
    const c = (...v) => `${v.map(n).join(' ')} c`;
    return {
      subtype: 'Circle',
      pts: [[x1, y1], [x2, y2]],
      pad: a.width,
      ops: [
        strokeSetup(a), `${n(cx + rx)} ${n(cy)} m`,
        c(cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry),
        c(cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy),
        c(cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry),
        c(cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy), 'h S',
      ].join(' '),
      extra: { BS: { W: a.width }, RD: [a.width, a.width, a.width, a.width] },
    };
  },

  line(a, P) {
    const p1 = P(a.x1, a.y1);
    const p2 = P(a.x2, a.y2);
    const isArrow = a.type === 'arrow';
    const head = isArrow ? arrowHead(...p1, ...p2, a.width) : [];
    return {
      subtype: 'Line',
      pts: [p1, p2, ...head],
      pad: a.width,
      ops: `${strokeSetup(a)} ${polyline([p1, p2])} S ${isArrow ? `${polyline(head)} S` : ''}`,
      extra: { L: [...p1, ...p2].map(n), LE: ['None', isArrow ? 'OpenArrow' : 'None'], BS: { W: a.width } },
    };
  },

  arrow(a, P) {
    return builders.line(a, P);
  },

  note(a, P) {
    const s = NOTE_SIZE;
    const corners = [P(a.x, a.y), P(a.x + s, a.y + s)];
    const x = Math.min(corners[0][0], corners[1][0]);
    const y = Math.min(corners[0][1], corners[1][1]);
    const rule = (dy, len) => `${n(x + 4)} ${n(y + dy)} m ${n(x + 4 + len)} ${n(y + dy)} l S`;
    return {
      subtype: 'Text',
      pts: corners,
      pad: 0,
      ops: `0.7 w 0.25 G ${rgb(a.color).join(' ')} rg ${n(x + 0.5)} ${n(y + 0.5)} ${s - 1} ${s - 1} re B ${rule(12, s - 8)} ${rule(8.5, s - 8)} ${rule(5, s - 12)}`,
      contents: a.text,
      extra: { Name: 'Note', Open: false },
    };
  },
};

function addAnnotation(doc, page, a, spec, flatten) {
  const xs = spec.pts.map((p) => p[0]);
  const ys = spec.pts.map((p) => p[1]);
  const rect = [Math.min(...xs) - spec.pad, Math.min(...ys) - spec.pad, Math.max(...xs) + spec.pad, Math.max(...ys) + spec.pad].map(n);
  const { context } = doc;
  const appearance = context.register(context.flateStream(spec.ops, {
    Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: rect, Resources: spec.resources ?? {},
  }));
  if (flatten && a.type !== 'note') {
    // Draw the appearance straight into the page: nothing left to move or delete.
    const name = page.node.newXObject('LpFlat', appearance);
    page.pushOperators(pushGraphicsState(), drawObject(name), popGraphicsState());
    return;
  }
  const { id, page: _page, editing: _editing, ...model } = a;
  const dict = context.obj({
    Type: 'Annot',
    Subtype: spec.subtype,
    Rect: rect,
    F: 4, // print
    P: page.ref,
    NM: PDFString.of(`pitstamp-${a.id}-${Date.now().toString(36)}`),
    M: PDFString.of(pdfDate()),
    Contents: PDFHexString.fromText(spec.contents ?? ''),
    AP: { N: appearance },
    Pitstamp: PDFHexString.fromText(JSON.stringify(model)),
    ...(spec.noColor ? {} : { C: rgb(a.color) }),
    ...spec.extra,
  });
  page.node.addAnnot(context.register(dict));
}

async function drawSignature(doc, page, a, P, images) {
  if (!images.has(a.src)) images.set(a.src, await doc.embedPng(a.src));
  const name = page.node.newXObject('Sig', images.get(a.src).ref);
  // Map the unit square onto the signature box (handles rotated pages too).
  const o = P(a.x, a.y + a.h);
  const right = P(a.x + a.w, a.y + a.h);
  const up = P(a.x, a.y);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(right[0] - o[0], right[1] - o[1], up[0] - o[0], up[1] - o[1], o[0], o[1]),
    drawObject(name),
    popGraphicsState(),
  );
}

async function loadPdf(bytes) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (/encrypt/i.test(err.message)) {
      throw new Error('This PDF is password-protected, so changes cannot be saved into it.');
    }
    throw err;
  }
}

/** Embeds only the fonts the annotations actually need. */
async function prepareFonts(doc, annots) {
  const texts = annots.filter((a) => a.type === 'text');
  const fonts = {};
  if (texts.some((a) => !needsUnicode(a.text))) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    fonts.latin = { font, key: 'Helv', has: (ch) => { try { font.encodeText(ch); return true; } catch { return false; } } };
  }
  if (texts.some((a) => needsUnicode(a.text))) {
    const [{ default: fontkit }, response] = await Promise.all([import('@pdf-lib/fontkit'), fetch(unicodeFontUrl())]);
    if (!response.ok) throw new Error('Could not load the bundled Unicode font.');
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(await response.arrayBuffer(), { subset: true });
    const supported = new Set(font.getCharacterSet());
    fonts.unicode = { font, key: 'LpSans', has: (ch) => supported.has(ch.codePointAt(0)) };
  }
  return fonts;
}

/**
 * @param {Uint8Array} bytes   source PDF
 * @param {Array} annots       annotations from the Annotator
 * @param {(page:number, x:number, y:number) => [number, number]} toPdf
 * @param {{flatten?: boolean}} [options] flatten: bake annotations and form fields into the pages
 * @returns {Promise<Uint8Array>}
 */
export async function buildPdf(bytes, annots, toPdf, { flatten = false } = {}) {
  const doc = await loadPdf(bytes);
  const fonts = await prepareFonts(doc, annots);
  const images = new Map();
  for (const a of annots) {
    const page = doc.getPage(a.page);
    const P = (x, y) => toPdf(a.page, x, y);
    if (a.type === 'sig') await drawSignature(doc, page, a, P, images);
    else addAnnotation(doc, page, a, builders[a.type](a, P, { fonts }), flatten);
  }
  if (flatten) {
    try { doc.getForm().flatten(); } catch { /* no form, or one pdf-lib cannot flatten: leave it interactive */ }
    // Flattening can leave references to the deleted widgets behind in /Annots.
    for (const page of doc.getPages()) {
      const list = page.node.Annots();
      if (!(list instanceof PDFArray)) continue;
      for (let i = list.size() - 1; i >= 0; i--) if (!list.lookup(i)) list.remove(i);
    }
  } else if (annots.some((a) => a.type !== 'sig')) {
    // Tells extractAnnots() (cheaply, via the Info dictionary) that there is something to import.
    doc.getInfoDict().set(MARKER, PDFString.of('1'));
  }
  return doc.save();
}

const num = (v, min = -20000, max = 20000) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null);
const allNums = (o, keys) => keys.every((k) => o[k] !== null);

/**
 * The annotation data stored in a PDF comes from whoever made the file, so it
 * is rebuilt field by field: known types only, finite numbers in a sane range,
 * plain hex colours, bounded text and point counts. Anything else is rejected.
 */
function cleanAnnot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const color = typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : '#111111';
  const width = num(raw.width, 0.25, 40) ?? 2;
  const box = { x: num(raw.x), y: num(raw.y), w: num(raw.w, 0), h: num(raw.h, 0) };
  const text = typeof raw.text === 'string' ? raw.text.slice(0, 20000) : '';
  switch (raw.type) {
    case 'highlight': {
      if (!Array.isArray(raw.rects) || !raw.rects.length || raw.rects.length > 5000) return null;
      const rects = raw.rects.map((r) => ({ x: num(r?.x), y: num(r?.y), w: num(r?.w, 0), h: num(r?.h, 0) }));
      return rects.every((r) => allNums(r, ['x', 'y', 'w', 'h'])) ? { type: 'highlight', color, rects } : null;
    }
    case 'ink': {
      if (!Array.isArray(raw.pts) || !raw.pts.length || raw.pts.length > 50000) return null;
      const pts = raw.pts.map((p) => [num(p?.[0]), num(p?.[1])]);
      return pts.every((p) => p[0] !== null && p[1] !== null) ? { type: 'ink', color, width, pts } : null;
    }
    case 'line':
    case 'arrow': {
      const ends = { x1: num(raw.x1), y1: num(raw.y1), x2: num(raw.x2), y2: num(raw.y2) };
      return allNums(ends, ['x1', 'y1', 'x2', 'y2']) ? { type: raw.type, color, width, ...ends } : null;
    }
    case 'rect':
    case 'ellipse':
    case 'check':
    case 'cross':
      return allNums(box, ['x', 'y', 'w', 'h']) ? { type: raw.type, color, width, ...box } : null;
    case 'text': {
      const size = num(raw.size, 4, 144) ?? 12;
      return allNums(box, ['x', 'y']) ? { type: 'text', color, x: box.x, y: box.y, text, size } : null;
    }
    case 'note':
      return allNums(box, ['x', 'y']) ? { type: 'note', color, x: box.x, y: box.y, text } : null;
    default:
      return null; // includes signatures, which are never stored as annotations
  }
}

/**
 * Pulls Pitstamp's own annotations back out of a file it saved earlier.
 * Returns the PDF without them plus the editable annotation objects, so the
 * viewer shows each one exactly once (as an editable overlay).
 */
export async function extractAnnots(bytes) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const annots = [];
  doc.getPages().forEach((page, pageIndex) => {
    const list = page.node.Annots();
    if (!(list instanceof PDFArray)) return;
    const found = []; // walked backwards (so removal is safe), kept in file order
    for (let i = list.size() - 1; i >= 0; i--) {
      const dict = list.lookupMaybe(i, PDFDict);
      const stored = [MARKER, ...LEGACY_MARKERS].map((key) => dict?.lookup(key)).find(Boolean);
      if (!(stored instanceof PDFHexString || stored instanceof PDFString)) continue;
      let model = null;
      try { model = cleanAnnot(JSON.parse(stored.decodeText())); } catch { /* unreadable */ }
      if (!model) continue; // not something this app wrote: leave it as a normal annotation
      found.unshift({ ...model, page: pageIndex });
      const ref = list.get(i);
      list.remove(i);
      doc.context.delete(ref);
    }
    annots.push(...found);
  });
  doc.getInfoDict().delete(MARKER);
  for (const key of LEGACY_MARKERS) doc.getInfoDict().delete(key);
  return { bytes: annots.length ? await doc.save() : bytes, annots };
}
