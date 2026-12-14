// Certificate-based digital signature (PKCS#7 detached, adbe.pkcs7.detached)
// using a PKCS#12 (.p12 / .pfx) file. Loaded on demand: most sessions never need it.
import { Buffer } from 'buffer/';
import { PDFDocument } from 'pdf-lib';

/**
 * @param {Uint8Array} pdfBytes  the finished document (signing must be the last change)
 * @param {Uint8Array} p12Bytes  certificate + private key
 * @param {string} passphrase
 * @param {{reason?: string, name?: string, location?: string, contact?: string}} info
 * @returns {Promise<Uint8Array>} signed PDF
 */
export async function signWithCertificate(pdfBytes, p12Bytes, passphrase, info = {}) {
  globalThis.Buffer ??= Buffer; // the signing libraries expect Node's Buffer global
  // These packages are CommonJS; depending on the bundler their exports arrive
  // either directly on the module or under `default`.
  const pick = (mod, name) => mod[name] ?? mod.default?.[name];
  const [placeholderModule, signpdfModule, signerModule] = await Promise.all([
    import('@signpdf/placeholder-pdf-lib'),
    import('@signpdf/signpdf'),
    import('@signpdf/signer-p12'),
  ]);
  const pdflibAddPlaceholder = pick(placeholderModule, 'pdflibAddPlaceholder');
  const P12Signer = pick(signerModule, 'P12Signer');
  const signpdf = [signpdfModule.default?.default, signpdfModule.default, signpdfModule].find((m) => typeof m?.sign === 'function');

  // A signer reads its certificate buffer once, so each signing needs a fresh one.
  const newSigner = () => new P12Signer(Buffer.from(p12Bytes), { passphrase });
  try {
    // Fail early on a wrong password instead of after building the document.
    await newSigner().sign(Buffer.from('probe'), new Date());
  } catch (err) {
    throw new Error(/mac|password|pkcs#12|invalid/i.test(String(err?.message))
      ? 'Could not open the certificate. Check the password and that the file is a .p12/.pfx with a private key.'
      : `Certificate error: ${err?.message ?? err}`);
  }

  let doc;
  try {
    doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  } catch (err) {
    throw new Error(/encrypt/i.test(err.message) ? 'A password-protected PDF cannot be signed.' : err.message);
  }
  pdflibAddPlaceholder({
    pdfDoc: doc,
    reason: info.reason || 'Document signed',
    name: info.name || '',
    location: info.location || '',
    contactInfo: info.contact || '',
    signatureLength: 16384,
    appName: 'Pitstamp',
  });
  // The byte-range maths needs a classic (uncompressed) cross-reference table.
  const prepared = await doc.save({ useObjectStreams: false });
  const signed = await signpdf.sign(Buffer.from(prepared), newSigner());
  return new Uint8Array(signed);
}
