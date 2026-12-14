<p align="center"><img src="src/brand/icon.svg" width="96" alt="Pitstamp logo"></p>

# Pitstamp

A small, fast PDF reader for Windows, macOS and Linux, built with Tauri.
It reads PDFs, marks them up, fills in forms and signs them. Everything runs
on your computer: no account, no network calls, no telemetry. The Windows
installer is under 5 MB.

The name: a pit bull for the grip (it does not let go of your files, and nothing
leaves your computer), a stamp for signing and approving.

## Features

- **Read**: tabs, continuous scroll, zoom (fit width / fit page / Ctrl+wheel), thumbnails, outline, find with match stepping, links, print, password-protected files, pan tool, dark theme and inverted "night" pages. Remembers page and zoom per file, and recent files.
- **Annotate**: highlight (text selection, or drag a box on scans), text, freehand, rectangle, ellipse, line, arrow, sticky note, tick and cross marks. Move, resize, recolour, undo/redo. Annotations saved by Pitstamp stay editable when the file is reopened.
- **Fill forms**: interactive AcroForm fields. For flat forms, the Text, Check and Date tools; text snaps onto a form line under the click.
- **Sign**: draw, type or load an image (optional white-background removal). Keep several for reuse, e.g. signature and initials.
- **Certificate signatures**: More > Sign with certificate adds a cryptographic signature from a `.p12` / `.pfx` file and saves a signed copy.
- **Pages**: rotate, reorder, delete, extract to a new PDF, append another PDF (sidebar toolbar).
- **Flatten**: More > Save flattened copy bakes annotations and form fields into the pages.

## Install

**Windows 10/11:** download the setup file from the
[latest release](https://github.com/Mack-641/pitstamp/releases/latest) and run it.
It installs for your user only (no administrator rights) and registers Pitstamp
for `.pdf` files. Builds are not code-signed yet, so Windows SmartScreen warns
on first run: choose *More info > Run anyway*.

**macOS and Linux:** build from source, below.

## Build and run

Prerequisites: Node 20+, a current stable Rust (`rustup update`), and the
[Tauri system dependencies](https://tauri.app/start/prerequisites/) for your OS
(on Windows: Microsoft C++ Build Tools and WebView2, which Windows 11 already has).

```bash
npm install
npm run app:dev      # desktop app with hot reload
npm run app:build    # installers in src-tauri/target/release/bundle/
npx tauri build --bundles nsis   # Windows setup .exe only (quicker)
```

The UI also runs in a plain browser, which is the quickest way to work on it:

```bash
npm run dev          # http://localhost:5173  (saving downloads the file instead)
```

## How it works

| Part | File | Notes |
| --- | --- | --- |
| App shell | `src/main.js` | Tabs, toolbar, menu, keyboard, and the commands (save, print, page tools, signing). |
| One document | `src/doc.js` | PDF.js rendering (lazy, released off-screen), zoom, find, thumbnails, outline, form-line snapping. |
| Annotation editing | `src/annots.js` | One SVG overlay per page. Geometry is in page units (PDF points, top-left origin), independent of zoom. |
| Writing and reading back | `src/export.js` | pdf-lib writes real PDF annotations with appearance streams. Each carries its Pitstamp description under a private `/Pitstamp` key; on open those are lifted back out into editable objects. |
| Page edits | `src/pageops.js` | Rotate, delete, move, extract, append. |
| Certificate signing | `src/certsign.js` | PKCS#7 detached signature via @signpdf and node-forge. Loaded on demand. |
| Signature dialog | `src/signature.js` | Outputs a cropped transparent PNG. |
| Icons | `src/icons.js` | Inline SVG icon set. |
| Native shell | `src/platform.js`, `src-tauri/src/lib.rs` | Native Open/Save dialogs, raw-bytes file IO limited to files the user chose, "Open with", single instance, drag and drop, navigation guard, unsaved-changes guard. |
| Brand | `src/brand/icon.svg`, `src/style.css` | The logo (source for every app icon via `npx tauri icon src/brand/icon.svg`) and the colour palette as CSS variables, light and dark. |

Saving: form values are written by PDF.js (`saveDocument`), annotations are then
added by pdf-lib, the file is written to a temp file and renamed over the
target, and the view reloads from the saved bytes.

## Keeping your original safe

- The first time you save over a file you opened, Pitstamp asks: **Save a copy** (the default), **Replace original**, or cancel.
- After saving, undo still works, so a wrong save can be undone and saved again.
- **More > Restore original (as opened)** puts back the file exactly as it was when you opened it, for as long as it stays open. That too can be undone.

## Keyboard

`Ctrl+O` open, `Ctrl+S` save, `Ctrl+Shift+S` save as, `Ctrl+P` print, `Ctrl+W` close tab, `Ctrl+Tab` next tab,
`Ctrl+F` find, `Enter` / `Shift+Enter` or `F3` next / previous match, `Ctrl +/-/0` zoom,
`Ctrl+Z / Ctrl+Y` undo/redo, `Del` delete selection, `Esc` back to Select. `Enter` confirms a dialog.
`PgUp` / `PgDn` / `Space` / `Home` / `End` and the arrow keys scroll; with an annotation selected the arrow keys nudge it (`Shift` for bigger steps).
`Ctrl+wheel` and touchpad pinch zoom around the pointer. `Ctrl+1` actual size, `Ctrl+2` fit page (`Ctrl+0` fit width).
Tools: `V` select, `P` pan, `H` highlight, `T` text, `D` draw, `R` rectangle, `E` ellipse,
`L` line, `A` arrow, `N` note, `C` tick, `X` cross, `S` sign. Double-click a text box or note to edit it.

## Known limits

- Only annotations made in Pitstamp are re-editable. Annotations from other apps are shown but cannot be changed. Placed signature images become part of the page on save and cannot be moved afterwards.
- Added text uses Helvetica, or the bundled DejaVu Sans for other scripts (Greek, Cyrillic, symbols and more). CJK and emoji are not covered and are saved as `?`.
- Password-protected PDFs open, but cannot be saved into, signed, or have their pages edited.
- Certificate signing produces a valid `adbe.pkcs7.detached` signature with no visible signature box and no timestamp authority. Any later save of the signed file invalidates it (Pitstamp warns first).
- Appended pages keep their appearance, but form fields on them are no longer fillable.
- Undo covers annotations, signatures and page edits (rotate, delete, move, insert), and survives saving. Text typed into form fields uses the field's own Ctrl+Z, not the toolbar undo. History is gone once the document is closed.
- XFA forms and PDF JavaScript are not supported (scripting is deliberately off).
- Remembered signatures are kept in the app's local storage, unencrypted.
- The app only reopens files you chose in it before (the 50 most recent); anything else has to be opened through Open, drag and drop, or "Open with".

## Security

Pitstamp treats every PDF as untrusted:

- it makes no network requests, and its content policy blocks any;
- JavaScript and XFA inside PDFs never run;
- the window can only read or write files you chose yourself;
- links open in your browser after you confirm, never inside the app;
- annotation data read back from a file is validated before use.

Details and how to report a problem: [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome. `npm run dev` gives you the whole UI in a
browser with hot reload, which is the quickest way to try a change; run
Run `npm run check` before opening a pull request. It is the local CI: version numbers agree, no network addresses in the source, the content security policy is still strict, unit tests (`npm test`), the frontend build, `cargo fmt --check` and `cargo clippy`. `npm run check -- --fast` skips clippy.

## Licence

[MIT](LICENSE). Pitstamp builds on [PDF.js](https://github.com/mozilla/pdf.js) (Apache-2.0),
[pdf-lib](https://github.com/Hopding/pdf-lib) (MIT), [node-signpdf](https://github.com/vbuch/node-signpdf) (MIT),
[Tauri](https://tauri.app) (MIT/Apache-2.0) and the [DejaVu fonts](https://dejavu-fonts.github.io/License.html).
