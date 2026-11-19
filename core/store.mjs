import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { EXTENSIONS, MAX_FILE_BYTES, PROVIDERS } from './constants.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
export async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest('hex');
}
export async function atomicWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fs.rename(temp, file);
}
export class Store {
  constructor(directory) { this.directory = directory; this.pending = Promise.resolve(); }
  async init() {
    await fs.mkdir(this.directory, { recursive: true });
    try { this.state = JSON.parse(await fs.readFile(path.join(this.directory, 'library.json'), 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error('The library index could not be read. Your existing data has been preserved. Restore library.json from a backup.');
      this.state = { version: 1, folders: [], files: {}, settings: { theme: 'light', activeProvider: 'chatgpt', providers: Object.fromEntries(PROVIDERS.map(p => [p.id, { ...p }])) } };
    }
    if (this.state.version !== 1) throw new Error('This library was created by a different version of Folio.');
    for (const provider of PROVIDERS) {
      this.state.settings.providers[provider.id] ??= { ...provider };
      Object.assign(this.state.settings.providers[provider.id], { name: provider.name, hint: provider.hint, kind: provider.kind });
    }
    if (this.state.settings.connectionVersion !== 2) {
      const current = this.state.settings.providers[this.state.settings.activeProvider];
      if ((current?.id === 'openai' && !current.encryptedKey) || !current?.model) this.state.settings.activeProvider = 'chatgpt';
      this.state.settings.connectionVersion = 2;
      await this.save();
    }
    return this;
  }
  save() {
    const snapshot = structuredClone(this.state);
    this.pending = this.pending.catch(() => {}).then(() => atomicWrite(path.join(this.directory, 'library.json'), snapshot));
    return this.pending;
  }
  cacheFile(key) { if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid cache key.'); return path.join(this.directory, 'summaries', `${key}.json`); }
  async getCache(key) { if (!key) return null; try { return JSON.parse(await fs.readFile(this.cacheFile(key), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error('A cached summary is unreadable. Regenerate this file to replace it.'); } }
  async putCache(key, result) { await atomicWrite(this.cacheFile(key), result); }
  async scan(root) {
    try { root = await fs.realpath(root); }
    catch { for (const file of Object.values(this.state.files)) if (file.root === root) file.missing = true; await this.save(); throw new Error(`Folder unavailable: ${root}`); }
    if (!(await fs.stat(root)).isDirectory()) throw new Error('Choose a folder.');
    const seen = new Set(); const warnings = []; let count = 0;
    const walk = async directory => {
      let entries;
      try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { warnings.push(`Cannot read ${directory}`); return; }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) { if (!['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information'].includes(entry.name)) await walk(fullPath); continue; }
        const extension = path.extname(entry.name).toLowerCase();
        if (!entry.isFile() || !EXTENSIONS.has(extension)) continue;
        if (++count > 10000) throw new Error('This folder has more than 10,000 supported files. Choose a smaller folder.');
        const id = digest(process.platform === 'win32' ? fullPath.toLowerCase() : fullPath);
        seen.add(id);
        try {
          const stat = await fs.stat(fullPath);
          const hash = stat.size <= MAX_FILE_BYTES ? await hashFile(fullPath) : null;
          const old = this.state.files[id] || {};
          this.state.files[id] = { ...old, id, name: entry.name, path: fullPath, folder: directory, root, extension: extension.slice(1), size: stat.size, modified: stat.mtimeMs, hash, notes: old.notes || '', rating: old.rating || 0, mode: old.mode || 'auto', missing: false, error: stat.size > MAX_FILE_BYTES ? 'File exceeds the 100 MB limit.' : (old.hash === hash ? old.error : null) };
        } catch { warnings.push(`Cannot read ${fullPath}`); }
      }
    };
    await walk(root);
    for (const file of Object.values(this.state.files)) if (file.root === root && !seen.has(file.id)) file.missing = true;
    if (!this.state.folders.includes(root)) this.state.folders.push(root);
    await this.save();
    return { count, warnings };
  }
  async annotate(id, patch) {
    const file = this.state.files[id]; if (!file) throw new Error('File not found.');
    if (typeof patch.notes === 'string') file.notes = patch.notes.slice(0, 20000);
    if ([-1, 0, 1].includes(patch.rating)) file.rating = patch.rating;
    if (['auto', 'article', 'book'].includes(patch.mode)) file.mode = patch.mode;
    await this.save(); return file;
  }
}
