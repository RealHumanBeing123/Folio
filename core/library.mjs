import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs/promises';
import { hashFile, digest } from './store.mjs';
import { TEMPLATE_VERSION, MAX_FILE_BYTES } from './constants.mjs';
import { extractInWorker } from './extraction.mjs';
import { complete, validateProvider, prepareProvider } from './providers.mjs';
import { summarizeChapter } from './summarize.mjs';

export class Library extends EventEmitter {
  constructor(store, { decrypt = () => '', extract = extractInWorker, invoke = complete } = {}) { super(); this.store = store; this.decrypt = decrypt; this.extract = extract; this.invoke = invoke; this.job = null; }
  snapshot() {
    const { files, folders, settings } = this.store.state;
    const providers = Object.fromEntries(Object.entries(settings.providers).map(([id, p]) => { const { encryptedKey, apiKey, ...safe } = p; return [id, { ...safe, hasKey: !!encryptedKey }]; }));
    return { files: Object.values(files).map(file => ({ ...file, status: file.missing ? 'missing' : file.lastSummaryKey && (file.summaryHash !== file.hash || file.summaryMode !== file.mode || file.summaryVersion !== TEMPLATE_VERSION) ? 'changed' : file.error ? 'error' : file.lastSummaryKey ? (file.summaryComplete ? 'ready' : 'partial') : 'new' })), folders, settings: { ...settings, providers }, scanning: !!this.scanning, job: this.job && { ...this.job, controller: undefined }, cacheDirectory: this.store.directory };
  }
  broadcast() { this.emit('update', this.snapshot()); }
  provider() { const p = this.store.state.settings.providers[this.store.state.settings.activeProvider]; return { ...p, runtimeDirectory: path.join(this.store.directory, p.kind === 'chatgpt' ? 'chatgpt' : 'copilot'), apiKey: p.encryptedKey ? this.decrypt(p.encryptedKey) : '' }; }
  async scan(folder) {
    if (this.job?.running || this.scanning) throw new Error('Wait for the current summary queue or folder scan to finish.');
    this.scanning = true; this.broadcast();
    try { return await this.store.scan(folder); }
    finally { this.scanning = false; this.broadcast(); }
  }
  async summary(id) { return this.store.getCache(this.store.state.files[id]?.lastSummaryKey); }
  async start(ids, force = false) {
    if (this.job?.running || this.scanning) throw new Error('Wait for the current summary queue or folder scan to finish.');
    const unique = [...new Set(ids)]; if (!unique.length || unique.length > 10000 || unique.some(id => !this.store.state.files[id])) throw new Error('Choose valid files to summarize.');
    const provider = await prepareProvider(this.provider()); validateProvider(provider);
    if (this.job?.running || this.scanning) throw new Error('Wait for the current summary queue or folder scan to finish.');
    this.job = { running: true, total: unique.length, finished: 0, failed: 0, message: 'Starting…', currentId: null, errors: [], controller: new AbortController() };
    this.broadcast();
    this.running = this.run(unique, provider, force);
    return { started: true };
  }
  async run(ids, provider, force) {
    const job = this.job; const signal = job.controller.signal;
    try {
      for (const id of ids) {
        if (signal.aborted) break;
        job.currentId = id; const file = this.store.state.files[id];
        const progress = message => { job.message = message; this.broadcast(); };
        try {
          progress(`Reading ${file.name}`);
          if (file.missing) throw new Error('File is no longer available. Reconnect its folder and rescan.');
          if ((await fs.stat(file.path)).size > MAX_FILE_BYTES) throw new Error('File exceeds the 100 MB limit.');
          const hash = await hashFile(file.path); file.hash = hash;
          const snapshot = { ...file };
          const key = digest(JSON.stringify({ hash, mode: snapshot.mode, template: TEMPLATE_VERSION, provider: provider.id, model: provider.model, baseUrl: provider.baseUrl }));
          let cached = force ? null : await this.store.getCache(key);
          if (!cached?.complete) {
            const document = await this.extract(snapshot, signal);
            // Do not cache text read while a source is changing under us.
            if (await hashFile(file.path) !== hash) throw new Error('The file changed while it was being read. Rescan and try again.');
            cached ||= { title: document.title, authors: document.authors, provider: provider.name, providerId: provider.id, model: provider.model, generatedAt: new Date().toISOString(), sourceHash: hash, templateVersion: TEMPLATE_VERSION, kind: document.kind, totalChapters: document.chapters.length, chapters: [], warnings: document.warnings, sourceWords: document.wordCount, complete: false };
            for (let i = cached.chapters.length; i < document.chapters.length; i++) {
              signal.throwIfAborted();
              const summary = await summarizeChapter(document.chapters[i], document, provider, { signal, progress, invoke: this.invoke });
              signal.throwIfAborted();
              cached.chapters.push({ ...summary, sectionTitle: document.chapters[i].title });
              cached.complete = cached.chapters.length === document.chapters.length;
              await this.store.putCache(key, cached);
              Object.assign(file, { lastSummaryKey: key, summaryHash: hash, summaryMode: snapshot.mode, summaryVersion: TEMPLATE_VERSION, summaryComplete: cached.complete, summaryChapters: cached.chapters.length, error: null });
              await this.store.save(); this.broadcast();
            }
          }
          Object.assign(file, { lastSummaryKey: key, summaryHash: hash, summaryMode: snapshot.mode, summaryVersion: TEMPLATE_VERSION, summaryComplete: true, error: null });
          // A change during network generation is visible as stale without destroying the result.
          try { file.hash = await hashFile(file.path); } catch { file.missing = true; }
          await this.store.save(); job.finished++;
        } catch (error) {
          if (signal.aborted) break;
          file.error = error.message; job.failed++; job.errors.push({ name: file.name, message: error.message }); await this.store.save();
        }
        this.broadcast();
      }
    } catch (error) { job.errors.push({ name: 'Library', message: error.message }); job.failed++; }
    finally { job.running = false; job.currentId = null; job.message = signal.aborted ? 'Cancelled. Completed sections are saved.' : `${job.finished} summarized${job.failed ? ` · ${job.failed} need attention` : ''}`; this.broadcast(); }
  }
  cancel() { this.job?.controller.abort(); }
}
