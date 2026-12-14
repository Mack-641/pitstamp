// Annotation model + on-page editing overlay.
//
// Every annotation stores its geometry in "page units": PDF points in the
// page's displayed orientation, origin at the top-left. That makes the overlay
// independent of zoom (each page has an SVG whose viewBox is in page units) and
// maps cleanly to PDF space at save time (see export.js).
//
//   highlight { rects: [{x,y,w,h}], color }
//   text      { x, y, text, size, color }          (y = top of first line)
//   ink       { pts: [[x,y],...], color, width }
//   rect / ellipse / check / cross { x, y, w, h, color, width }
//   line / arrow           { x1, y1, x2, y2, color, width }
//   note      { x, y, text, color }
//   sig       { x, y, w, h, src }                   (src = PNG data URL)

const NS = 'http://www.w3.org/2000/svg';
const FONT = 'Helvetica, Arial, sans-serif';
// Text that Helvetica (WinAnsi) cannot encode is shown and saved in the bundled DejaVu Sans.
const UNICODE_FONT = '"Pitstamp Sans", "DejaVu Sans", sans-serif';
const WINANSI_EXTRA = '\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178';
export function needsUnicode(text) {
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (!(c === 10 || (c >= 32 && c <= 126) || (c >= 160 && c <= 255) || WINANSI_EXTRA.includes(ch))) return true;
  }
  return false;
}
const fontFamily = (text) => (needsUnicode(text) ? UNICODE_FONT : FONT);
export const LINE_HEIGHT = 1.2;
export const ASCENT = 0.9;
export const NOTE_SIZE = 18;

const DRAG_TOOLS = new Set(['ink', 'rect', 'ellipse', 'line', 'arrow']);
const BOX_TYPES = new Set(['rect', 'ellipse', 'check', 'cross', 'sig']);
export const DEFAULT_SETTINGS = () => ({ colors: { highlight: '#ffd400', note: '#ffd400', text: '#111111', shape: '#d32f2f' }, width: 2, size: 12 });
const colorGroup = (type) => (type === 'date' ? 'text' : ['highlight', 'note', 'text'].includes(type) ? type : 'shape');

let measureCtx;
export function textSize(a) {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  measureCtx.font = `${a.size}px ${fontFamily(a.text)}`;
  const lines = a.text.split('\n');
  return {
    w: Math.max(a.size, ...lines.map((l) => measureCtx.measureText(l).width)),
    h: lines.length * a.size * LINE_HEIGHT,
  };
}

/** The two strokes of a cross mark (the opposite of a tick). */
export function crossStrokes(a) {
  const m = 0.14;
  return [
    [[a.x + a.w * m, a.y + a.h * m], [a.x + a.w * (1 - m), a.y + a.h * (1 - m)]],
    [[a.x + a.w * (1 - m), a.y + a.h * m], [a.x + a.w * m, a.y + a.h * (1 - m)]],
  ];
}

export function checkPoints(a) {
  return [
    [a.x + a.w * 0.1, a.y + a.h * 0.55],
    [a.x + a.w * 0.4, a.y + a.h * 0.88],
    [a.x + a.w * 0.92, a.y + a.h * 0.12],
  ];
}

export function arrowHead(x1, y1, x2, y2, width) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const len = Math.max(8, width * 4);
  const spread = 0.45;
  return [
    [x2 - len * Math.cos(angle - spread), y2 - len * Math.sin(angle - spread)],
    [x2, y2],
    [x2 - len * Math.cos(angle + spread), y2 - len * Math.sin(angle + spread)],
  ];
}

export function bbox(a) {
  const fromPoints = (pts) => {
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  };
  switch (a.type) {
    case 'highlight':
      return fromPoints(a.rects.flatMap((r) => [[r.x, r.y], [r.x + r.w, r.y + r.h]]));
    case 'text':
      return { x: a.x, y: a.y, ...textSize(a) };
    case 'ink':
      return fromPoints(a.pts);
    case 'line':
    case 'arrow':
      return fromPoints([[a.x1, a.y1], [a.x2, a.y2]]);
    case 'note':
      return { x: a.x, y: a.y, w: NOTE_SIZE, h: NOTE_SIZE };
    default:
      return { x: a.x, y: a.y, w: a.w, h: a.h };
  }
}

function translate(a, dx, dy) {
  switch (a.type) {
    case 'highlight':
      for (const r of a.rects) { r.x += dx; r.y += dy; }
      break;
    case 'ink':
      for (const p of a.pts) { p[0] += dx; p[1] += dy; }
      break;
    case 'line':
    case 'arrow':
      a.x1 += dx; a.y1 += dy; a.x2 += dx; a.y2 += dy;
      break;
    default:
      a.x += dx; a.y += dy;
  }
}

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

/** Merges per-glyph selection rects into one rect per run of text on a line. */
export function mergeLineRects(rects) {
  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  const out = [];
  for (const r of sorted) {
    const hit = out.find((o) => {
      const overlap = Math.min(o.y + o.h, r.y + r.h) - Math.max(o.y, r.y);
      const sameLine = overlap > 0.5 * Math.min(o.h, r.h);
      const near = r.x <= o.x + o.w + 2 * o.h && r.x + r.w >= o.x - 2 * o.h;
      return sameLine && near;
    });
    if (!hit) { out.push({ ...r }); continue; }
    const x2 = Math.max(hit.x + hit.w, r.x + r.w);
    const y2 = Math.max(hit.y + hit.h, r.y + r.h);
    hit.x = Math.min(hit.x, r.x);
    hit.y = Math.min(hit.y, r.y);
    hit.w = x2 - hit.x;
    hit.h = y2 - hit.y;
  }
  return out;
}

export class Annotator {
  /**
   * @param {object} opts
   * @param {HTMLElement} opts.viewer   container holding the .page elements
   * @param {() => Array}  opts.getPages returns page views ({ el, svg, width, height })
   * @param {() => void}   opts.onChange called after every edit
   * @param {() => void}   opts.onState  called when tool/selection/undo state changes
   * @param {object}       opts.settings shared { colors, width, size } (same object for every tab)
   * @param {Function}    [opts.snap]    (pageView, point) => baseline y of a form line near the point, or null
   */
  constructor({ viewer, getPages, onChange, onState, settings, snap }) {
    this.viewer = viewer;
    this.getPages = getPages;
    this.onChange = onChange;
    this.onState = onState;
    this.annots = [];
    this.tool = 'select';
    this.selectedId = null;
    this.settings = settings;
    this.snap = snap;
    this.undoStack = [];
    this.redoStack = [];
    this.draft = null;
    this.pendingSig = null;
    this.nextId = 1;

    this.listeners = new AbortController();
    const { signal } = this.listeners;
    viewer.addEventListener('pointerdown', (e) => this.#onDown(e), { signal });
    viewer.addEventListener('dblclick', (e) => this.#onDoubleClick(e), { signal });
    document.addEventListener('pointerup', () => {
      if (this.tool === 'highlight' && !this.drag && viewer.isConnected && !viewer.hidden) this.#highlightSelection();
    }, { signal });
  }

  get colors() { return this.settings.colors; }
  get width() { return this.settings.width; }
  get size() { return this.settings.size; }

  destroy() {
    this.listeners.abort();
  }

  /** Replaces all annotations (used when importing from a saved file or after page edits). */
  setAnnots(annots, { keepHistory = false } = {}) {
    this.#closeEditor();
    this.annots = annots.map((a) => ({ ...a, id: `a${this.nextId++}` }));
    if (this.annots.some((x) => x.text && needsUnicode(x.text))) this.#loadUnicodeFont();
    if (!keepHistory) {
      this.undoStack = [];
      this.redoStack = [];
    }
    this.selectedId = null;
    this.renderAll();
    this.onState();
  }

  /** Re-homes annotations after pages were deleted or reordered. `map(oldIndex)` returns the new index or null. */
  remapPages(map) {
    this.annots = this.annots.flatMap((a) => {
      const page = map(a.page);
      return page === null ? [] : [{ ...a, page }];
    });
  }

  /** Keeps annotations in place on the paper when a page is turned 90 degrees clockwise. */
  rotatePage(pageIndex, oldHeight) {
    const turn = (x, y) => [oldHeight - y, x];
    for (const a of this.annots) {
      if (a.page !== pageIndex) continue;
      if (a.type === 'ink') a.pts = a.pts.map(([x, y]) => turn(x, y));
      else if (a.type === 'line' || a.type === 'arrow') {
        [a.x1, a.y1] = turn(a.x1, a.y1);
        [a.x2, a.y2] = turn(a.x2, a.y2);
      } else if (a.type === 'highlight') {
        a.rects = a.rects.map((r) => ({ x: oldHeight - r.y - r.h, y: r.x, w: r.h, h: r.w }));
      } else if (a.type === 'rect' || a.type === 'ellipse') {
        Object.assign(a, { x: oldHeight - a.y - a.h, y: a.x, w: a.h, h: a.w });
      } else {
        // Text, notes, check marks and signatures stay upright: move their centre.
        const b = bbox(a);
        const [cx, cy] = turn(b.x + b.w / 2, b.y + b.h / 2);
        a.x = cx - b.w / 2;
        a.y = cy - b.h / 2;
      }
    }
  }

  // ---- public API -------------------------------------------------------

  get selected() {
    return this.annots.find((a) => a.id === this.selectedId) ?? null;
  }

  get currentColor() {
    const type = this.selected?.type ?? this.tool;
    return this.colors[colorGroup(type)];
  }

  reset() {
    this.#closeEditor();
    this.annots = [];
    this.undoStack = [];
    this.redoStack = [];
    this.selectedId = null;
    this.onState();
  }

  setTool(tool) {
    this.#closeEditor();
    this.tool = tool;
    if (tool !== 'sig') this.pendingSig = null;
    if (tool !== 'select') this.select(null);
    this.viewer.dataset.tool = tool;
    this.onState();
  }

  /** Arms the next click on a page to drop this signature image. */
  placeSignature(src, aspect) {
    this.pendingSig = { src, aspect };
    this.setTool('sig');
  }

  setColor(color) {
    const a = this.selected;
    this.colors[colorGroup(a?.type ?? this.tool)] = color;
    if (a && a.type !== 'sig') this.#mutate(() => { a.color = color; });
    this.onState();
  }

  setWidth(width) {
    this.settings.width = width;
    const a = this.selected;
    if (a && 'width' in a) this.#mutate(() => { a.width = width; });
  }

  setSize(size) {
    this.settings.size = size;
    const a = this.selected;
    if (a?.type === 'text') this.#mutate(() => { a.size = size; });
  }

  select(id) {
    if (this.selectedId === id) return;
    const pages = new Set([this.selected?.page]);
    this.selectedId = id;
    pages.add(this.selected?.page);
    for (const p of pages) if (p !== undefined) this.render(p);
    this.onState();
  }

  deleteSelected() {
    const a = this.selected;
    if (!a) return;
    this.#mutate(() => {
      this.annots = this.annots.filter((x) => x !== a);
      this.selectedId = null;
    });
  }

  /** Moves the selection by (dx, dy) page units, keeping it on its page. Returns false if nothing is selected. */
  nudge(dx, dy) {
    const a = this.selected;
    const pv = a && this.getPages()[a.page];
    if (!pv) return false;
    const b = bbox(a);
    dx = Math.min(pv.width - b.x - b.w, Math.max(-b.x, dx));
    dy = Math.min(pv.height - b.y - b.h, Math.max(-b.y, dy));
    if (dx || dy) this.#mutate(() => translate(a, dx, dy));
    return true;
  }

  undo() { this.#timeTravel(this.undoStack, this.redoStack); }
  redo() { this.#timeTravel(this.redoStack, this.undoStack); }

  /** Redraws the overlay of one page. */
  render(pageIndex) {
    const pv = this.getPages()[pageIndex];
    if (!pv) return;
    const scale = pv.el.clientWidth / pv.width || 1;
    const nodes = this.annots.filter((a) => a.page === pageIndex).map((a) => this.#draw(a));
    if (this.draft?.page === pageIndex) nodes.push(this.#draw(this.draft));
    const sel = this.selected;
    if (sel?.page === pageIndex && !sel.editing) nodes.push(...this.#drawSelection(sel, scale));
    pv.svg.replaceChildren(...nodes);
  }

  renderAll() {
    this.getPages().forEach((_, i) => this.render(i));
  }

  // ---- history ----------------------------------------------------------

  #snapshot() {
    return JSON.stringify(this.annots);
  }

  #pushUndo() {
    this.undoStack.push(this.#snapshot());
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
  }

  #mutate(fn) {
    this.#pushUndo();
    fn();
    this.#changed();
  }

  #changed() {
    this.renderAll();
    this.onChange();
    this.onState();
  }

  #timeTravel(from, to) {
    if (!from.length) return;
    this.#closeEditor();
    const entry = from.pop();
    // A whole-document step (page edit, restore original) is replayed by the document itself.
    if (typeof entry !== 'string') { this.onDocStep?.(entry, to); return; }
    to.push(this.#snapshot());
    this.annots = JSON.parse(entry);
    this.selectedId = null;
    this.#changed();
  }

  /** The annotations as an undo step (a string), for whole-document undo steps. */
  snapshot() { return this.#snapshot(); }

  /**
   * Records a whole-document undo step: `{ bytes, annots }` as they were before the change.
   * Only a few are kept (each holds a copy of the file); older history goes with them.
   */
  pushDocStep(step) {
    this.undoStack.push(step);
    this.redoStack = [];
    const docSteps = this.undoStack.map((e, i) => (typeof e === 'string' ? -1 : i)).filter((i) => i >= 0);
    if (docSteps.length > 6) this.undoStack.splice(0, docSteps[docSteps.length - 7] + 1);
    this.onState();
  }

  /** After a save, placed signatures are part of the page: undo must not bring them back as a second copy. */
  forgetSignaturesInHistory() {
    const strip = (entry) => (typeof entry === 'string' ? JSON.stringify(JSON.parse(entry).filter((x) => x.type !== 'sig')) : entry);
    this.undoStack = this.undoStack.map(strip);
    this.redoStack = this.redoStack.map(strip);
  }

  #add(annot) {
    const a = { id: `a${this.nextId++}`, ...annot };
    this.annots.push(a);
    return a;
  }

  // ---- drawing ----------------------------------------------------------

  #draw(a) {
    const g = svg('g', a.id ? { 'data-id': a.id } : {});
    const stroke = { fill: 'none', stroke: a.color, 'stroke-width': a.width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    // Invisible fat stroke so thin shapes are easy to grab.
    const withHit = (tag, attrs) => {
      const hitWidth = Math.max(12, (a.width ?? 1) + 8);
      g.append(svg(tag, { ...attrs, ...stroke }), svg(tag, { ...attrs, fill: 'none', stroke: 'transparent', 'stroke-width': hitWidth, class: 'hs' }));
    };
    const path = (pts) => `M${pts.map((p) => `${p[0]} ${p[1]}`).join('L')}`;

    switch (a.type) {
      case 'highlight':
        for (const r of a.rects) {
          g.append(svg('rect', { x: r.x, y: r.y, width: r.w, height: r.h, fill: a.color, 'fill-opacity': 0.4, class: 'ha' }));
        }
        break;
      case 'text': {
        if (a.editing) break;
        const box = bbox(a);
        g.append(svg('rect', { x: box.x, y: box.y, width: box.w, height: box.h, fill: 'transparent', class: 'ha' }));
        const text = svg('text', { 'font-family': fontFamily(a.text), 'font-size': a.size, fill: a.color });
        a.text.split('\n').forEach((line, i) => {
          text.append(svg('tspan', { x: a.x, y: a.y + a.size * ASCENT + i * a.size * LINE_HEIGHT }, line));
        });
        g.append(text);
        break;
      }
      case 'ink':
        withHit('path', { d: path(a.pts) });
        break;
      case 'rect':
        withHit('rect', { x: a.x, y: a.y, width: a.w, height: a.h });
        break;
      case 'ellipse':
        withHit('ellipse', { cx: a.x + a.w / 2, cy: a.y + a.h / 2, rx: a.w / 2, ry: a.h / 2 });
        break;
      case 'check':
        withHit('path', { d: path(checkPoints(a)) });
        break;
      case 'cross':
        withHit('path', { d: crossStrokes(a).map(path).join(' ') });
        break;
      case 'line':
      case 'arrow':
        withHit('line', { x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2 });
        if (a.type === 'arrow') withHit('path', { d: path(arrowHead(a.x1, a.y1, a.x2, a.y2, a.width)) });
        break;
      case 'note': {
        const s = NOTE_SIZE;
        const title = svg('title');
        title.textContent = a.text;
        g.append(
          svg('rect', { x: a.x, y: a.y, width: s, height: s, rx: 2, fill: a.color, stroke: '#00000099', 'stroke-width': 0.8, class: 'ha' }, title),
          svg('path', { d: `M${a.x + 4} ${a.y + 6}h${s - 8}M${a.x + 4} ${a.y + 9.5}h${s - 8}M${a.x + 4} ${a.y + 13}h${s - 12}`, stroke: '#00000099', 'stroke-width': 1, fill: 'none' }),
        );
        break;
      }
      case 'sig':
        g.append(svg('image', { href: a.src, x: a.x, y: a.y, width: a.w, height: a.h, preserveAspectRatio: 'none', class: 'ha' }));
        break;
    }
    return g;
  }

  #drawSelection(a, scale) {
    const pad = 3 / scale;
    const r = 5 / scale;
    const b = bbox(a);
    const nodes = [svg('rect', { class: 'selbox', x: b.x - pad, y: b.y - pad, width: b.w + 2 * pad, height: b.h + 2 * pad })];
    const handle = (name, x, y) => nodes.push(svg('circle', { class: 'handle', 'data-handle': name, cx: x, cy: y, r }));
    if (BOX_TYPES.has(a.type)) handle('se', a.x + a.w, a.y + a.h);
    if (a.type === 'line' || a.type === 'arrow') {
      handle('p1', a.x1, a.y1);
      handle('p2', a.x2, a.y2);
    }
    return nodes;
  }

  // ---- pointer handling -------------------------------------------------

  #pageOf(target) {
    const el = target.closest?.('.page');
    return el ? this.getPages()[Number(el.dataset.pageNumber) - 1] : null;
  }

  /** Client coordinates -> page units, clamped to the page. */
  #point(pv, e) {
    const box = pv.el.getBoundingClientRect();
    const k = pv.width / box.width;
    return {
      x: Math.min(pv.width, Math.max(0, (e.clientX - box.left) * k)),
      y: Math.min(pv.height, Math.max(0, (e.clientY - box.top) * k)),
    };
  }

  #onDown(e) {
    if (e.button !== 0 || this.tool === 'pan' || e.target.closest('.annot-editor')) return;
    const pv = this.#pageOf(e.target);
    if (!pv) { this.select(null); return; }
    const pt = this.#point(pv, e);
    const page = pv.index;
    const color = this.colors[colorGroup(this.tool)];

    if (this.tool === 'select') {
      const handle = e.target.closest('[data-handle]')?.dataset.handle;
      const id = e.target.closest('[data-id]')?.dataset.id;
      if (handle && this.selected) {
        e.preventDefault();
        this.#startDrag(pv, pt, (p) => this.#resize(this.selected, handle, p));
      } else if (id) {
        e.preventDefault();
        this.select(id);
        let last = pt;
        this.#startDrag(pv, pt, (p) => {
          translate(this.selected, p.x - last.x, p.y - last.y);
          last = p;
        });
      } else {
        this.select(null);
      }
      return;
    }

    if (this.tool === 'highlight') {
      // Over text: let the browser select, we convert the selection on pointerup.
      if (e.target.closest('.textLayer') && e.target.tagName === 'SPAN') return;
      e.preventDefault();
      const rect = { x: pt.x, y: pt.y, w: 0, h: 0 };
      this.draft = { type: 'highlight', page, color, rects: [rect] };
      this.#startDraft(pv, (p) => {
        rect.x = Math.min(pt.x, p.x); rect.y = Math.min(pt.y, p.y);
        rect.w = Math.abs(p.x - pt.x); rect.h = Math.abs(p.y - pt.y);
      }, () => rect.w > 3 && rect.h > 3);
      return;
    }

    e.preventDefault();
    if (DRAG_TOOLS.has(this.tool)) {
      const base = { type: this.tool, page, color, width: this.width };
      if (this.tool === 'ink') {
        this.draft = { ...base, pts: [[pt.x, pt.y]] };
        this.#startDraft(pv, (p) => this.draft.pts.push([p.x, p.y]), () => this.draft.pts.length > 1);
      } else if (this.tool === 'line' || this.tool === 'arrow') {
        this.draft = { ...base, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
        this.#startDraft(pv, (p) => { this.draft.x2 = p.x; this.draft.y2 = p.y; },
          () => Math.hypot(this.draft.x2 - pt.x, this.draft.y2 - pt.y) > 3);
      } else {
        this.draft = { ...base, x: pt.x, y: pt.y, w: 0, h: 0 };
        this.#startDraft(pv, (p) => {
          Object.assign(this.draft, { x: Math.min(pt.x, p.x), y: Math.min(pt.y, p.y), w: Math.abs(p.x - pt.x), h: Math.abs(p.y - pt.y) });
        }, () => this.draft.w > 3 && this.draft.h > 3);
      }
      return;
    }

    // Click-to-place tools.
    if (this.tool === 'text' || this.tool === 'date') {
      this.#closeEditor();
      // Sit the text on a nearby form line if there is one, otherwise centre it on the click.
      const baseline = this.snap?.(pv, pt);
      const y = baseline != null ? baseline - 2 - this.size * ASCENT : pt.y - this.size * 0.6;
      const a = { id: `a${this.nextId++}`, type: 'text', page, x: pt.x, y, text: '', size: this.size, color };
      if (this.tool === 'date') {
        a.text = new Date().toLocaleDateString();
        a.x = Math.max(0, Math.min(a.x, pv.width - textSize(a).w - 2));
        this.#mutate(() => this.annots.push(a));
      } else {
        this.#openEditor(a, true);
      }
    } else if (this.tool === 'note') {
      this.#closeEditor();
      const a = { id: `a${this.nextId++}`, type: 'note', page, x: pt.x - NOTE_SIZE / 2, y: pt.y - NOTE_SIZE / 2, text: '', color };
      this.#openEditor(a, true);
    } else if (this.tool === 'check' || this.tool === 'cross') {
      const s = 16;
      this.#mutate(() => this.#add({ type: this.tool, page, x: pt.x - s / 2, y: pt.y - s / 2, w: s, h: s, color: this.colors.text, width: 2 }));
    } else if (this.tool === 'sig' && this.pendingSig) {
      const { src, aspect } = this.pendingSig;
      const w = Math.min(170, pv.width * 0.5);
      const h = w / aspect;
      // On a signature line, sit on the line (a little below it, like handwriting); otherwise centre on the click.
      const line = this.snap?.(pv, pt) ?? this.snap?.(pv, { x: pt.x, y: pt.y + 22 });
      const x = Math.max(0, Math.min(pv.width - w, pt.x - w / 2));
      const y = Math.max(0, Math.min(pv.height - h, line != null ? line - h * 0.85 : pt.y - h / 2));
      let a;
      this.#mutate(() => { a = this.#add({ type: 'sig', page, x, y, w, h, src, aspect }); });
      this.setTool('select');
      this.select(a.id);
    }
  }

  #onDoubleClick(e) {
    if (this.tool !== 'select') return;
    const a = this.annots.find((x) => x.id === e.target.closest('[data-id]')?.dataset.id);
    if (a?.type === 'text' || a?.type === 'note') this.#openEditor(a, false);
  }

  /** Generic drag: calls `onMove(point)`; records one undo step if anything moved. */
  #startDrag(pv, start, onMove) {
    let moved = false;
    const before = this.#snapshot();
    const move = (e) => {
      const p = this.#point(pv, e);
      if (!moved && Math.hypot(p.x - start.x, p.y - start.y) < 1) return;
      moved = true;
      onMove(p);
      this.render(pv.index);
    };
    this.drag = true;
    const up = () => {
      window.removeEventListener('pointermove', move);
      this.drag = false;
      if (!moved) return;
      this.undoStack.push(before);
      this.redoStack = [];
      this.#changed();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }

  /** Drag that grows `this.draft`, committing it on release if `isValid()`. */
  #startDraft(pv, onMove, isValid) {
    const move = (e) => {
      onMove(this.#point(pv, e));
      this.render(pv.index);
    };
    this.drag = true;
    const up = () => {
      window.removeEventListener('pointermove', move);
      this.drag = false;
      const draft = this.draft;
      const valid = isValid();
      this.draft = null;
      if (valid) this.#mutate(() => this.#add(draft));
      else this.render(pv.index);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }

  #resize(a, handle, p) {
    if (handle === 'p1') { a.x1 = p.x; a.y1 = p.y; return; }
    if (handle === 'p2') { a.x2 = p.x; a.y2 = p.y; return; }
    a.w = Math.max(6, p.x - a.x);
    if (a.type === 'sig') a.h = a.w / a.aspect;
    else if (a.type === 'check' || a.type === 'cross') a.h = a.w;
    else a.h = Math.max(6, p.y - a.y);
  }

  // ---- text selection -> highlight ---------------------------------------

  #highlightSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const byPage = new Map();
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      const root = range.commonAncestorContainer;
      const walker = document.createTreeWalker(root.nodeType === Node.TEXT_NODE ? root.parentNode : root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!range.intersectsNode(node) || !node.parentElement.closest('.textLayer')) continue;
        const pv = this.#pageOf(node.parentElement);
        if (!pv) continue;
        const part = document.createRange();
        part.setStart(node, node === range.startContainer ? range.startOffset : 0);
        part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
        const box = pv.el.getBoundingClientRect();
        const k = pv.width / box.width;
        for (const r of part.getClientRects()) {
          if (r.width < 0.5 || r.height < 0.5) continue;
          if (!byPage.has(pv.index)) byPage.set(pv.index, []);
          byPage.get(pv.index).push({ x: (r.left - box.left) * k, y: (r.top - box.top) * k, w: r.width * k, h: r.height * k });
        }
      }
    }
    sel.removeAllRanges();
    if (!byPage.size) return;
    this.#mutate(() => {
      for (const [page, rects] of byPage) {
        this.#add({ type: 'highlight', page, color: this.colors.highlight, rects: mergeLineRects(rects) });
      }
    });
  }

  // ---- inline text editor -------------------------------------------------

  #openEditor(a, isNew) {
    this.#closeEditor();
    const pv = this.getPages()[a.page];
    const scale = pv.el.clientWidth / pv.width;
    const ta = document.createElement('textarea');
    ta.className = `annot-editor ${a.type === 'note' ? 'note' : ''}`;
    ta.value = a.text;
    ta.spellcheck = false;
    const isNote = a.type === 'note';
    const startX = a.x;
    const fit = () => {
      if (isNote) return;
      ta.style.fontFamily = fontFamily(ta.value);
      if (needsUnicode(ta.value)) this.#loadUnicodeFont(fit);
      const { w, h } = textSize({ text: ta.value || ' ', size: a.size });
      if (isNew) {
        // Text started near the right edge moves left as it grows, so it stays on the page.
        a.x = Math.max(0, Math.min(startX, pv.width - w - 2));
        ta.style.left = `${a.x * scale}px`;
      }
      ta.style.width = `${(w + a.size) * scale}px`;
      ta.style.height = `${h * scale}px`;
    };
    if (isNote) {
      Object.assign(ta.style, { left: `${(a.x + NOTE_SIZE + 4) * scale}px`, top: `${a.y * scale}px`, width: '200px', height: '110px' });
      ta.placeholder = 'Note';
    } else {
      Object.assign(ta.style, { left: `${a.x * scale}px`, top: `${a.y * scale}px`, fontSize: `${a.size * scale}px`, color: a.color });
      fit();
    }
    ta.addEventListener('input', fit);
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) this.#closeEditor();
    });
    ta.addEventListener('blur', () => { if (this.editor?.ta === ta) this.#closeEditor(); });
    a.editing = true;
    this.editor = { ta, a, isNew };
    pv.el.append(ta);
    this.render(a.page);
    // Focus after the current pointer event, or the click would blur it again.
    setTimeout(() => ta.focus({ preventScroll: true }), 0);
  }

  /** Loads the bundled Unicode font once, then re-measures (widths change when it arrives). */
  #loadUnicodeFont(then) {
    if (Annotator.unicodeFont) return;
    Annotator.unicodeFont = document.fonts.load('12px "Pitstamp Sans"').then(() => { then?.(); this.renderAll(); }).catch(() => {});
  }

  /** Commits the open editor. Returns true if one was open. */
  #closeEditor() {
    const ed = this.editor;
    if (!ed) return false;
    this.editor = null;
    const { ta, a, isNew } = ed;
    const text = ta.value.replace(/\s+$/, '');
    ta.remove();
    delete a.editing;
    if (isNew) {
      if (text) this.#mutate(() => { a.text = text; this.annots.push(a); });
      else this.render(a.page);
    } else if (text !== a.text) {
      this.#mutate(() => {
        if (text) a.text = text;
        else this.annots = this.annots.filter((x) => x !== a);
      });
    } else {
      this.render(a.page);
    }
    return true;
  }
}
