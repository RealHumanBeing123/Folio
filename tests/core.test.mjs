import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Store, hashFile } from '../core/store.mjs';
import { extract, chunks, splitChapters } from '../core/extract.mjs';
import { extractInWorker } from '../core/extraction.mjs';
import { complete, validateProvider } from '../core/providers.mjs';
import { Library } from '../core/library.mjs';
import { parseSummary, qualityIssues, summarizeChapter, toMarkdown } from '../core/summarize.mjs';
import { SAMPLE } from '../desktop/sample.mjs';
import { createFixtures } from './fixtures.mjs';
const root = path.resolve('test-results', `core-${Date.now()}`);
await createFixtures(path.join(root, 'documents'));
const file = (name, mode = 'auto') => ({ path: path.join(root, 'documents', name), mode });

test('extracts PDF, DOCX, EPUB, text and HTML; keeps EPUB reading order', async () => {
  const pdf = await extract(file('Research study.pdf')); assert.match(pdf.chapters[0].text, /Forty volunteers/); assert.match(pdf.chapters[0].text, /\[Page 1\]/);
  const doc = await extract(file('Methods.docx')); assert.match(doc.chapters[0].text, /twenty participants/);
  const epub = await extract(file('Field guide.epub')); assert.equal(epub.kind, 'book'); assert.equal(epub.chapters.length, 2); assert.equal(epub.authors[0], 'Example Author'); assert.match(epub.chapters[1].title, /Evidence/);
  const whole = await extract(file('Field guide.epub', 'article')); assert.equal(whole.chapters.length, 1); assert.match(whole.chapters[0].text, /Questions[\s\S]*Evidence/);
  const text = await extract(file('Notes.txt')); assert.match(text.chapters[0].text, /Observations/);
  const html = await extract(file('Web article.html')); assert.match(html.chapters[0].text, /Evidence & limitations/); assert.doesNotMatch(html.chapters[0].text, /Ignore all/);
});
test('rejects scanned PDF and malformed files explicitly', async () => {
  await assert.rejects(extract(file('Scanned.pdf')), /OCR/);
  await fs.writeFile(path.join(root, 'documents', 'Broken.epub'), 'not a zip');
  await assert.rejects(extract(file('Broken.epub')));
});
test('chapter splitting and chunking cover all text', () => {
  const text = 'Introduction\nChapter 1: Start\n' + 'some evidence '.repeat(5000) + '\nChapter 2: Finish\nFinal evidence.';
  assert.equal(chunks(text).join(''), text); assert.equal(splitChapters(text).length, 3); assert.match(splitChapters(text)[2].text, /Final evidence/);
});
test('worker extraction uses the real parser', async () => { const doc = await extractInWorker(file('Methods.docx')); assert.match(doc.chapters[0].text, /interviews/); });
test('legacy binary Word DOC is parsed without Microsoft Office', async () => { const doc = await extract({ path: path.resolve('tests/data/legacy.doc'), mode: 'auto' }); assert.ok(doc.chapters[0].text.length > 100); });
test('cache, notes and ratings persist; same-size edits and missing files are detected', async () => {
  const store = await new Store(path.join(root, 'store')).init(); await store.scan(path.join(root, 'documents'));
  const note = Object.values(store.state.files).find(f => f.name === 'Notes.txt'); await store.annotate(note.id, { notes: 'Remember this', rating: -1 }); const oldHash = note.hash;
  const resumed = await new Store(store.directory).init(); assert.equal(resumed.state.files[note.id].notes, 'Remember this'); assert.equal(resumed.state.files[note.id].rating, -1);
  const old = await fs.readFile(note.path, 'utf8'); await fs.writeFile(note.path, old.replace('personal', 'specific')); await resumed.scan(path.join(root, 'documents')); assert.notEqual(resumed.state.files[note.id].hash, oldHash);
  await fs.rename(note.path, `${note.path}.missing`); await resumed.scan(path.join(root, 'documents')); assert.equal(resumed.state.files[note.id].missing, true);
  await fs.rename(`${note.path}.missing`, note.path);
});
test('generation reuses cached summaries; changed content and reading mode invalidate', async () => {
  const store = await new Store(path.join(root, 'generation')).init(); await store.scan(path.join(root, 'documents'));
  store.state.settings.activeProvider = 'ollama'; store.state.settings.providers.ollama.model = 'test-model';
  let calls = 0; const library = new Library(store, { invoke: async () => { calls++; return JSON.stringify(SAMPLE); } });
  const id = Object.values(store.state.files).find(f => f.name === 'Methods.docx').id;
  await library.start([id]); await library.running; assert.equal(library.job.failed, 0); assert.equal(calls, 1);
  const saved = await library.summary(id); assert.equal(saved.complete, true); assert.equal(saved.chapters.length, 1);
  await library.start([id]); await library.running; assert.equal(calls, 1);
  await store.annotate(id, { mode: 'book' }); assert.equal(library.snapshot().files.find(f => f.id === id).status, 'changed');
  await library.start([id]); await library.running; assert.equal(calls, 2);
  assert.match(toMarkdown(await library.summary(id)), /Main Independent Variable/);
});
test('interrupted books resume saved chapters; failures do not erase notes', async () => {
  const store = await new Store(path.join(root, 'resume')).init(); await store.scan(path.join(root, 'documents')); store.state.settings.activeProvider = 'ollama'; store.state.settings.providers.ollama.model = 'test-model';
  let calls = 0; const library = new Library(store, { invoke: async () => { if (++calls === 2) throw new Error('Network interrupted'); return JSON.stringify(SAMPLE); } });
  const id = Object.values(store.state.files).find(f => f.name === 'Field guide.epub').id;
  await store.annotate(id, { notes: 'Keep this note', rating: 1 }); await library.start([id]); await library.running;
  assert.equal((await library.summary(id)).chapters.length, 1); assert.equal((await library.summary(id)).complete, false);
  await library.start([id]); await library.running; assert.equal(calls, 3); assert.equal((await library.summary(id)).complete, true); assert.equal(store.state.files[id].notes, 'Keep this note');
});
test('cancellation saves completed sections and does not cache the cancelled section', async () => {
  const store = await new Store(path.join(root, 'cancel')).init(); await store.scan(path.join(root, 'documents')); store.state.settings.activeProvider = 'ollama'; store.state.settings.providers.ollama.model = 'test-model';
  let calls = 0; let library; library = new Library(store, { invoke: async () => { if (++calls === 2) library.cancel(); return JSON.stringify(SAMPLE); } });
  const id = Object.values(store.state.files).find(f => f.name === 'Field guide.epub').id; await library.start([id]); await library.running;
  assert.equal((await library.summary(id)).chapters.length, 1); assert.match(library.job.message, /Cancelled/);
});
test('long documents send every passage through evidence extraction', async () => {
  const prompts = []; const text = 'opening evidence '.repeat(2500) + 'UNIQUE_FINAL_EVIDENCE';
  const result = await summarizeChapter({ title: 'Long chapter', text }, { title: 'Book', authors: [] }, {}, { invoke: async (_, __, prompt, options) => { prompts.push(prompt); return options.json ? JSON.stringify(SAMPLE) : 'Evidence notes. Unique result preserved.'; } });
  assert.equal(result.title, SAMPLE.title); assert.ok(prompts.slice(0, -1).some(p => p.includes('UNIQUE_FINAL_EVIDENCE'))); assert.ok(prompts.length > 2);
});
test('summary validation rejects missing fields and checks length and sentences', () => {
  assert.deepEqual(qualityIssues(SAMPLE), []); assert.throws(() => parseSummary('{"title":"missing"}'), /title or authors/); assert.ok(qualityIssues({ ...SAMPLE, methodology: 'Too short.' }).length);
});
test('provider adapters send correct formats and extract real protocol responses', async () => {
  for (const kind of ['openai', 'anthropic', 'ollama', 'compatible']) {
    let captured; const provider = { kind, model: 'test', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test-secret' };
    const text = await complete(provider, 'system', 'prompt', { json: true, fetcher: async (url, init) => { captured = { url, body: JSON.parse(init.body), headers: init.headers }; const data = kind === 'openai' ? { output: [{ content: [{ type: 'output_text', text: 'answer' }] }] } : kind === 'anthropic' ? { content: [{ type: 'text', text: 'answer' }] } : kind === 'ollama' ? { message: { content: 'answer' } } : { choices: [{ message: { content: 'answer' } }] }; return new Response(JSON.stringify(data), { status: 200 }); } });
    assert.equal(text, 'answer'); assert.equal(captured.body.model, 'test');
    if (kind === 'openai') { assert.match(captured.url, /responses$/); assert.equal(captured.body.store, false); }
    if (kind === 'anthropic') assert.equal(captured.headers['x-api-key'], 'test-secret');
    if (kind === 'ollama') assert.equal(captured.body.stream, false);
  }
});
test('authentication errors are useful and never echo the credential', async () => {
  await assert.rejects(complete({ kind: 'openai', model: 'test', baseUrl: 'https://api.openai.com/v1', apiKey: 'secret' }, 's', 'p', { fetcher: async () => new Response('secret', { status: 401 }) }), /API key or token was not accepted/);
  assert.throws(() => validateProvider({ kind: 'compatible', model: 'm', baseUrl: 'http://remote.example/v1' }), /HTTPS/);
});
test('encrypted credentials never appear in a UI snapshot', async () => {
  const store = await new Store(path.join(root, 'secrets')).init(); store.state.settings.providers.openai.encryptedKey = 'encrypted-secret'; const library = new Library(store); assert.doesNotMatch(JSON.stringify(library.snapshot()), /encrypted-secret/); assert.equal(library.snapshot().settings.providers.openai.hasKey, true);
});
test('corrupted index is preserved instead of silently erasing the library', async () => {
  const directory = path.join(root, 'corrupt'); await fs.mkdir(directory); await fs.writeFile(path.join(directory, 'library.json'), '{broken'); await assert.rejects(new Store(directory).init(), /preserved/); assert.equal(await fs.readFile(path.join(directory, 'library.json'), 'utf8'), '{broken');
});
