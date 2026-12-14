// One open document (one tab): PDF.js rendering, zoom, navigation, find,
// thumbnails, outline, and the bridge between the annotator and the saved file.

import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.mjs?url';
import { Annotator, mergeLineRects } from './annots.js';
import { buildPdf, extractAnnots } from './export.js';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const ASSETS = new URL('pdfjs/', document.baseURI).href;
const DOC_OPTIONS = {
  cMapUrl: `${ASSETS}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${ASSETS}standard_fonts/`,
  wasmUrl: `${ASSETS}wasm/`,
  iccUrl: `${ASSETS}iccs/`,
  isEvalSupported: false,
  enableXfa: false,
};
const SVG_NS = 'http://www.w3.org/2000/svg';
const MIN_SCALE = 0.25;
const MAX_SCALE = 5;
const MAX_CANVAS_PIXELS = 16_000_000;

/** Opens bytes with PDF.js without any UI (used for printing). */
export const openRaw = (bytes) => pdfjs.getDocument({ ...DOC_OPTIONS, data: bytes }).promise;

class PageView {
  constructor(doc, page, index) {
    this.doc = doc;
    this.page = page;
    this.index = index;
    const vp = page.getViewport({ scale: 1 });
    this.vp1 = vp;
    this.width = vp.width;
    this.height = vp.height;
    this.renderedScale = 0;
    this.generation = 0;

    this.el = document.createElement('div');
    this.el.className = 'page';
    this.el.dataset.pageNumber = index + 1;
    const layer = (cls) => {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', cls);
      svg.setAttribute('viewBox', `0 0 ${vp.width} ${vp.height}`);
      svg.setAttribute('preserveAspectRatio', 'none');
      return svg;
    };
    this.findSvg = layer('findLayer');
    this.svg = layer('overlay');
    this.el.append(this.findSvg, this.svg);
    this.layout();
  }

  layout() {
    const { scale } = this.doc;
    this.el.style.width = `${Math.floor(this.width * scale)}px`;
    this.el.style.height = `${Math.floor(this.height * scale)}px`;
    this.el.style.setProperty('--scale-factor', scale);
  }

  async render() {
    const { doc } = this;
    if (this.renderedScale === doc.scale) return;
    const scale = doc.scale;
    const generation = ++this.generation;
    this.renderTask?.cancel();
    const viewport = this.page.getViewport({ scale });

    // Canvas: render at device resolution, capped so huge zooms stay within memory.
    let ratio = window.devicePixelRatio || 1;
    const pixels = viewport.width * viewport.height * ratio * ratio;
    if (pixels > MAX_CANVAS_PIXELS) ratio *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    // PDF.js draws each form widget's own appearance (e.g. the document's
    // check mark style) into small canvases that the annotation layer reuses.
    const annotationCanvasMap = new Map();
    this.renderTask = this.page.render({
      canvas,
      annotationCanvasMap,
      viewport,
      transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS,
    });
    try {
      await this.renderTask.promise;
    } catch (err) {
      if (err?.name === 'RenderingCancelledException') return;
      throw err;
    }
    if (generation !== this.generation) return;

    // Text layer (selection, highlighting, find).
    const textDiv = document.createElement('div');
    textDiv.className = 'textLayer';
    const textLayer = new pdfjs.TextLayer({ textContentSource: this.page.streamTextContent(), container: textDiv, viewport });
    // Annotation layer (links, existing comments, interactive form fields).
    const annotDiv = document.createElement('div');
    annotDiv.className = 'annotationLayer';
    const [annotations] = await Promise.all([this.page.getAnnotations({ intent: 'display' }), textLayer.render()]);
    if (generation !== this.generation) return;
    const shared = {
      div: annotDiv,
      page: this.page,
      viewport: viewport.clone({ dontFlip: true }),
      linkService: doc.linkService,
      annotationStorage: doc.pdf.annotationStorage,
      annotationCanvasMap,
    };
    await new pdfjs.AnnotationLayer(shared).render({
      ...shared,
      annotations,
      renderForms: true,
      enableScripting: false,
      imageResourcesPath: `${ASSETS}images/`,
    });
    if (generation !== this.generation) return;

    this.clear();
    this.el.prepend(canvas, textDiv, annotDiv);
    this.canvas = canvas;
    this.textLayer = textLayer;
    this.renderedScale = scale;
    doc.drawFind(this);
  }

  /** Drops the rendered layers (keeps the annotation and find overlays). */
  clear() {
    for (const node of [...this.el.children]) {
      if (node === this.svg || node === this.findSvg || node.classList.contains('annot-editor')) continue;
      if (node.tagName === 'CANVAS') node.width = node.height = 0;
      node.remove();
    }
    this.canvas = null;
    this.textLayer = null;
    this.renderedScale = 0;
  }
}

export class Doc {
  /**
   * @param {object} env shared services from the app shell:
   *   scroller, sidePages, sideOutline (elements), settings (annotation defaults),
   *   askText(message, {password}), openExternal(url), onState(doc), onError(err)
   */
  constructor(env) {
    this.env = env;
    this.pdf = null;
    this.bytes = null;   // the file as loaded/saved, without Pitstamp's own annotations
    this.path = null;
    this.name = '';
    this.pages = [];
    this.scale = 1;
    this.zoomMode = 'width';
    this.dirty = false;
    this.hasSignature = false;
    this.scrollTop = 0;
    this.active = false;
    this.search = { query: '', matches: [], index: -1, token: 0 };

    const div = (cls, parent) => {
      const el = document.createElement('div');
      el.className = cls;
      el.hidden = true;
      parent.append(el);
      return el;
    };
    this.viewer = div('pdfViewer', env.scroller);
    this.viewer.dataset.tool = 'select';
    this.thumbs = div('thumbList', env.sidePages);
    this.outline = div('outlineList', env.sideOutline);

    this.annotator = new Annotator({
      viewer: this.viewer,
      getPages: () => this.pages,
      onChange: () => this.setDirty(true),
      onState: () => env.onState(this),
      settings: env.settings,
      snap: (pv, pt) => this.#snapToLine(pv, pt),
    });
    this.annotator.onDocStep = (step, otherStack) => this.replayDocStep(step, otherStack).catch(env.onError);

    this.pageObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const pv = this.pages[Number(entry.target.dataset.pageNumber) - 1];
        if (!pv) continue;
        pv.visible = entry.isIntersecting;
        if (pv.visible) pv.render().catch(env.onError);
        else { pv.generation++; pv.renderTask?.cancel(); pv.clear(); }
      }
    }, { root: env.scroller, rootMargin: '150% 0px' });

    this.thumbObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting || entry.target.dataset.done) continue;
        entry.target.dataset.done = '1';
        const pv = this.pages[Number(entry.target.dataset.page) - 1];
        const canvas = entry.target.querySelector('canvas');
        pv.page.render({ canvas, viewport: pv.page.getViewport({ scale: canvas.width / pv.width }) }).promise.catch(() => {});
      }
    }, { root: env.sidePages, rootMargin: '300px 0px' });

    // The minimal interface PDF.js's annotation layer needs for links.
    const doc = this;
    this.linkService = {
      eventBus: null,
      externalLinkEnabled: true,
      isInPresentationMode: false,
      get pagesCount() { return doc.pages.length; },
      getDestinationHash: () => '#',
      getAnchorUrl: () => '#',
      addLinkAttributes(link, url) {
        // No href: a middle-click or "open in new window" must never load a
        // web page inside the app. The link only ever asks, then opens the browser.
        link.removeAttribute('href');
        link.setAttribute('role', 'link');
        link.tabIndex = 0;
        link.title = url;
        link.onclick = (e) => { e.preventDefault(); env.openExternal(url); };
        link.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); env.openExternal(url); } };
      },
      goToDestination: (dest) => this.goToDestination(dest),
      executeNamedAction: (action) => {
        const current = this.currentPage();
        const target = { NextPage: current + 1, PrevPage: current - 1, FirstPage: 1, LastPage: this.pages.length }[action];
        if (target) this.goToPage(target);
      },
      executeSetOCGState() {},
      getAttachmentContent: () => null,
    };
  }

  // ---- lifecycle ----------------------------------------------------------

  async #open(bytes, name) {
    const task = pdfjs.getDocument({ ...DOC_OPTIONS, data: bytes.slice(), password: this.password });
    task.onPassword = async (update, reason) => {
      const wrong = reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD;
      const password = await this.env.askText(wrong ? 'Wrong password. Try again:' : `"${name}" is password-protected. Enter the password:`, { password: true });
      if (password === null) task.destroy();
      else { this.password = password; update(password); }
    };
    try {
      return await task.promise;
    } catch (err) {
      if (err?.name !== 'PasswordException' && !/destroyed/i.test(err?.message)) {
        this.env.onError(new Error(`Could not open ${name}: ${err.message}`));
      }
      return null;
    }
  }

  /**
   * Loads (or reloads) the document.
   *   keepView  keep the current page and zoom (reload after save / page edit)
   *   view      { page, zoomMode, scale } to restore (remembered from last time)
   *   annots    annotations to keep instead of importing from the file
   */
  async load({ bytes, path = null, name = 'document.pdf' }, { keepView = false, view = null, annots = null, keepHistory = false } = {}) {
    if (!keepView) { this.original = bytes; this.touched = false; } // the file exactly as first opened, for "Restore original"
    let pdf = await this.#open(bytes, name);
    if (!pdf) return false;
    let imported = annots;
    let info = {};
    try { ({ info } = await pdf.getMetadata()); } catch { /* no metadata: nothing to import */ }
    if (!imported) {
      imported = [];
      try {
        // PDF.js exposes non-standard Info entries as a Map (a plain object in older versions).
        const custom = info?.Custom;
        if (['Pitstamp', 'Inkwren', 'LitePDF'].some((key) => (custom instanceof Map ? custom.has(key) : custom?.[key]))) {
          const extracted = await extractAnnots(bytes);
          if (extracted.annots.length) {
            const stripped = await this.#open(extracted.bytes, name);
            if (stripped) {
              pdf.loadingTask.destroy();
              pdf = stripped;
              bytes = extracted.bytes;
              imported = extracted.annots;
            }
          }
        }
      } catch (err) {
        console.warn('Could not import existing Pitstamp annotations', err);
      }
    }
    // A reload (after save or a page edit) should leave the view exactly where it was.
    let scroll = null;
    if (keepView && this.pdf) {
      view = { page: this.currentPage(), zoomMode: this.zoomMode, scale: this.scale };
      if (this.active) scroll = { top: this.env.scroller.scrollTop, left: this.env.scroller.scrollLeft };
    }

    this.pageObserver.disconnect();
    this.thumbObserver.disconnect();
    this.pdf?.loadingTask.destroy();
    const pages = [];
    Object.assign(this, { pdf, bytes, path, name, pages, search: { query: '', matches: [], index: -1, token: 0 } });
    this.zoomMode = view?.zoomMode ?? 'width';
    if (view?.scale) this.scale = view.scale;
    for (let i = 1; i <= pdf.numPages; i++) pages.push(new PageView(this, await pdf.getPage(i), i - 1));
    this.applyZoom(false);
    this.viewer.replaceChildren(...pages.map((p) => p.el));
    pages.forEach((p) => this.pageObserver.observe(p.el));
    this.#buildThumbs();
    await this.#buildOutline();
    this.annotator.setAnnots(imported, { keepHistory });

    this.hasSignature = !!info?.IsSignaturesPresent;

    pdf.annotationStorage.onSetModified = () => this.setDirty(true);
    this.dirty = false;
    if (this.active && scroll) {
      this.env.scroller.scrollTop = scroll.top;
      this.env.scroller.scrollLeft = scroll.left;
    } else if (this.active) {
      this.env.scroller.scrollTop = 0;
      if (view?.page) this.goToPage(view.page);
    } else {
      this.pendingPage = view?.page;
    }
    this.env.onState(this);
    return true;
  }

  show() {
    this.active = true;
    for (const el of [this.viewer, this.thumbs, this.outline]) el.hidden = false;
    if (this.zoomMode !== 'custom') this.applyZoom(false);
    if (this.pendingPage) { this.goToPage(this.pendingPage); this.pendingPage = null; }
    else this.env.scroller.scrollTop = this.scrollTop;
  }

  hide() {
    this.scrollTop = this.env.scroller.scrollTop;
    this.active = false;
    for (const el of [this.viewer, this.thumbs, this.outline]) el.hidden = true;
  }

  destroy() {
    clearTimeout(this.renderTimer);
    this.pageObserver.disconnect();
    this.thumbObserver.disconnect();
    this.annotator.destroy();
    this.pdf?.loadingTask.destroy();
    for (const el of [this.viewer, this.thumbs, this.outline]) el.remove();
  }

  setDirty(dirty) {
    this.dirty = dirty;
    if (dirty) this.touched = true;
    this.env.onState(this);
  }

  // ---- saving -------------------------------------------------------------

  /** The document as it should be written: form values + annotations applied. */
  async currentBytes({ flatten = false } = {}) {
    const { annots } = this.annotator;
    const bytes = await this.#formBytes();
    if (!annots.length && !flatten) return bytes;
    return buildPdf(bytes, annots, (page, x, y) => this.pages[page].vp1.convertToPdfPoint(x, y), { flatten });
  }

  /** The loaded file with the form values typed so far written into it (no annotations). */
  async #formBytes() {
    return this.pdf.annotationStorage.size > 0 ? this.pdf.saveDocument() : this.bytes;
  }

  /**
   * Applies a page-level edit. `edit(bytes)` returns the new bytes; `remap(annotator)`
   * moves the unsaved annotations to match. Form values typed so far are kept.
   */
  async editPages(edit, remap) {
    const before = await this.#docStep();
    const bytes = await edit(before.bytes);
    remap?.(this.annotator);
    const annots = this.annotator.annots.map(({ id, ...rest }) => rest);
    await this.load({ bytes, path: this.path, name: this.name }, { keepView: true, annots, keepHistory: true });
    this.annotator.pushDocStep(before);
    this.setDirty(true);
  }

  /** The whole document as it is now (file bytes with form values, plus annotations): one undo step. */
  async #docStep() {
    return { bytes: await this.#formBytes(), annots: this.annotator.snapshot() };
  }

  /** Undo/redo of a whole-document step: swaps the current state with the recorded one. */
  async replayDocStep(step, otherStack) {
    otherStack.push(await this.#docStep());
    const annots = JSON.parse(step.annots).map(({ id, ...rest }) => rest);
    await this.load({ bytes: step.bytes, path: this.path, name: this.name }, { keepView: true, annots, keepHistory: true });
    this.setDirty(true);
  }

  /** Whether the document differs from the file as it was first opened in this session. */
  get canRestoreOriginal() {
    return !!this.original && !!this.touched;
  }

  /** Puts back the file exactly as it was first opened. Undoable; nothing is written until Save. */
  async restoreOriginal() {
    const before = await this.#docStep();
    const original = this.original;
    await this.load({ bytes: original, path: this.path, name: this.name }, { keepView: true, keepHistory: true });
    this.original = original;
    this.annotator.pushDocStep(before);
    this.setDirty(true);
  }

  // ---- navigation & zoom ---------------------------------------------------

  currentPage() {
    const { scroller } = this.env;
    const mid = scroller.scrollTop + scroller.clientHeight / 2;
    const hit = this.pages.find((p) => p.el.offsetTop + p.el.offsetHeight >= mid);
    return hit ? hit.index + 1 : Math.max(1, this.pages.length);
  }

  goToPage(n) {
    const pv = this.pages[Math.min(this.pages.length, Math.max(1, n)) - 1];
    if (pv) this.env.scroller.scrollTop = pv.el.offsetTop - 8;
  }

  async goToDestination(dest) {
    try {
      const explicit = typeof dest === 'string' ? await this.pdf.getDestination(dest) : dest;
      if (!Array.isArray(explicit)) return;
      const ref = explicit[0];
      this.goToPage((typeof ref === 'object' ? await this.pdf.getPageIndex(ref) : ref) + 1);
    } catch { /* broken destination: ignore */ }
  }

  #fitScale(mode) {
    const { scroller } = this.env;
    const widest = Math.max(...this.pages.map((p) => p.width));
    const byWidth = (scroller.clientWidth - 40) / widest;
    if (mode === 'width') return byWidth;
    const tallest = Math.max(...this.pages.map((p) => p.height));
    return Math.min(byWidth, (scroller.clientHeight - 24) / tallest);
  }

  /**
   * Re-lays out the pages at the current zoom. With `keepPosition`, the spot of
   * the page under `focus` ({x, y} inside the scroller; default: its centre)
   * stays where it is on screen.
   */
  applyZoom(keepPosition = true, focus = null) {
    if (!this.pages.length) return;
    const { scroller } = this.env;
    let anchor = null;
    if (keepPosition && this.active) {
      // At the very top of the document, stay at the top unless zooming around the pointer.
      const oy = focus?.y ?? (scroller.scrollTop < 20 ? 0 : scroller.clientHeight / 2);
      const ox = focus?.x ?? scroller.clientWidth / 2;
      const y = scroller.scrollTop + oy;
      const { el } = this.pages.find((p) => p.el.offsetTop + p.el.offsetHeight >= y) ?? this.pages.at(-1);
      anchor = { el, ox, oy, fx: (scroller.scrollLeft + ox - el.offsetLeft) / el.offsetWidth, fy: (y - el.offsetTop) / el.offsetHeight };
    }
    if (this.zoomMode !== 'custom') this.scale = this.#fitScale(this.zoomMode);
    this.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(this.scale * 1000) / 1000));
    for (const pv of this.pages) pv.layout();
    // The old canvases stretch to the new size at once. During a wheel or pinch
    // gesture (many small steps) the sharp re-render waits until it pauses.
    const renderVisible = () => {
      for (const pv of this.pages) if (pv.visible) pv.render().catch(this.env.onError);
    };
    clearTimeout(this.renderTimer);
    if (focus) this.renderTimer = setTimeout(renderVisible, 90);
    else renderVisible();
    if (anchor) {
      const { el, ox, oy, fx, fy } = anchor;
      scroller.scrollTop = el.offsetTop + fy * el.offsetHeight - oy;
      scroller.scrollLeft = el.offsetLeft + fx * el.offsetWidth - ox;
    }
    this.annotator.renderAll();
    this.env.onState(this);
  }

  setZoom(value, focus = null) {
    if (value === 'width' || value === 'page') this.zoomMode = value;
    else { this.zoomMode = 'custom'; this.scale = Number(value); }
    this.applyZoom(true, focus);
  }

  /** Zooms by a factor, optionally around a point ({x, y} inside the scroller). */
  zoomBy(factor, focus = null) {
    this.setZoom(this.scale * factor, focus);
  }

  // ---- sidebar: thumbnails and outline ------------------------------------

  #buildThumbs() {
    const width = 120;
    this.thumbs.replaceChildren(...this.pages.map((pv) => {
      const button = document.createElement('button');
      button.className = 'thumb';
      button.dataset.page = pv.index + 1;
      const canvas = document.createElement('canvas');
      canvas.width = width * 2;
      canvas.height = Math.round((width * 2 * pv.height) / pv.width);
      canvas.style.width = `${width}px`;
      const label = document.createElement('span');
      label.textContent = pv.index + 1;
      button.append(canvas, label);
      button.addEventListener('click', () => this.goToPage(pv.index + 1));
      this.thumbObserver.observe(button);
      return button;
    }));
  }

  async #buildOutline() {
    let outline = null;
    try { outline = await this.pdf.getOutline(); } catch { /* treat as no outline */ }
    this.hasOutline = !!outline?.length;
    const build = (items) => {
      const list = document.createElement('ul');
      for (const item of items) {
        const li = document.createElement('li');
        const button = document.createElement('button');
        button.textContent = item.title || '(untitled)';
        button.addEventListener('click', () => {
          if (item.dest) this.goToDestination(item.dest);
          else if (item.url) this.env.openExternal(item.url);
        });
        li.append(button);
        if (item.items?.length) li.append(build(item.items));
        list.append(li);
      }
      return list;
    };
    this.outline.replaceChildren(...(this.hasOutline ? [build(outline)] : []));
  }

  markCurrentThumb(n) {
    const next = this.thumbs.children[n - 1];
    const previous = this.thumbs.querySelector('.current');
    if (previous === next) return;
    previous?.classList.remove('current');
    if (!next) return;
    next.classList.add('current');
    // Keep the current page's thumbnail in view while the document scrolls.
    const list = this.env.sidePages;
    if (!list.offsetParent) return; // sidebar closed
    const top = next.offsetTop - list.offsetTop;
    if (top < list.scrollTop) list.scrollTop = top - 8;
    else if (top + next.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + next.offsetHeight - list.clientHeight + 8;
  }

  // ---- find ---------------------------------------------------------------

  /** Lower-cased text of a page plus where each text run starts in it. */
  async #pageText(pv) {
    if (pv.text) return pv.text;
    const { items } = await pv.page.getTextContent();
    let text = '';
    const starts = [];
    const lengths = [];
    for (const item of items) {
      if (item.str === undefined) continue;
      starts.push(text.length);
      lengths.push(item.str.length);
      const lower = item.str.toLowerCase();
      text += lower.length === item.str.length ? lower : item.str;
      if (item.hasEOL) text += ' ';
    }
    pv.text = { text, starts, lengths };
    return pv.text;
  }

  /**
   * Finds `query`; with the same query again, steps to the next (dir 1) or
   * previous (dir -1) match. Returns the status text for the toolbar.
   */
  async find(query, dir = 1) {
    const q = query.trim().toLowerCase();
    const s = this.search;
    if (q !== s.query) {
      const token = ++s.token;
      Object.assign(s, { query: q, matches: [], index: -1 });
      if (q) {
        for (const pv of this.pages) {
          const { text } = await this.#pageText(pv);
          if (token !== s.token) return null; // superseded by a newer search
          for (let at = text.indexOf(q); at !== -1; at = text.indexOf(q, at + q.length)) {
            s.matches.push({ page: pv.index, start: at, end: at + q.length });
          }
        }
        const here = this.currentPage() - 1;
        s.index = Math.max(0, s.matches.findIndex((m) => m.page >= here));
      }
    } else if (s.matches.length) {
      s.index = (s.index + dir + s.matches.length) % s.matches.length;
    }
    this.pages.forEach((pv) => this.drawFind(pv));
    if (!q) return '';
    if (!s.matches.length) return 'No matches';
    await this.#revealMatch(s.matches[s.index]);
    return `${s.index + 1} of ${s.matches.length}`;
  }

  /** Draws the match rectangles for one rendered page. */
  drawFind(pv) {
    const s = this.search;
    const nodes = [];
    const divs = pv.textLayer?.textDivs;
    if (divs && pv.text && s.query) {
      const box = pv.el.getBoundingClientRect();
      const k = pv.width / box.width;
      const locate = (offset) => {
        let i = pv.text.starts.findLastIndex((start) => start <= offset);
        if (i < 0) i = 0;
        return { node: divs[i]?.firstChild, offset: Math.min(offset - pv.text.starts[i], pv.text.lengths[i]) };
      };
      s.matches.forEach((m, index) => {
        if (m.page !== pv.index) return;
        const from = locate(m.start);
        const to = locate(m.end);
        if (from.node?.nodeType !== Node.TEXT_NODE || to.node?.nodeType !== Node.TEXT_NODE) return;
        const range = document.createRange();
        try {
          range.setStart(from.node, from.offset);
          range.setEnd(to.node, to.offset);
        } catch { return; }
        const rects = [...range.getClientRects()]
          .filter((r) => r.width > 0.5 && r.height > 0.5)
          .map((r) => ({ x: (r.left - box.left) * k, y: (r.top - box.top) * k, w: r.width * k, h: r.height * k }));
        m.y = rects[0]?.y;
        for (const r of mergeLineRects(rects)) {
          const rect = document.createElementNS(SVG_NS, 'rect');
          for (const [key, value] of Object.entries({ x: r.x, y: r.y, width: r.w, height: r.h, rx: 1.5 })) rect.setAttribute(key, value);
          if (index === s.index) rect.setAttribute('class', 'current');
          nodes.push(rect);
        }
      });
    }
    pv.findSvg.replaceChildren(...nodes);
  }

  async #revealMatch(match) {
    const pv = this.pages[match.page];
    const { scroller } = this.env;
    if (!pv.renderedScale) {
      this.goToPage(match.page + 1);
      await pv.render();
      this.drawFind(pv);
    }
    if (match.y === undefined) return;
    const top = pv.el.offsetTop + match.y * this.scale;
    if (top < scroller.scrollTop + 40 || top > scroller.scrollTop + scroller.clientHeight - 80) {
      scroller.scrollTop = top - scroller.clientHeight / 3;
    }
  }

  // ---- form-line snapping -------------------------------------------------

  /**
   * Looks for a horizontal rule (a form's "write here" line) just around the
   * click and returns its y in page units, so typed text can sit on it.
   */
  #snapToLine(pv, pt) {
    const canvas = pv.canvas;
    if (!canvas?.width) return null;
    const k = canvas.width / pv.width;
    const x0 = Math.max(0, Math.floor((pt.x - 4) * k));
    const y0 = Math.max(0, Math.floor((pt.y - 8) * k));
    const w = Math.min(canvas.width - x0, Math.ceil(48 * k));
    const h = Math.min(canvas.height - y0, Math.ceil(24 * k));
    if (w < 8 || h < 2) return null;
    let data;
    try { ({ data } = canvas.getContext('2d').getImageData(x0, y0, w, h)); } catch { return null; }
    let best = null;
    let previousDark = false;
    for (let row = 0; row < h; row++) {
      let dark = 0;
      for (let col = 0; col < w; col++) {
        const i = (row * w + col) * 4;
        if (data[i + 3] > 128 && 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] < 190) dark++;
      }
      const isLine = dark >= 0.9 * w;
      if (isLine && !previousDark) {
        const y = (y0 + row) / k;
        if (best === null || Math.abs(y - (pt.y + 3)) < Math.abs(best - (pt.y + 3))) best = y;
      }
      previousDark = isLine;
    }
    return best;
  }
}
