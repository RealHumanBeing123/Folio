import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);
const connections = new Map();
const AUTH_HOSTS = new Set(['auth.openai.com', 'auth0.openai.com', 'chatgpt.com']);
export function trustedLoginUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !AUTH_HOSTS.has(url.hostname) || url.username || url.password || (url.port && url.port !== '443')) throw new Error('OpenAI returned an unexpected sign-in address.');
  return url.toString();
}
export function codexExecutable() {
  const targets = { 'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc', 'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin', 'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl' };
  const platform = `${process.platform}-${process.arch}`, target = targets[platform];
  if (!target) throw new Error('ChatGPT sign-in is not supported on this operating system.');
  try {
    const packageFile = require.resolve(`@openai/codex-${platform}/package.json`);
    return path.join(path.dirname(packageFile), 'vendor', target, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex').replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  } catch { throw new Error('The bundled ChatGPT runtime is missing. Reinstall the complete Folio package.'); }
}
export function chatgptError(error) {
  const info = typeof error?.codexErrorInfo === 'string' ? error.codexErrorInfo : '';
  const message = String(error?.message || error || '');
  if (/usageLimit|rateLimit/i.test(info) || /usage limit|rate limit|quota|429/i.test(message)) return 'Your ChatGPT usage limit was reached. Wait for it to reset or check your workspace plan.';
  if (/unauthorized/i.test(info) || /unauthorized|401|token.*expired|not.*authenticated|sign.?in.*required/i.test(message)) return 'Your ChatGPT sign-in is missing or expired. Sign in again in AI settings.';
  if (/403|forbidden|not allowed|permission|organization|workspace.*access|policy|requirements|entitlement/i.test(message)) return 'Your ChatGPT workspace or organization does not allow this connection or model. Ask your administrator to enable the required Codex access.';
  if (/keyring|credential store/i.test(message)) return 'OpenAI could not access the operating-system credential store. Check your Windows credential settings or contact your administrator.';
  if (/model.*not|model.*unavailable|unsupported.*model/i.test(message)) return 'That model is not available to this ChatGPT account. Reload the model list or choose Workspace default.';
  if (/timeout|timed out/i.test(message)) return 'ChatGPT did not respond in time. Retry, or choose a faster model.';
  if (/cancel|interrupt|abort/i.test(message)) return 'ChatGPT request cancelled.';
  // Never forward raw auth/protocol payloads or upstream messages that may contain tokens.
  return 'The ChatGPT connection could not complete the request. Check your sign-in, connection, and workspace access, then retry.';
}

// Child-process-only environment: the user's Codex installation/configuration is untouched.
export function runtimeEnvironment(directory) {
  const env = { ...process.env, CODEX_HOME: directory };
  for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CHATGPT_ACCESS_TOKEN', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[key];
  return env;
}

export class ChatGPTConnection extends EventEmitter {
  constructor(directory, { executable, spawnProcess = spawn, requestTimeout = 30000, generationTimeout = 180000 } = {}) {
    super(); this.directory = path.resolve(directory); this.workspace = path.join(this.directory, 'workspace');
    this.executable = executable; this.spawnProcess = spawnProcess; this.requestTimeout = requestTimeout; this.generationTimeout = generationTimeout;
    this.pending = new Map(); this.sequence = 0; this.loginEvents = new Map(); this.state = { available: true, signedIn: false, pending: false, email: null, workspaceName: null, planType: null, message: 'Sign in with your ChatGPT account. No API key is needed.' };
  }
  snapshot() { return { ...this.state }; }
  publish(patch) { this.state = { ...this.state, ...patch }; this.emit('account', this.snapshot()); }
  async start() {
    if (this.starting) return this.starting;
    this.starting = this.launch().catch(error => { this.stop(); throw error; });
    return this.starting;
  }
  async launch() {
    await fs.mkdir(this.workspace, { recursive: true });
    const args = ['app-server', '--listen', 'stdio://',
      '-c', 'cli_auth_credentials_store="keyring"', '-c', 'check_for_update_on_startup=false',
      '-c', 'web_search="disabled"', '-c', 'features.shell_tool=false', '-c', 'features.multi_agent=false',
      '-c', 'apps._default.enabled=false'];
    const child = this.spawnProcess(this.executable || codexExecutable(), args, { cwd: this.workspace, env: runtimeEnvironment(this.directory), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.reader = createInterface({ input: child.stdout });
    this.reader.on('line', line => {
      if (line.length > 4_000_000) { this.fail(new Error('ChatGPT sent an oversized response.')); return; }
      let message; try { message = JSON.parse(line); } catch { return; }
      this.receive(message);
    });
    // Drain logs without collecting auth URLs, tokens, or source text.
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => this.fail(new Error('ChatGPT runtime connection closed.')));
    child.once('error', () => this.fail(new Error('The bundled ChatGPT runtime could not start.')));
    child.once('exit', () => { if (this.child === child) this.fail(new Error('ChatGPT runtime stopped. Reopen AI settings to reconnect.')); });
    await this.request('initialize', { clientInfo: { name: 'folio_document_library', title: 'Folio', version: '0.2.0' }, capabilities: { experimentalApi: true } });
    this.send({ method: 'initialized', params: {} });
  }
  send(message) { if (!this.child || this.child.stdin.destroyed) throw new Error('ChatGPT runtime is disconnected.'); this.child.stdin.write(JSON.stringify(message) + '\n'); }
  request(method, params = {}, { timeout = this.requestTimeout, signal } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('ChatGPT request cancelled.'));
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.pending.delete(id); };
      const abort = () => { cleanup(); reject(new Error('ChatGPT request cancelled.')); };
      const timer = setTimeout(() => { cleanup(); reject(new Error('ChatGPT request timed out.')); }, timeout);
      this.pending.set(id, { resolve: value => { cleanup(); resolve(value); }, reject: error => { cleanup(); reject(error); } });
      signal?.addEventListener('abort', abort, { once: true });
      try { this.send({ id, method, params }); } catch (error) { cleanup(); reject(error); }
    });
  }
  receive(message) {
    if (message.id != null && message.method) {
      // Folio never grants a model command, filesystem, plugin, or network permissions.
      let result;
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(message.method)) result = { decision: 'decline' };
      else if (message.method === 'item/permissions/requestApproval') result = { permissions: {}, scope: 'turn' };
      else if (message.method === 'item/tool/requestUserInput') result = { answers: {} };
      else if (message.method === 'mcpServer/elicitation/request') result = { action: 'decline', content: null };
      else if (message.method === 'item/tool/call') result = { contentItems: [{ type: 'inputText', text: 'Tools are unavailable in this document summarizer.' }], success: false };
      this.send(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: 'Unsupported operation in Folio.' } });
      return;
    }
    if (message.id != null) {
      const task = this.pending.get(message.id); if (!task) return;
      message.error ? task.reject(new Error(chatgptError(message.error))) : task.resolve(message.result);
      return;
    }
    const params = message.params || {};
    if (message.method === 'account/login/completed') {
      this.loginEvents.set(params.loginId, params);
      if (this.loginEvents.size > 4) this.loginEvents.delete(this.loginEvents.keys().next().value);
      if (params.loginId === this.loginId) void this.finishLogin(params);
    } else if (message.method === 'account/updated') {
      void this.refresh().catch(error => this.publish({ message: chatgptError(error) }));
    }
    this.emit('notification', message);
  }
  fail(error) {
    const child = this.child; this.child = null; this.starting = null; this.reader?.close();
    for (const pending of [...this.pending.values()]) pending.reject(error);
    this.emit('connectionLost', error);
    this.loginId = null; this.authUrl = null;
    this.publish({ available: false, pending: false, userCode: null, verificationUrl: null, message: error.message });
    child?.kill();
  }
  stop() {
    const child = this.child; this.child = null; this.starting = null; this.reader?.close();
    for (const pending of [...this.pending.values()]) pending.reject(new Error('ChatGPT connection closed.'));
    this.emit('connectionLost', new Error('ChatGPT connection closed.'));
    child?.kill();
  }
  async refresh() {
    await this.start();
    const { account } = await this.request('account/read', { refreshToken: false });
    const signedIn = account?.type === 'chatgpt';
    this.publish({ available: true, signedIn, email: signedIn ? account.email || null : null, workspaceName: signedIn ? account.workspaceName || null : null, planType: signedIn ? account.planType || null : null,
      ...(this.state.pending ? {} : { message: signedIn ? 'Connected through ChatGPT. No API key is needed.' : 'Sign in with ChatGPT. Your workspace must allow Codex access.' }) });
    return this.snapshot();
  }
  async login(method = 'browser') {
    if (!['browser', 'device'].includes(method)) throw new Error('Unknown sign-in method.');
    await this.start(); if (this.loginId) await this.cancelLogin();
    const result = await this.request('account/login/start', method === 'device' ? { type: 'chatgptDeviceCode' } : { type: 'chatgpt' }, { timeout: 60000 });
    this.loginId = result.loginId;
    try { this.authUrl = trustedLoginUrl(method === 'device' ? result.verificationUrl : result.authUrl); }
    catch (error) { await this.cancelLogin().catch(() => {}); throw error; }
    this.publish({ pending: true, method, message: 'Complete sign-in in your browser, then return to Folio.', userCode: method === 'device' ? result.userCode : null, verificationUrl: method === 'device' ? this.authUrl : null });
    const event = this.loginEvents.get(this.loginId); if (event) await this.finishLogin(event);
    return { url: this.authUrl, state: this.snapshot() };
  }
  async finishLogin(event) {
    this.loginId = null; this.authUrl = null;
    this.publish({ pending: false, userCode: null, verificationUrl: null });
    if (event.success) { try { await this.refresh(); } catch (error) { this.publish({ message: chatgptError(error) }); } }
    else this.publish({ message: event.error ? chatgptError({ message: event.error }) : 'Sign-in was cancelled.' });
  }
  async cancelLogin() {
    const loginId = this.loginId; this.loginId = null; this.authUrl = null;
    try { if (loginId) await this.request('account/login/cancel', { loginId }); }
    finally { this.publish({ pending: false, userCode: null, verificationUrl: null, message: 'Sign-in cancelled.' }); }
    return this.snapshot();
  }
  async logout() { await this.start(); await this.cancelLogin(); await this.request('account/logout'); await this.refresh(); return this.snapshot(); }
  async models(signal) {
    if (!(await this.refresh()).signedIn) throw new Error('Sign in with ChatGPT in AI settings first.');
    const models = []; let cursor = null;
    do { const result = await this.request('model/list', { limit: 100, cursor, includeHidden: false }, { signal }); models.push(...(result.data || [])); cursor = result.nextCursor || null; } while (cursor && models.length < 1000);
    return models.filter(m => !m.hidden && (!m.inputModalities || m.inputModalities.includes('text')));
  }
  async resolveModel(model, signal) {
    if (model && model !== 'auto') return model;
    const models = await this.models(signal); const selected = models.find(m => m.isDefault) || models[0];
    if (!selected) throw new Error('No text model is available to this ChatGPT workspace. Ask your administrator to enable Codex access.');
    return selected.model || selected.id;
  }
  async complete(model, system, prompt, { signal, json } = {}) {
    if (!(await this.refresh()).signedIn) throw new Error('Sign in with ChatGPT in AI settings first.');
    model = await this.resolveModel(model, signal); signal?.throwIfAborted();
    const started = await this.request('thread/start', { model, modelProvider: 'openai', cwd: this.workspace, ephemeral: true, environments: [], sandbox: 'read-only', approvalPolicy: 'never', developerInstructions: system + '\nAnswer using only the supplied document. Do not use tools or read any files.', serviceName: 'folio_document_library' }, { signal });
    const threadId = started.thread.id;
    return new Promise((resolve, reject) => {
      let turnId = null, settled = false; const items = new Map();
      const cleanup = () => { clearTimeout(timer); this.off('notification', listener); this.off('connectionLost', lost); signal?.removeEventListener('abort', abort); };
      const finish = (error, text) => {
        if (settled) return; settled = true; cleanup();
        if (error) {
          // A turn can be accepted before its ID reaches us. Stop our isolated runtime
          // in that race so a cancelled request cannot continue in the background.
          if (!turnId) this.stop();
          reject(error);
        }
        else resolve(text);
        // Ephemeral threads do not write chat history. Unsubscribe releases the live thread.
        void (async () => {
          if (error && turnId) await this.request('turn/interrupt', { threadId, turnId }, { timeout: 5000 }).catch(() => {});
          await this.request('thread/unsubscribe', { threadId }, { timeout: 5000 }).catch(() => {});
        })();
      };
      const lost = error => finish(error);
      const abort = () => finish(new Error('ChatGPT request cancelled.'));
      const timer = setTimeout(() => finish(new Error('ChatGPT request timed out after 3 minutes.')), this.generationTimeout);
      const listener = ({ method, params = {} }) => {
        if (params.threadId !== threadId) return;
        if (method === 'turn/started') turnId = params.turn.id;
        if (method === 'item/completed' && params.item?.type === 'agentMessage') items.set(params.item.id, params.item);
        if (method === 'turn/completed') {
          if (params.turn.status !== 'completed') return finish(new Error(chatgptError(params.turn.error || params.turn.status)));
          for (const item of params.turn.items || []) if (item.type === 'agentMessage') items.set(item.id, item);
          const all = [...items.values()]; const final = all.filter(i => i.phase === 'final_answer');
          const text = (final.length ? final : all.filter(i => !i.phase || i.phase === 'partial_answer')).map(i => i.text).join('\n');
          finish(text?.trim() ? null : new Error('ChatGPT returned no final summary text.'), text);
        }
      };
      this.on('notification', listener); this.on('connectionLost', lost); signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      // Structural summary validation still runs in summarize.mjs after the response.
      this.request('turn/start', { threadId, input: [{ type: 'text', text: json ? prompt + '\nReturn only the requested JSON object, without a code fence.' : prompt }], environments: [] }, { signal }).then(result => {
        turnId = result.turn.id;
        if (settled && signal?.aborted) void this.request('turn/interrupt', { threadId, turnId }, { timeout: 5000 }).catch(() => {});
      }).catch(error => finish(error));
    });
  }
}

export function getChatgptConnection(directory) {
  const key = path.resolve(directory); if (!connections.has(key)) connections.set(key, new ChatGPTConnection(key));
  return connections.get(key);
}
export function stopChatgptConnections() { for (const client of connections.values()) client.stop(); connections.clear(); }
