import fs from 'node:fs/promises';
import path from 'node:path';
import yauzl from 'yauzl';
import { XMLParser } from 'fast-xml-parser';
import { MAX_FILE_BYTES } from './constants.mjs';
const MAX_TEXT = 8_000_000;
const array = value => value == null ? [] : Array.isArray(value) ? value : [value];
export const clean = text => String(text || '').replace(/\u0000/g, '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
function decode(text) { return text.replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => String.fromCodePoint(Math.min(0x10ffff, n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n)))).replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"); }
export function htmlText(html) { return clean(decode(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<\/(p|div|h[1-6]|li|tr|section)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '))); }
async function readZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const files = new Map(); let total = 0; let entries = 0; let settled = false;
      const fail = e => { if (!settled) { settled = true; zip.close(); reject(e); } };
      zip.on('error', fail);
      zip.on('end', () => { if (!settled) resolve(files); });
      zip.on('entry', entry => {
        if (++entries > 20000 || (total += entry.uncompressedSize) > 150 * 1024 * 1024) return fail(new Error('Archive is too large to safely read.'));
        if (/\/$/.test(entry.fileName) || !/\.(xml|opf|ncx|xhtml|html|htm)$/i.test(entry.fileName)) return zip.readEntry();
        if (entry.uncompressedSize > 15 * 1024 * 1024) return fail(new Error('An archive section exceeds the 15 MB limit.'));
        zip.openReadStream(entry, (err, stream) => {
          if (err) return fail(err);
          const chunks = []; let size = 0;
          stream.on('error', fail);
          stream.on('data', chunk => { size += chunk.length; if (size > 15 * 1024 * 1024) { stream.destroy(); fail(new Error('Archive section is too large.')); } else chunks.push(chunk); });
          stream.on('end', () => { files.set(entry.fileName, Buffer.concat(chunks).toString('utf8')); if (!settled) zip.readEntry(); });
        });
      }); zip.readEntry();
    });
  });
}
const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, processEntities: false });
const textValue = value => typeof value === 'object' ? value?.['#text'] || '' : value || '';
async function epub(buffer) {
  const files = await readZip(buffer);
  if (files.has('META-INF/encryption.xml')) throw new Error('This EPUB contains encrypted resources. Use a DRM-free, unencrypted copy.');
  const container = parser.parse(files.get('META-INF/container.xml') || '');
  const opfPath = array(container.container?.rootfiles?.rootfile)[0]?.['@_full-path'];
  if (!opfPath || !files.has(opfPath)) throw new Error('The EPUB package is missing its reading order.');
  const pkg = parser.parse(files.get(opfPath)).package;
  const manifest = new Map(array(pkg.manifest?.item).map(item => [item['@_id'], item]));
  const chapters = [];
  for (const ref of array(pkg.spine?.itemref)) {
    const item = manifest.get(ref['@_idref']); if (!item) continue;
    const filename = path.posix.normalize(path.posix.join(path.posix.dirname(opfPath), decodeURIComponent(item['@_href'].split('#')[0])));
    const html = files.get(filename); if (!html) throw new Error(`EPUB content is missing: ${filename}`);
    if (String(item['@_properties'] || '').split(' ').includes('nav')) continue;
    const text = htmlText(html); if (!text) continue;
    const heading = html.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1] || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    const internal = splitChapters(text);
    for (const part of internal.length > 1 ? internal : [{ title: heading ? htmlText(heading) : `Section ${chapters.length + 1}`, text }]) {
      chapters.push({ title: part.title, text: `[Section ${chapters.length + 1}: ${filename}]\n${part.text}` });
    }
  }
  return { title: decode(String(textValue(pkg.metadata?.title))), authors: array(pkg.metadata?.creator).map(v => decode(String(textValue(v)))).filter(Boolean), chapters, isBook: true, warnings: ['EPUB sections follow the publisher’s reading order. Front matter and appendices may appear as separate sections.'] };
}
export function splitChapters(text) {
  const expression = /^(?:#{1,3}\s*)?(?:chapter|part|book)\s+(?:\d+|[IVXLCDM]+|one|two|three|four|five|six|seven|eight|nine|ten)\b[^\n]*$/gim;
  const matches = [...text.matchAll(expression)];
  if (matches.length < 2) return [];
  const result = [];
  if (matches[0].index > 0 && text.slice(0, matches[0].index).trim()) result.push({ title: 'Front matter', text: text.slice(0, matches[0].index) });
  matches.forEach((match, i) => result.push({ title: match[0].replace(/^#+\s*/, ''), text: text.slice(match.index, matches[i + 1]?.index ?? text.length) }));
  return result;
}
export function chunks(text, max = 18000) {
  const result = []; let rest = text;
  while (rest.length > max) { let at = rest.lastIndexOf('\n', max); if (at < max / 2) at = rest.lastIndexOf(' ', max); if (at < max / 2) at = max; result.push(rest.slice(0, at)); rest = rest.slice(at); }
  if (rest.trim()) result.push(rest); return result;
}
async function pdf(buffer) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: true });
  const document = await task.promise;
  try {
    const metadata = await document.getMetadata(); const pages = []; const warnings = []; let empty = 0;
    if (document.numPages > 3000) throw new Error('PDF exceeds the 3,000-page limit. Split it into smaller volumes.');
    for (let i = 1; i <= document.numPages; i++) {
      const page = await document.getPage(i); const content = await page.getTextContent();
      let text = ''; let lastY;
      for (const item of content.items) { if (!('str' in item)) continue; const y = item.transform?.[5]; if (lastY != null && y !== lastY) text += '\n'; text += item.str + (item.hasEOL ? '\n' : ' '); lastY = y; }
      text = clean(text); if (text.length < 20) empty++;
      pages.push(`[Page ${i}]\n${text}`); page.cleanup();
    }
    if (empty === document.numPages) throw new Error('This PDF has no readable text. Run OCR on the PDF, then add the searchable copy.');
    if (empty) warnings.push(`${empty} page(s) have little or no extractable text. Images, charts, and scanned pages may be missing; OCR is not included.`);
    const outline = await document.getOutline(); const boundaries = [];
    for (const item of outline || []) {
      try { const dest = typeof item.dest === 'string' ? await document.getDestination(item.dest) : item.dest; if (dest?.[0] != null) boundaries.push({ title: item.title, page: typeof dest[0] === 'number' ? dest[0] : await document.getPageIndex(dest[0]) }); } catch {}
    }
    boundaries.sort((a, b) => a.page - b.page);
    const unique = boundaries.filter((b, i) => b.page >= 0 && b.page < pages.length && (!i || b.page !== boundaries[i - 1].page));
    let chapters = [];
    if (unique.length > 1) {
      if (unique[0].page > 0) unique.unshift({ title: 'Front matter', page: 0 });
      chapters = unique.map((b, i) => ({ title: b.title, text: pages.slice(b.page, unique[i + 1]?.page ?? pages.length).join('\n\n') }));
    }
    const text = pages.join('\n\n');
    const detected = splitChapters(text);
    return { title: metadata.info?.Title || '', authors: metadata.info?.Author ? [metadata.info.Author] : [], text, chapters: chapters.length ? chapters : detected, isBook: detected.length > 1, warnings, pages: pages.length };
  } finally { await task.destroy(); }
}
export async function extract(file) {
  const stat = await fs.stat(file.path); if (stat.size > MAX_FILE_BYTES) throw new Error('File exceeds the 100 MB limit.');
  const buffer = await fs.readFile(file.path); const extension = path.extname(file.path).toLowerCase();
  let result;
  if (extension === '.epub') result = await epub(buffer);
  else if (extension === '.pdf') result = await pdf(buffer);
  else if (extension === '.docx') {
    await readZip(buffer); // Enforce archive limits before the document parser expands it.
    const mammoth = (await import('mammoth')).default;
    const output = await mammoth.convertToHtml({ buffer }, { externalFileAccess: false });
    const text = htmlText(output.value);
    result = { text, chapters: splitChapters(text), warnings: output.messages.filter(m => m.type === 'error').map(m => m.message) };
  } else if (extension === '.doc') {
    const WordExtractor = (await import('word-extractor')).default;
    const doc = await new WordExtractor().extract(buffer);
    const text = clean([doc.getBody(), doc.getFootnotes(), doc.getEndnotes(), doc.getTextboxes()].filter(Boolean).join('\n\n'));
    result = { text, chapters: splitChapters(text) };
  } else {
    const text = /\.html?$/.test(extension) ? htmlText(buffer.toString('utf8')) : clean(buffer.toString('utf8'));
    result = { text, chapters: splitChapters(text) };
  }
  result.title ||= path.basename(file.path, extension); result.authors ||= []; result.warnings ||= [];
  const whole = result.text || result.chapters.map(c => c.text).join('\n\n');
  if (whole.length > MAX_TEXT) throw new Error('Extracted text exceeds the 8-million-character limit. Split the document.');
  if (!whole.trim()) throw new Error('No readable text was found. The file may be empty, scanned, or encrypted.');
  const book = file.mode === 'book' || (file.mode !== 'article' && (result.isBook || (extension !== '.pdf' && result.chapters?.length > 1)));
  if (!book) result.chapters = [{ title: result.title, text: whole }];
  else if (!result.chapters?.length) {
    result.chapters = chunks(whole, 24000).map((text, i) => ({ title: `Section ${i + 1}`, text }));
    result.warnings.push('No chapter headings were detected. Numbered sections cover the full text; select Article for one combined summary.');
  }
  result.kind = book ? 'book' : 'article'; delete result.text;
  result.wordCount = whole.split(/\s+/).length;
  return result;
}
