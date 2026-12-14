// App shell: tabs, toolbar, menus, keyboard, and the commands that act on the
// active document. Everything about a single document lives in doc.js.

import 'pdfjs-dist/web/pdf_viewer.css';
import './style.css';
import { DEFAULT_SETTINGS } from './annots.js';
import { Doc, openRaw } from './doc.js';
import { applyIcons, icon } from './icons.js';
import { appendPdf, deletePage, extractPages, movePage, parsePageRange, rotatePage } from './pageops.js';
import { initSignature } from './signature.js';
import * as platform from './platform.js';

const SWATCHES = ['#ffd400', '#7bd148', '#46c8f5', '#ff7eb6', '#d32f2f', '#1a73e8', '#111111'];
const TOOL_KEYS = { v: 'select', p: 'pan', h: 'highlight', t: 'text', d: 'ink', r: 'rect', e: 'ellipse', l: 'line', a: 'arrow', n: 'note', c: 'check', x: 'cross' };

const $ = (id) => document.getElementById(id);
const scroller = $('scroller');

const tabs = [];            // Doc[]
let active = null;          // Doc | null
let tool = 'select';
let busy = false;
const settings = DEFAULT_SETTINGS();

// ----------------------------------------------------------------- storage

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(`pitstamp.${key}`)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`pitstamp.${key}`, JSON.stringify(value)); } catch { /* best effort */ }
  },
};

function rememberRecent(doc) {
  if (!doc.path) return;
  const recent = store.get('recent', []).filter((r) => r.path !== doc.path);
  recent.unshift({ path: doc.path, name: doc.name });
  store.set('recent', recent.slice(0, 10));
}

function rememberView(doc) {
  if (!doc?.path || !doc.pages.length) return;
  const views = store.get('views', {});
  delete views[doc.path];
  views[doc.path] = { page: doc.currentPage(), zoomMode: doc.zoomMode, scale: doc.scale };
  const keys = Object.keys(views);
  for (const key of keys.slice(0, Math.max(0, keys.length - 200))) delete views[key];
  store.set('views', views);
}

// ------------------------------------------------------------------ dialogs

let toastTimer;
function toast(message, ms = 4000) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// Nothing should fail silently: an unexpected error is shown, not just logged.
window.addEventListener('unhandledrejection', (e) => reportError(e.reason));

function reportError(err) {
  console.error(err);
  toast(err?.message || String(err), 7000);
}

function askText(message, { password = false, value = '' } = {}) {
  const dialog = $('askDialog');
  const input = $('askInput');
  $('askMessage').textContent = message;
  input.type = password ? 'password' : 'text';
  input.value = value;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  input.select();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok' ? input.value : null), { once: true });
  });
}

// Cancel buttons are plain buttons, so that Enter in a prompt presses OK (the
// form's only submit button) instead of whichever button comes first.
for (const button of document.querySelectorAll('dialog [data-cancel]')) {
  button.addEventListener('click', () => button.closest('dialog').close('cancel'));
}

const openExternal = (url) => platform.openExternal(url).catch(reportError);

/** Runs one command at a time and reports failures. */
async function run(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); } catch (err) { reportError(err); } finally { busy = false; }
}

// --------------------------------------------------------------------- tabs

const env = {
  scroller,
  sidePages: $('sidePages'),
  sideOutline: $('sideOutline'),
  settings,
  askText,
  openExternal,
  onError: reportError,
  onState: () => scheduleSync(),
};

let syncQueued = false;
function scheduleSync() {
  if (syncQueued) return;
  syncQueued = true;
  queueMicrotask(() => { syncQueued = false; sync(); });
}

function activate(doc) {
  if (active === doc) return;
  if (active) { rememberView(active); active.hide(); }
  active = doc;
  if (doc) {
    doc.show();
    if (tool === 'sig') tool = 'select';
    doc.annotator.setTool(tool);
  }
  sync();
}

async function openFile(file) {
  const existing = file.path && tabs.find((d) => d.path === file.path);
  if (existing) { activate(existing); return; }
  const doc = new Doc(env);
  const view = file.path ? store.get('views', {})[file.path] : null;
  if (!(await doc.load(file, { view }))) { doc.destroy(); return; }
  tabs.push(doc);
  rememberRecent(doc);
  activate(doc);
}

async function closeTab(doc) {
  if (doc.dirty && !(await platform.confirmAction(`Close "${doc.name}" without saving your changes?`))) return;
  rememberView(doc);
  const index = tabs.indexOf(doc);
  tabs.splice(index, 1);
  if (active === doc) {
    active = null;
    doc.hide();
    activate(tabs[Math.min(index, tabs.length - 1)] ?? null);
  }
  doc.destroy();
  sync();
}

function renderTabs() {
  const nav = $('tabs');
  nav.hidden = !tabs.length;
  nav.replaceChildren(...tabs.map((doc) => {
    const tab = document.createElement('div');
    tab.className = `tab${doc === active ? ' active' : ''}`;
    tab.title = doc.path || doc.name;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = `${doc.dirty ? '• ' : ''}${doc.name}`;
    const close = document.createElement('button');
    close.className = 'close';
    close.title = 'Close tab (Ctrl+W)';
    close.append(icon('close'));
    close.addEventListener('click', (e) => { e.stopPropagation(); closeTab(doc).catch(reportError); });
    tab.append(name, close);
    tab.addEventListener('click', () => activate(doc));
    tab.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(doc).catch(reportError); });
    return tab;
  }));
}

function renderRecent() {
  const box = $('recent');
  const recent = platform.isTauri ? store.get('recent', []) : [];
  if (!recent.length) { box.replaceChildren(); return; }
  const heading = document.createElement('h3');
  heading.textContent = 'Recent';
  box.replaceChildren(heading, ...recent.map(({ path, name }) => {
    const button = document.createElement('button');
    const folder = document.createElement('small');
    folder.textContent = path.slice(0, -name.length - 1);
    button.append(name, folder);
    button.title = path;
    button.addEventListener('click', () => openPath(path));
    return button;
  }));
}

// ------------------------------------------------------------------ toolbar

function sync() {
  renderTabs();
  const doc = active;
  const annotator = doc?.annotator;
  if (annotator && tool === 'sig' && annotator.tool !== 'sig') $('toast').hidden = true; // "click where it should go" is done
  if (annotator) tool = annotator.tool; // the annotator leaves a one-shot tool (signature) by itself
  $('empty').hidden = !!doc;
  if (!doc) { renderRecent(); $('sidebar').hidden = true; }
  for (const el of document.querySelectorAll('[data-doc]')) el.disabled = !doc;
  $('btnSave').disabled = !doc?.dirty;
  document.querySelector('[data-action="restore"]').disabled = !doc?.canRestoreOriginal;
  platform.setTitle(doc ? `${doc.dirty ? '• ' : ''}${doc.name} - Pitstamp` : 'Pitstamp').catch(() => {});

  for (const b of document.querySelectorAll('#tools [data-tool]')) b.classList.toggle('active', !!doc && b.dataset.tool === annotator.tool);
  $('btnSign').classList.toggle('active', annotator?.tool === 'sig');
  $('btnUndo').disabled = !annotator?.undoStack.length;
  $('btnRedo').disabled = !annotator?.redoStack.length;
  $('btnDelete').disabled = !annotator?.selected;

  const type = annotator?.selected?.type ?? tool;
  const group = type === 'date' ? 'text' : ['highlight', 'note', 'text'].includes(type) ? type : 'shape';
  const color = settings.colors[group];
  $('color').value = color;
  for (const b of $('swatches').children) b.classList.toggle('active', b.dataset.color === color);
  const selected = annotator?.selected;
  $('strokeWidth').value = selected?.width ?? settings.width;
  $('fontSize').value = selected?.type === 'text' ? selected.size : settings.size;

  if (!doc) { $('pageCount').textContent = '/ 0'; $('searchInfo').textContent = ''; return; }
  $('pageCount').textContent = `/ ${doc.pages.length}`;
  $('pageNum').max = doc.pages.length;
  const select = $('zoom');
  const preset = [...select.options].find((o) => o.value === doc.zoomMode || (doc.zoomMode === 'custom' && Number(o.value) === doc.scale));
  select.querySelector('[value="custom"]').textContent = `${Math.round(doc.scale * 100)}%`;
  select.value = preset ? preset.value : 'custom';
  $('noOutline').hidden = !!doc.hasOutline;
  const { matches, index, query } = doc.search;
  if ($('search').value.trim().toLowerCase() !== query) $('search').value = query;
  $('searchInfo').textContent = matches.length ? `${index + 1} of ${matches.length}` : query ? 'No matches' : '';
  updatePageIndicator();
}

function updatePageIndicator() {
  if (!active?.pages.length) return;
  const n = active.currentPage();
  if (document.activeElement !== $('pageNum')) $('pageNum').value = n;
  active.markCurrentThumb(n);
}

function setTool(next) {
  tool = next;
  active?.annotator.setTool(next);
  sync();
}

// ----------------------------------------------------------------- commands

let openDialogShowing = false;
async function openViaDialog() {
  // The system dialog can take a few seconds to appear the first time; a second
  // click meanwhile must not queue a second dialog behind it.
  if (openDialogShowing) return;
  openDialogShowing = true;
  document.body.classList.add('waiting');
  try {
    const file = await platform.openPdf();
    if (file) await openFile(file);
  } catch (err) { reportError(err); } finally {
    openDialogShowing = false;
    document.body.classList.remove('waiting');
  }
}

async function openPath(path) {
  let file;
  try {
    file = await platform.readPath(path);
  } catch (err) {
    // Moved or deleted since it was last opened: drop it from the recent list.
    store.set('recent', store.get('recent', []).filter((r) => r.path !== path));
    if (!active) renderRecent();
    reportError(err);
    return;
  }
  try { await openFile(file); } catch (err) { reportError(err); }
}

/** Writes bytes to a new file the user picks (desktop) or downloads them (browser). Returns the path/name used, or null. */
async function exportBytes(bytes, suggestedName) {
  if (platform.isTauri) {
    const path = await platform.pickSavePath(suggestedName);
    if (!path) return null;
    await platform.writePdf(bytes, path);
    return { path, name: path.split(/[\\/]/).pop() };
  }
  await platform.writePdf(bytes, null, suggestedName);
  return { path: null, name: suggestedName };
}

const withSuffix = (name, suffix) => name.replace(/(\.pdf)?$/i, `-${suffix}.pdf`);

const save = (saveAs = false) => run(async () => {
  const doc = active;
  if (!doc) return;
  document.activeElement?.blur(); // commit any field or text box being edited
  if (doc.hasSignature && !(await platform.confirmAction('This document is digitally signed. Saving changes will invalidate the signature. Save anyway?'))) return;
  let { path, name } = doc;
  // Saving over the file you opened replaces it for good, so ask the first time
  // (per document). "Save a copy" is the safe default.
  if (platform.isTauri && !saveAs && path && !doc.overwriteOk) {
    const choice = await askOverwrite(name);
    if (choice === 'cancel') return;
    if (choice === 'copy') saveAs = true;
  }
  const replacing = !saveAs && !!path;
  if (platform.isTauri && (saveAs || !path)) {
    path = await platform.pickSavePath(saveAs && doc.path ? withSuffix(name, 'edited') : path || name);
    if (!path) return;
    name = path.split(/[\\/]/).pop();
  }
  const bytes = await doc.currentBytes();
  await platform.writePdf(bytes, path, name);
  // Reload from what was written so the view always matches the file. Undo history
  // is kept, so a save is never a point of no return while the document stays open.
  const original = doc.original;
  await doc.load({ bytes, path, name }, { keepView: true, keepHistory: true });
  doc.original = original;
  doc.touched = true;
  doc.annotator.forgetSignaturesInHistory();
  doc.overwriteOk = true; // this file is now one the user chose to write to
  rememberRecent(doc);
  sync();
  toast(platform.isTauri ? (replacing ? `Saved over ${name}. Undo still works; "Restore original" is in the More menu.` : `Saved ${name}`) : `Downloaded ${name}`, replacing ? 7000 : 4000);
});

/** Asks before the first save over an existing file. Resolves to 'replace', 'copy' or 'cancel'. */
function askOverwrite(name) {
  const dialog = $('overwriteDialog');
  $('overwriteName').textContent = name;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(['replace', 'copy'].includes(dialog.returnValue) ? dialog.returnValue : 'cancel'), { once: true });
  });
}

const restoreOriginal = () => run(async () => {
  const doc = active;
  if (!doc?.canRestoreOriginal) return;
  await doc.restoreOriginal();
  toast('Back to the file as you opened it. Undo brings your changes back; Save writes it.', 7000);
});

const saveFlattened = () => run(async () => {
  const doc = active;
  if (!doc) return;
  document.activeElement?.blur();
  const bytes = await doc.currentBytes({ flatten: true });
  const out = await exportBytes(bytes, withSuffix(doc.name, 'flattened'));
  if (out) toast(`Saved flattened copy as ${out.name}. The open document is unchanged.`, 6000);
});

function askCertificate() {
  const dialog = $('certDialog');
  $('certPassword').value = '';
  $('certFile').value = '';
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', async () => {
      const file = $('certFile').files[0];
      const password = $('certPassword').value;
      $('certPassword').value = '';
      const p12 = file && dialog.returnValue === 'ok' ? new Uint8Array(await file.arrayBuffer()) : null;
      $('certFile').value = '';
      if (dialog.returnValue !== 'ok') return resolve(null);
      if (!p12) { toast('Choose a .p12 or .pfx certificate file first.'); return resolve(null); }
      return resolve({ p12, password, reason: $('certReason').value.trim() });
    }, { once: true });
  });
}

const signWithCertificate = () => run(async () => {
  const doc = active;
  if (!doc) return;
  document.activeElement?.blur();
  const cert = await askCertificate();
  if (!cert) return;
  toast('Signing…', 60_000);
  const { signWithCertificate: sign } = await import('./certsign.js');
  const signed = await sign(await doc.currentBytes(), cert.p12, cert.password, { reason: cert.reason });
  const out = await exportBytes(signed, withSuffix(doc.name, 'signed'));
  if (!out) { $('toast').hidden = true; return; }
  toast(`Saved signed copy as ${out.name}`, 6000);
  await openFile({ bytes: signed, path: out.path, name: out.name });
});

const printDocument = () => run(async () => {
  if (!active) return;
  const root = $('printRoot');
  const urls = [];
  let pdf;
  try {
    toast('Preparing pages for printing…', 60_000);
    pdf = await openRaw(await active.currentBytes());
    const images = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvas, viewport, intent: 'print' }).promise;
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      canvas.width = canvas.height = 0;
      const img = new Image();
      img.src = URL.createObjectURL(blob);
      urls.push(img.src);
      await img.decode();
      images.push(img);
    }
    const { width, height } = (await pdf.getPage(1)).getViewport({ scale: 1 });
    const style = document.createElement('style');
    style.textContent = `@page { size: ${width}pt ${height}pt; margin: 0; }`;
    root.replaceChildren(style, ...images);
    $('toast').hidden = true;
    window.print();
  } finally {
    // Some webviews return from print() before the job is spooled; clean up later.
    setTimeout(() => { root.replaceChildren(); urls.forEach((u) => URL.revokeObjectURL(u)); }, 60_000);
    pdf?.loadingTask.destroy();
  }
});

// Page tools act on the page currently in view.
const pageCommand = (fn) => () => run(async () => {
  const doc = active;
  if (doc) await fn(doc, doc.currentPage() - 1);
});

const rotateCurrent = pageCommand(async (doc, n) => {
  const { height } = doc.pages[n];
  await doc.editPages((bytes) => rotatePage(bytes, n), (annotator) => annotator.rotatePage(n, height));
});

const deleteCurrent = pageCommand(async (doc, n) => {
  if (doc.pages.length < 2) { toast('A PDF needs at least one page.'); return; }
  if (!(await platform.confirmAction(`Delete page ${n + 1}?`))) return;
  await doc.editPages((bytes) => deletePage(bytes, n), (annotator) => annotator.remapPages((p) => (p === n ? null : p > n ? p - 1 : p)));
});

const moveCurrent = (delta) => pageCommand(async (doc, n) => {
  const to = n + delta;
  if (to < 0 || to >= doc.pages.length) return;
  await doc.editPages((bytes) => movePage(bytes, n, to), (annotator) => annotator.remapPages((p) => (p === n ? to : p === to ? n : p)));
  doc.goToPage(to + 1);
});

const extractCurrent = pageCommand(async (doc, n) => {
  const input = await askText(`Pages to extract, for example 1-3, 5 (document has ${doc.pages.length}):`, { value: String(n + 1) });
  if (input === null) return;
  const indices = parsePageRange(input, doc.pages.length);
  const bytes = await extractPages(await doc.currentBytes(), indices);
  const out = await exportBytes(bytes, withSuffix(doc.name, 'pages'));
  if (out) toast(`Extracted ${indices.length} page${indices.length === 1 ? '' : 's'} to ${out.name}`);
});

const insertPdf = pageCommand(async (doc) => {
  const file = await platform.openPdf();
  if (!file) return;
  let added = 0;
  await doc.editPages(async (bytes) => {
    const result = await appendPdf(bytes, file.bytes);
    added = result.added;
    return result.bytes;
  });
  toast(`Appended ${added} page${added === 1 ? '' : 's'} from ${file.name}`);
});

const requestSignature = initSignature();
async function startSigning() {
  if (!active) return;
  const sig = await requestSignature();
  if (!sig || !active) return;
  tool = 'sig';
  active.annotator.placeSignature(sig.src, sig.aspect);
  toast('Click on the page where it should go');
}

const find = (dir = 1) => {
  const doc = active;
  if (!doc) return;
  if ($('search').value.trim() && $('search').value.trim().toLowerCase() !== doc.search.query) $('searchInfo').textContent = 'Searching…';
  doc.find($('search').value, dir).then((status) => {
    if (status !== null && doc === active) $('searchInfo').textContent = status;
  }).catch(reportError);
};

// -------------------------------------------------------------------- theme

function applyTheme() {
  const theme = store.get('theme', null) ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  document.querySelector('[data-action="theme"]').setAttribute('aria-checked', theme === 'dark');
  const night = store.get('night', false);
  scroller.classList.toggle('night', night);
  document.querySelector('[data-action="night"]').setAttribute('aria-checked', night);
}

// ------------------------------------------------------------------- wiring

applyIcons();
applyTheme();

for (const color of SWATCHES) {
  const b = document.createElement('button');
  b.dataset.color = color;
  b.style.background = color;
  b.title = color;
  b.addEventListener('click', () => setColor(color));
  $('swatches').append(b);
}
function setColor(color) {
  if (active) active.annotator.setColor(color);
  else settings.colors.shape = color;
  sync();
}
$('color').addEventListener('input', (e) => setColor(e.target.value));
$('strokeWidth').addEventListener('change', (e) => { settings.width = Number(e.target.value); active?.annotator.setWidth(settings.width); });
$('fontSize').addEventListener('change', (e) => { settings.size = Number(e.target.value); active?.annotator.setSize(settings.size); });
$('tools').addEventListener('click', (e) => {
  const next = e.target.closest('[data-tool]')?.dataset.tool;
  if (next && active) setTool(next);
});
$('btnSign').addEventListener('click', startSigning);
$('btnUndo').addEventListener('click', () => active?.annotator.undo());
$('btnRedo').addEventListener('click', () => active?.annotator.redo());
$('btnDelete').addEventListener('click', () => active?.annotator.deleteSelected());

$('btnOpen').addEventListener('click', openViaDialog);
$('btnOpenEmpty').addEventListener('click', openViaDialog);
$('btnSave').addEventListener('click', () => save(false));
$('btnSaveAs').addEventListener('click', () => save(true));
$('btnPrint').addEventListener('click', printDocument);
$('btnSidebar').addEventListener('click', () => { $('sidebar').hidden = !$('sidebar').hidden; active?.applyZoom(); });
$('btnPrev').addEventListener('click', () => active?.goToPage(active.currentPage() - 1));
$('btnNext').addEventListener('click', () => active?.goToPage(active.currentPage() + 1));
$('pageNum').addEventListener('change', (e) => active?.goToPage(Number(e.target.value) || 1));
$('btnZoomOut').addEventListener('click', () => active?.zoomBy(1 / 1.2));
$('btnZoomIn').addEventListener('click', () => active?.zoomBy(1.2));
$('zoom').addEventListener('change', (e) => active?.setZoom(e.target.value));

$('btnRotate').addEventListener('click', rotateCurrent);
$('btnPageUp').addEventListener('click', moveCurrent(-1));
$('btnPageDown').addEventListener('click', moveCurrent(1));
$('btnPageDelete').addEventListener('click', deleteCurrent);
$('btnExtract').addEventListener('click', extractCurrent);
$('btnInsert').addEventListener('click', insertPdf);
for (const button of document.querySelectorAll('.sideTabs [data-side]')) {
  button.addEventListener('click', () => {
    const outline = button.dataset.side === 'outline';
    for (const b of document.querySelectorAll('.sideTabs [data-side]')) b.classList.toggle('active', b === button);
    $('sidePages').hidden = outline;
    $('pageTools').hidden = outline;
    $('sideOutline').hidden = !outline;
  });
}

$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') find(e.shiftKey ? -1 : 1);
  if (e.key === 'Escape') { e.target.value = ''; find(); e.target.blur(); }
});
$('search').addEventListener('search', (e) => { if (!e.target.value) find(); });
$('btnFindNext').addEventListener('click', () => find(1));
$('btnFindPrev').addEventListener('click', () => find(-1));

// "More" menu
const menu = $('menu');
$('btnMore').addEventListener('click', (e) => {
  e.stopPropagation();
  menu.hidden = !menu.hidden;
  const box = $('btnMore').getBoundingClientRect();
  menu.style.top = `${box.bottom + 4}px`;
  menu.style.right = `${Math.max(8, window.innerWidth - box.right)}px`;
});
document.addEventListener('click', () => { menu.hidden = true; });
menu.addEventListener('click', (e) => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'flatten') saveFlattened();
  if (action === 'restore') restoreOriginal();
  if (action === 'certify') signWithCertificate();
  if (action === 'theme') { store.set('theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); applyTheme(); }
  if (action === 'night') { store.set('night', !store.get('night', false)); applyTheme(); }
});

let scrollFrame = 0;
let viewTimer;
scroller.addEventListener('scroll', () => {
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(updatePageIndicator);
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => rememberView(active), 800);
});
// Some mouse drivers and utilities deliver the wheel without its Ctrl flag, so the
// key itself is tracked too.
let ctrlHeld = false;
for (const type of ['keydown', 'keyup']) {
  window.addEventListener(type, (e) => { ctrlHeld = e.ctrlKey || e.metaKey; }, true);
}
window.addEventListener('blur', () => { ctrlHeld = false; });
const zoomWheel = (e) => e.ctrlKey || e.metaKey || ctrlHeld || e.getModifierState?.('Control');

// Ctrl+wheel anywhere else must not zoom the whole interface.
window.addEventListener('wheel', (e) => { if (zoomWheel(e) && !e.target.closest?.('#scroller')) e.preventDefault(); }, { passive: false });

scroller.addEventListener('wheel', (e) => {
  if (!zoomWheel(e)) return;
  if (!active) { e.preventDefault(); return; }
  e.preventDefault();
  // Zoom around the pointer, so what you are looking at stays under it.
  const box = scroller.getBoundingClientRect();
  // A mouse wheel sends big steps (one notch = 10%). A touchpad pinch arrives as a
  // stream of small pixel deltas, which zoom in proportion so the gesture is smooth.
  const notch = e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || Math.abs(e.deltaY) >= 50;
  const factor = notch ? (e.deltaY < 0 ? 1.1 : 1 / 1.1) : Math.exp(-e.deltaY / 100);
  active.zoomBy(factor, { x: e.clientX - box.left, y: e.clientY - box.top });
}, { passive: false });

// Pan tool: drag the page to scroll.
scroller.addEventListener('pointerdown', (e) => {
  if (tool !== 'pan' || e.button !== 0 || !active || e.target.closest('input, select, textarea, a')) return;
  e.preventDefault();
  const start = { x: e.clientX, y: e.clientY, left: scroller.scrollLeft, top: scroller.scrollTop };
  const viewer = active.viewer;
  viewer.classList.add('panning');
  const move = (ev) => {
    scroller.scrollLeft = start.left - (ev.clientX - start.x);
    scroller.scrollTop = start.top - (ev.clientY - start.y);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', () => {
    window.removeEventListener('pointermove', move);
    viewer.classList.remove('panning');
  }, { once: true });
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (active && active.zoomMode !== 'custom') active.applyZoom(); }, 120);
});
window.addEventListener('pagehide', () => rememberView(active));

window.addEventListener('keydown', (e) => {
  const typing = e.target.matches?.('input, textarea, select, [contenteditable]');
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  const go = (fn) => { e.preventDefault(); fn(); };
  if (document.querySelector('dialog[open]')) return undefined;
  if (key === 'escape' && !menu.hidden) return go(() => { menu.hidden = true; });
  if (mod && key === 'o') return go(openViaDialog);
  if (mod && key === 's') return go(() => save(e.shiftKey));
  if (mod && key === 'p') return go(printDocument);
  if (mod && key === 'f') return go(() => { $('search').focus(); $('search').select(); });
  if (mod && key === 'w') return go(() => active && closeTab(active).catch(reportError));
  if (mod && key === 'tab' && tabs.length > 1) return go(() => activate(tabs[(tabs.indexOf(active) + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length]));
  if (mod && (key === '=' || key === '+')) return go(() => active?.zoomBy(1.2));
  if (mod && key === '-') return go(() => active?.zoomBy(1 / 1.2));
  if (mod && key === '0') return go(() => active?.setZoom('width'));
  if (mod && key === '1') return go(() => active?.setZoom(1));
  if (mod && key === '2') return go(() => active?.setZoom('page'));
  if (key === 'f3') return go(() => find(e.shiftKey ? -1 : 1));
  if (typing || !active) return undefined;
  const { annotator } = active;
  if (mod && key === 'z') return go(() => (e.shiftKey ? annotator.redo() : annotator.undo()));
  if (mod && key === 'y') return go(() => annotator.redo());
  if (mod) return undefined;
  if (key === 'delete' || key === 'backspace') return go(() => annotator.deleteSelected());
  if (key === 'escape') return go(() => setTool('select'));
  // Arrow keys nudge the selected annotation (Shift: bigger steps); otherwise they scroll.
  const arrow = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[key];
  if (arrow && annotator.selected) return go(() => annotator.nudge(arrow[0] * (e.shiftKey ? 10 : 1), arrow[1] * (e.shiftKey ? 10 : 1)));
  // Scrolling keys work wherever the focus is (e.g. on a toolbar button just clicked).
  if (arrow) return go(() => scroller.scrollBy(arrow[0] * 60, arrow[1] * 60));
  const pageStep = scroller.clientHeight * 0.9;
  if (key === 'pagedown') return go(() => scroller.scrollBy(0, pageStep));
  if (key === 'pageup') return go(() => scroller.scrollBy(0, -pageStep));
  if (key === ' ' && !e.target.matches?.('button, a')) return go(() => scroller.scrollBy(0, e.shiftKey ? -pageStep : pageStep));
  if (key === 'home') return go(() => { scroller.scrollTop = 0; });
  if (key === 'end') return go(() => { scroller.scrollTop = scroller.scrollHeight; });
  if (key === 's') return go(startSigning);
  if (TOOL_KEYS[key]) return go(() => setTool(TOOL_KEYS[key]));
  return undefined;
});

sync();
platform.initShell({
  onPath: openPath,
  onBytes: (file) => openFile(file).catch(reportError),
  isDirty: () => tabs.some((doc) => doc.dirty),
}).catch(reportError);

// Handy for automated tests and debugging from the devtools console.
if (import.meta.env.DEV) window.pitstamp = { tabs, openFile, get active() { return active; } }; // test hook, not shipped
