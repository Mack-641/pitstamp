# Security

Pitstamp opens files from strangers, so it is built to assume a PDF may be hostile.

## How it is locked down

- **Offline.** The app makes no network requests. Its content security policy
  only allows loading its own bundled files, so a PDF cannot make it call out.
- **No scripts from PDFs.** JavaScript inside PDFs is never run, XFA forms are
  disabled, and the PDF engine runs with `eval` turned off.
- **File access is limited to files you chose.** The window cannot read or write
  arbitrary paths. The native side only accepts a `.pdf` file that you picked in
  an Open/Save dialog, dropped on the window, or opened with "Open with" (the
  most recent 50 are remembered for the recent-files list). Saves must be PDF data.
- **The window cannot be navigated away.** Links in a PDF never load inside the
  app; after you confirm, `http`, `https` and `mailto` links open in your browser.
- **Least privilege.** The window may only set its title, ask yes/no questions
  and open a web link (`src-tauri/capabilities/default.json`).
- **Data stored in a PDF is validated.** Annotations Pitstamp reads back from a
  file are rebuilt field by field before use.
- **Secrets.** A certificate password is used for one signing and then dropped;
  it is never written to disk. A PDF's open password is kept in memory only
  while that document is open.

## Things to know

- Signatures you tick "Keep for reuse" are stored unencrypted in the app's data
  folder on your computer. Use "Forget" to remove them.
- Opening a PDF from a network share contacts that file server, as with any app.
- Release builds are not code-signed yet, so Windows SmartScreen will warn on install.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use the repository's
private "Report a vulnerability" form (Security tab) so it can be fixed first.
