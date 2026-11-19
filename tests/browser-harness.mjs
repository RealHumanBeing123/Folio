// Test-only transport. The shipped desktop app uses restricted Electron IPC.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../core/store.mjs';
import { Library } from '../core/library.mjs';
import { loadSample, SAMPLE } from '../desktop/sample.mjs';
import { listModels, complete } from '../core/providers.mjs';
import { toMarkdown } from '../core/summarize.mjs';
import { getChatgptConnection } from '../core/chatgpt.mjs';
import { fakeCodex } from './fake-codex.mjs';
export async function harness(directory, fixtures) {
  const token = randomBytes(24).toString('hex'); let store = await new Store(path.join(directory, 'library')).init(); let library = new Library(store); let calls = 0;
  const codex = fakeCodex({ answer: JSON.stringify(SAMPLE) });
  const chatgpt = getChatgptConnection(path.join(store.directory, 'chatgpt')); chatgpt.spawnProcess = codex.spawnProcess; chatgpt.executable = 'test-only-codex';
  const provider = draft => ({ ...draft, runtimeDirectory: path.join(store.directory, 'chatgpt') });
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'test-model' }] })); }
      if (req.url === '/v1/chat/completions') { for await (const _ of req) {} calls++; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(SAMPLE) }, finish_reason: 'stop' }] })); }
      if (req.url === '/rpc') {
        if (req.headers.authorization !== `Bearer ${token}`) { res.statusCode = 403; return res.end(); }
        let input = ''; for await (const part of req) { input += part; if (input.length > 100000) throw new Error('Request too large'); }
        const { method, args } = JSON.parse(input); let result;
        if (method === 'state') result = library.snapshot();
        else if (method === 'chatgptStatus') result = await chatgpt.refresh();
        else if (method === 'chatgptSignIn') result = (await chatgpt.login(...args)).state;
        else if (method === 'chatgptCancelLogin') result = await chatgpt.cancelLogin();
        else if (method === 'chatgptSignOut') result = await chatgpt.logout();
        else if (method === 'chatgptReopenLogin') result = true;
        else if (method === 'addFolder') result = await library.scan(fixtures);
        else if (method === 'rescan') { result = []; for (const folder of store.state.folders) result.push(await library.scan(folder)); }
        else if (method === 'annotate') { await store.annotate(...args); result = true; }
        else if (method === 'summary') result = await library.summary(...args);
        else if (method === 'generate') result = await library.start(...args);
        else if (method === 'cancel') { library.cancel(); result = true; }
        else if (method === 'loadSample') { await loadSample(library); result = library.snapshot(); }
        else if (method === 'models') result = await listModels(provider(args[0]));
        else if (method === 'testProvider') { await complete(provider(args[0]), 'Reply briefly', 'OK', { maxTokens: 1024 }); result = { ok: true, message: 'Connection successful. The model responded.' }; }
        else if (method === 'settings') {
          const patch = args[0]; if (patch.theme) store.state.settings.theme = patch.theme;
          if (patch.provider) { if (patch.provider.apiKey) throw new Error('The browser test harness does not accept credentials.'); const p = patch.provider; store.state.settings.providers[p.id] = { ...store.state.settings.providers[p.id], model: p.model, baseUrl: p.baseUrl }; store.state.settings.activeProvider = p.id; }
          await store.save(); result = library.snapshot();
        } else if (method === 'exportSummary') { await fs.writeFile(path.join(directory, 'export.md'), toMarkdown(await library.summary(args[0]))); result = true; }
        else throw new Error('Unsupported test operation');
        res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ result }));
      }
      const url = new URL(req.url, 'http://localhost'); const file = path.resolve('dist', url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
      if (!file.startsWith(path.resolve('dist') + path.sep)) { res.statusCode = 403; return res.end(); }
      res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html'); res.end(await fs.readFile(file));
    } catch (error) { res.statusCode = 400; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ error: error.message })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, token, get calls() { return calls; }, get chatgptCalls() { return codex.turnCalls; }, finishLogin: () => codex.finishLogin(), close: () => { chatgpt.stop(); return new Promise(resolve => server.close(resolve)); }, restart: async () => { store = await new Store(path.join(directory, 'library')).init(); library = new Library(store); for (const folder of store.state.folders) await library.scan(folder); } };
}
export function injectBridge({ token }) {
  const call = async (method, ...args) => { const response = await fetch('/rpc', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ method, args }) }); const data = await response.json(); if (data.error) throw new Error(data.error); return data.result; };
  window.folio = Object.fromEntries(['state', 'addFolder', 'rescan', 'annotate', 'summary', 'generate', 'cancel', 'settings', 'models', 'testProvider', 'exportSummary', 'loadSample', 'chatgptStatus', 'chatgptSignIn', 'chatgptCancelLogin', 'chatgptSignOut', 'chatgptReopenLogin'].map(method => [method, (...args) => call(method, ...args)]));
  window.folio.onUpdate = callback => { let previous = ''; const timer = setInterval(async () => { try { const state = await call('state'); const serialized = JSON.stringify(state); if (serialized !== previous) { previous = serialized; callback(state); } } catch {} }, 150); return () => clearInterval(timer); };
  window.folio.onChatgptUpdate = callback => { let previous = ''; const timer = setInterval(async () => { try { const state = await call('chatgptStatus'); const serialized = JSON.stringify(state); if (serialized !== previous) { previous = serialized; callback(state); } } catch {} }, 150); return () => clearInterval(timer); };
}
