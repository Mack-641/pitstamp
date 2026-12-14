// Page-level edits. Each function takes PDF bytes and returns new PDF bytes.
import { PDFDocument, PDFName, degrees } from 'pdf-lib';

const load = async (bytes) => {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    if (/encrypt/i.test(err.message)) throw new Error('Pages of a password-protected PDF cannot be changed.');
    throw err;
  }
};

/** Turns one page 90 degrees clockwise. */
export async function rotatePage(bytes, index) {
  const doc = await load(bytes);
  const page = doc.getPage(index);
  page.setRotation(degrees((page.getRotation().angle + 90) % 360));
  return doc.save();
}

export async function deletePage(bytes, index) {
  const doc = await load(bytes);
  if (doc.getPageCount() < 2) throw new Error('A PDF needs at least one page.');
  doc.removePage(index);
  return doc.save();
}

export async function movePage(bytes, from, to) {
  const doc = await load(bytes);
  const page = doc.getPage(from);
  doc.removePage(from);
  doc.insertPage(to, page);
  return doc.save();
}

/** Builds a new PDF from the given zero-based page indices. */
export async function extractPages(bytes, indices) {
  const source = await load(bytes);
  const out = await PDFDocument.create();
  for (const page of await out.copyPages(source, indices)) out.addPage(page);
  // Carry over the marker that makes Pitstamp's own annotations editable again on open.
  const marker = PDFName.of('Pitstamp');
  const flag = source.getInfoDict().get(marker);
  if (flag) out.getInfoDict().set(marker, flag);
  return out.save();
}

/** Appends every page of `other` to the end. Returns the bytes and how many pages were added. */
export async function appendPdf(bytes, other) {
  const doc = await load(bytes);
  const source = await load(other);
  const pages = await doc.copyPages(source, source.getPageIndices());
  pages.forEach((page) => doc.addPage(page));
  return { bytes: await doc.save(), added: pages.length };
}

/** Parses "1-3, 5, 8-" style input into sorted zero-based indices. Throws on bad input. */
export function parsePageRange(input, pageCount) {
  const picked = new Set();
  for (const part of input.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d+)?\s*(-)?\s*(\d+)?$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new Error(`"${part}" is not a page or range.`);
    const start = m[1] ? Number(m[1]) : 1;
    const end = m[2] ? (m[3] ? Number(m[3]) : pageCount) : start;
    if (start < 1 || end > pageCount || start > end) throw new Error(`"${part}" is outside 1-${pageCount}.`);
    for (let p = start; p <= end; p++) picked.add(p - 1);
  }
  if (!picked.size) throw new Error('Enter at least one page.');
  return [...picked].sort((a, b) => a - b);
}
