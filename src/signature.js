// Signature dialog: draw with the pointer, type a name, or load an image.
// Always resolves to a tightly-cropped transparent PNG data URL.
// Several signatures (e.g. full signature + initials) can be kept for reuse.

const STORE_KEY = 'pitstamp.signatures';
const MAX_SAVED = 6;
const $ = (id) => document.getElementById(id);

function loadSaved() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE_KEY));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
function store(list) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(0, MAX_SAVED))); } catch { /* storage unavailable: just don't remember it */ }
}

/** Crops a canvas to its non-transparent pixels. Returns null if it is blank. */
function trim(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { width, height } = canvas;
  const { data } = ctx.getImageData(0, 0, width, height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 12) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0 || y1 < y0) return null;
  const pad = 4;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(width - 1, x1 + pad); y1 = Math.min(height - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return { src: out.toDataURL('image/png'), aspect: out.width / out.height };
}

/** Makes near-white pixels transparent (for photos/scans of a signature on paper). */
function knockOutWhite(ctx, width, height) {
  const img = ctx.getImageData(0, 0, width, height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    if (lum > 215) d[i + 3] = 0;
    else if (lum > 150) d[i + 3] = Math.min(d[i + 3], Math.round(((215 - lum) / 65) * 255));
  }
  ctx.putImageData(img, 0, 0);
}

export function initSignature() {
  const dialog = $('sigDialog');
  const draw = $('sigCanvas');
  const dctx = draw.getContext('2d');
  const typePreview = $('sigTypePreview');
  const imagePreview = $('sigImagePreview');
  let tab = 'draw';
  let loadedImage = null;
  let resolve = null;

  const clear = (canvas) => canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  // Messages go inside the dialog: a toast would be hidden behind it.
  const hint = (message = '') => { $('sigHint').textContent = message; $('sigHint').hidden = !message; };
  dialog.addEventListener('input', () => hint());
  draw.addEventListener('pointerdown', () => hint());

  // --- Draw tab ---
  let last = null;
  const pos = (e) => {
    const r = draw.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * draw.width, y: ((e.clientY - r.top) / r.height) * draw.height };
  };
  draw.addEventListener('pointerdown', (e) => {
    draw.setPointerCapture(e.pointerId);
    last = pos(e);
    dctx.fillStyle = $('sigInk').value;
    dctx.beginPath();
    dctx.arc(last.x, last.y, 2.5, 0, Math.PI * 2);
    dctx.fill();
  });
  draw.addEventListener('pointermove', (e) => {
    if (!last) return;
    const p = pos(e);
    dctx.strokeStyle = $('sigInk').value;
    dctx.lineWidth = 5;
    dctx.lineCap = dctx.lineJoin = 'round';
    dctx.beginPath();
    dctx.moveTo(last.x, last.y);
    dctx.lineTo(p.x, p.y);
    dctx.stroke();
    last = p;
  });
  const endStroke = () => { last = null; };
  draw.addEventListener('pointerup', endStroke);
  draw.addEventListener('pointercancel', endStroke);
  $('sigClear').addEventListener('click', () => clear(draw));

  // --- Type tab ---
  const renderTyped = () => {
    const ctx = typePreview.getContext('2d');
    clear(typePreview);
    const text = $('sigText').value.trim();
    if (!text) return;
    const italic = $('sigFont').value.startsWith('Georgia') ? 'italic ' : '';
    let size = 130;
    do {
      ctx.font = `${italic}${size}px ${$('sigFont').value}`;
      size -= 6;
    } while (ctx.measureText(text).width > typePreview.width - 60 && size > 30);
    ctx.fillStyle = '#111';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 30, typePreview.height / 2);
  };
  $('sigText').addEventListener('input', renderTyped);
  $('sigFont').addEventListener('change', renderTyped);

  // --- Image tab ---
  const renderImage = () => {
    const ctx = imagePreview.getContext('2d', { willReadFrequently: true });
    clear(imagePreview);
    if (!loadedImage) return;
    const k = Math.min(imagePreview.width / loadedImage.width, imagePreview.height / loadedImage.height);
    const w = loadedImage.width * k;
    const h = loadedImage.height * k;
    ctx.drawImage(loadedImage, (imagePreview.width - w) / 2, (imagePreview.height - h) / 2, w, h);
    if ($('sigKnockout').checked) knockOutWhite(ctx, imagePreview.width, imagePreview.height);
  };
  $('sigFile').addEventListener('change', async () => {
    const file = $('sigFile').files[0];
    if (!file) return;
    try {
      loadedImage = await createImageBitmap(file);
    } catch {
      loadedImage = null;
      hint('That image could not be read. Use a PNG or JPEG.');
    }
    renderImage();
  });
  $('sigKnockout').addEventListener('change', renderImage);

  // --- Tabs, saved signature, buttons ---
  const showTab = (name) => {
    tab = name;
    hint();
    dialog.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    dialog.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== name; });
  };
  dialog.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

  const refreshSaved = () => {
    const saved = loadSaved();
    const box = $('sigSaved');
    box.hidden = !saved.length;
    box.replaceChildren(...saved.map((sig, i) => {
      const item = document.createElement('div');
      item.className = 'sigItem';
      const use = document.createElement('button');
      use.type = 'button';
      use.title = 'Use this signature';
      const img = new Image();
      img.src = sig.src;
      img.alt = `Saved signature ${i + 1}`;
      use.append(img);
      use.addEventListener('click', () => finish(sig));
      const forget = document.createElement('button');
      forget.type = 'button';
      forget.className = 'forget';
      forget.title = 'Forget this signature';
      forget.textContent = '\u00d7';
      forget.addEventListener('click', () => { store(loadSaved().filter((_, j) => j !== i)); refreshSaved(); });
      item.append(use, forget);
      return item;
    }));
  };
  const finish = (result) => {
    dialog.close();
    resolve?.(result);
    resolve = null;
  };
  $('sigCancel').addEventListener('click', () => finish(null));
  dialog.addEventListener('cancel', () => { resolve?.(null); resolve = null; });
  // Enter in the name box places the signature (it used to close the dialog and discard it).
  dialog.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); $('sigOk').click(); });
  dialog.addEventListener('close', () => { resolve?.(null); resolve = null; });
  $('sigOk').addEventListener('click', () => {
    const canvas = { draw, type: typePreview, image: imagePreview }[tab];
    const sig = trim(canvas);
    if (!sig) {
      hint({ draw: 'Draw your signature in the box first.', type: 'Type your name or initials first.', image: 'Choose an image file first.' }[tab]);
      return;
    }
    if ($('sigRemember').checked) store([sig, ...loadSaved()]);
    finish(sig);
  });

  /** Opens the dialog. Resolves to { src, aspect } or null if cancelled. */
  return function requestSignature() {
    refreshSaved();
    clear(draw);
    showTab(tab);
    dialog.showModal();
    return new Promise((res) => { resolve = res; });
  };
}
