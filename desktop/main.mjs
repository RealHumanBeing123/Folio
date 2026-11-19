import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.mjs';
import { Library } from '../core/library.mjs';
import { PROVIDERS } from '../core/constants.mjs';
import { complete, listModels, validateProvider } from '../core/providers.mjs';
import { toMarkdown } from '../core/summarize.mjs';
import { loadSample } from './sample.mjs';
import { getChatgptConnection, stopChatgptConnections, trustedLoginUrl } from '../core/chatgpt.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
if (process.env.FOLIO_DATA_DIR) app.setPath('userData', path.resolve(process.env.FOLIO_DATA_DIR));
app.setName('Folio');
let window, library, store;
const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
  app.whenReady().then(start).catch(error => { dialog.showErrorBox('Folio could not start', error.message); app.quit(); });
}
function decrypt(cipher) { try { return safeStorage.decryptString(Buffer.from(cipher, 'base64')); } catch { throw new Error('The saved credential cannot be decrypted on this computer. Enter it again in AI settings.'); } }
function encrypt(key) { if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw new Error('An operating-system credential store is required to save an API key.'); return safeStorage.encryptString(key).toString('base64'); }
function resolveProvider(draft) {
  const original = store.state.settings.providers[draft?.id]; if (!original) throw new Error('Unknown provider.');
  const definition = PROVIDERS.find(p => p.id === draft.id);
  return { ...original, runtimeDirectory: path.join(store.directory, definition.kind === 'chatgpt' ? 'chatgpt' : 'copilot'), kind: definition.kind, baseUrl: String(draft.baseUrl ?? original.baseUrl).trim(), model: String(draft.model ?? original.model).trim(), apiKey: definition.kind === 'chatgpt' || draft.clearKey ? '' : draft.apiKey?.trim() || (original.encryptedKey ? decrypt(original.encryptedKey) : '') };
}
function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Untrusted request.');
    return callback(...args);
  });
}
async function start() {
  store = await new Store(path.join(app.getPath('userData'), 'library')).init();
  library = new Library(store, { decrypt });
  window = new BrowserWindow({ width: 1510, height: 980, minWidth: 1080, minHeight: 720, title: 'Folio', icon: path.join(here, '../assets/folio.ico'), backgroundColor: '#f6f7f4', autoHideMenuBar: true, webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_, __, callback) => callback(false));
  library.on('update', state => { if (!window.isDestroyed()) window.webContents.send('library:update', state); });
  const chatgpt = getChatgptConnection(path.join(store.directory, 'chatgpt'));
  chatgpt.on('account', state => { if (!window.isDestroyed()) window.webContents.send('chatgpt:update', state); });
  const idleForAuth = () => { if (library.job?.running) throw new Error('Finish or cancel the summary queue before changing ChatGPT accounts.'); };
  handle('chatgpt:status', () => chatgpt.refresh());
  handle('chatgpt:sign-in', async method => {
    idleForAuth(); const result = await chatgpt.login(method);
    if (result.url) { try { await shell.openExternal(trustedLoginUrl(result.url)); } catch { await chatgpt.cancelLogin(); throw new Error('Could not open your browser. Try signing in with a device code.'); } }
    return result.state;
  });
  handle('chatgpt:reopen-login', async () => { if (!chatgpt.authUrl) throw new Error('Start a new sign-in first.'); await shell.openExternal(trustedLoginUrl(chatgpt.authUrl)); });
  handle('chatgpt:cancel-login', () => chatgpt.cancelLogin());
  handle('chatgpt:sign-out', async () => { idleForAuth(); return chatgpt.logout(); });
  handle('library:state', () => library.snapshot());
  handle('library:add-folder', async () => { const result = await dialog.showOpenDialog(window, { title: 'Add a folder to your library', properties: ['openDirectory'] }); if (result.canceled) return null; return library.scan(result.filePaths[0]); });
  handle('library:rescan', async () => { const results = []; for (const folder of store.state.folders) { try { results.push(await library.scan(folder)); } catch (error) { results.push({ warnings: [error.message] }); } } return results; });
  handle('library:annotate', async (id, patch) => { if (library.job?.running && patch.mode) throw new Error('Wait for the summary queue before changing document type.'); await store.annotate(id, patch); library.broadcast(); });
  handle('library:summary', id => library.summary(id));
  handle('library:generate', (ids, force) => library.start(ids, force === true));
  handle('library:cancel', () => library.cancel());
  handle('settings:save', async patch => {
    if (['light', 'dark'].includes(patch.theme)) store.state.settings.theme = patch.theme;
    if (patch.provider) {
      const p = resolveProvider(patch.provider);
      // Permit choosing a provider before credentials/model are filled in.
      if (p.baseUrl || ['copilot', 'chatgpt'].includes(p.kind)) validateProvider({ ...p, apiKey: p.apiKey || 'pending' }, false);
      const saved = { ...store.state.settings.providers[p.id], baseUrl: p.baseUrl, model: p.model };
      if (p.kind === 'chatgpt' || patch.provider.clearKey) delete saved.encryptedKey;
      else if (patch.provider.apiKey?.trim()) saved.encryptedKey = encrypt(patch.provider.apiKey.trim());
      store.state.settings.providers[p.id] = saved; store.state.settings.activeProvider = p.id;
    }
    await store.save(); library.broadcast(); return library.snapshot();
  });
  handle('provider:models', draft => listModels(resolveProvider(draft), AbortSignal.timeout(30000)));
  handle('provider:test', async draft => { const text = await complete(resolveProvider(draft), 'Follow the user instruction.', 'Reply with the single word OK.', { maxTokens: 1024, signal: AbortSignal.timeout(60000) }); return { ok: !!text, message: 'Connection successful. The model responded.' }; });
  const fileById = id => { const file = store.state.files[id]; if (!file) throw new Error('File not found.'); return file; };
  handle('library:open', async id => { const error = await shell.openPath(fileById(id).path); if (error) throw new Error(error); });
  handle('library:reveal', id => shell.showItemInFolder(fileById(id).path));
  handle('library:export', async id => { const result = await library.summary(id); if (!result) throw new Error('Generate a summary first.'); const selection = await dialog.showSaveDialog(window, { defaultPath: `${path.parse(fileById(id).name).name}-summary.md`, filters: [{ name: 'Markdown document', extensions: ['md'] }] }); if (!selection.canceled) { if (path.resolve(selection.filePath).toLowerCase() === path.resolve(fileById(id).path).toLowerCase()) throw new Error('Choose a different location from the original document.'); await fs.writeFile(selection.filePath, toMarkdown(result), 'utf8'); return true; } return false; });
  handle('library:sample', async () => { await loadSample(library); return library.snapshot(); });
  await window.loadFile(path.join(here, '../dist/index.html'));
  // Recheck source fingerprints at startup; cached summaries never trigger AI calls.
  for (const folder of store.state.folders) { try { await library.scan(folder); } catch {} }
  window.on('close', event => { if (library.job?.running) { const choice = dialog.showMessageBoxSync(window, { type: 'question', buttons: ['Keep summarizing', 'Cancel and close'], defaultId: 0, cancelId: 0, message: 'A summary is still running.', detail: 'Completed sections have been saved. You can resume the remaining sections later.' }); if (choice === 0) event.preventDefault(); else library.cancel(); } });
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => stopChatgptConnections());
