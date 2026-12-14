// Thin platform layer: native dialogs and file IO inside Tauri, with plain
// browser fallbacks so the UI can also be run and tested with `npm run dev`.

export const isTauri = '__TAURI_INTERNALS__' in window;

const baseName = (path) => path.split(/[\\/]/).pop();

async function core() {
  return import('@tauri-apps/api/core');
}

/** Reads a PDF from an absolute path (Tauri only). */
export async function readPath(path) {
  const { invoke } = await core();
  const buffer = await invoke('read_file', { path });
  return { bytes: new Uint8Array(buffer), path, name: baseName(path) };
}

/** Shows an Open dialog. Resolves to { bytes, path, name } or null if cancelled. */
export async function openPdf() {
  if (isTauri) {
    // The dialog is shown by the Rust side, which then allows reading that one file.
    const { invoke } = await core();
    const path = await invoke('pick_open');
    return path ? readPath(path) : null;
  }
  const input = document.getElementById('fileInput');
  return new Promise((resolve) => {
    input.value = '';
    input.onchange = async () => {
      const file = input.files[0];
      resolve(file ? { bytes: new Uint8Array(await file.arrayBuffer()), path: null, name: file.name } : null);
    };
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

/** Asks where to save. Resolves to a path, or null if cancelled (Tauri only). */
export async function pickSavePath(defaultName) {
  const { invoke } = await core();
  return (await invoke('pick_save', { name: defaultName })) || null;
}

/** Writes bytes to a path (Tauri), or triggers a download (browser). */
export async function writePdf(bytes, path, name) {
  if (isTauri) {
    const { invoke } = await core();
    await invoke('write_file', bytes, { headers: { 'x-path': encodeURIComponent(path) } });
    return;
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function confirmAction(message) {
  if (isTauri) {
    const { ask } = await import('@tauri-apps/plugin-dialog');
    return ask(message, { title: 'Pitstamp', kind: 'warning' });
  }
  return window.confirm(message);
}

export async function openExternal(url) {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  if (!(await confirmAction(`Open this link?\n\n${url}`))) return;
  if (isTauri) {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export async function setTitle(title) {
  document.title = title;
  if (isTauri) {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().setTitle(title);
  }
}

/**
 * Wires up everything that delivers files from outside the UI:
 * launch arguments / "Open with", drag and drop, and the close guard.
 *   onPath(path)   - a PDF path to open (Tauri)
 *   onBytes(file)  - a dropped { bytes, name } (browser)
 *   isDirty()      - whether there are unsaved changes
 */
export async function initShell({ onPath, onBytes, isDirty }) {
  const isPdf = (p) => /\.pdf$/i.test(p);

  if (!isTauri) {
    window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragover'); });
    window.addEventListener('dragleave', () => document.body.classList.remove('dragover'));
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      document.body.classList.remove('dragover');
      for (const file of [...e.dataTransfer.files].filter((f) => isPdf(f.name))) {
        onBytes({ bytes: new Uint8Array(await file.arrayBuffer()), path: null, name: file.name });
      }
    });
    window.addEventListener('beforeunload', (e) => { if (isDirty()) e.preventDefault(); });
    return;
  }

  const { invoke } = await core();
  const { listen } = await import('@tauri-apps/api/event');
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  const { getCurrentWindow } = await import('@tauri-apps/api/window');

  // "Open with" on macOS, and files handed over by a second launch of the app.
  await listen('opened', (event) => event.payload.filter(isPdf).forEach(onPath));

  await getCurrentWebview().onDragDropEvent((event) => {
    const { type, paths } = event.payload;
    document.body.classList.toggle('dragover', type === 'enter' || type === 'over');
    if (type === 'drop') paths.filter(isPdf).forEach(onPath);
  });

  await getCurrentWindow().onCloseRequested(async (event) => {
    if (isDirty() && !(await confirmAction('You have unsaved changes. Close without saving?'))) {
      event.preventDefault();
    }
  });

  (await invoke('opened_files')).filter(isPdf).forEach(onPath);
}
