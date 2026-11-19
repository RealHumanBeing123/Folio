import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { ChatGPTConnection, trustedLoginUrl, runtimeEnvironment, chatgptError } from '../core/chatgpt.mjs';
import { Store } from '../core/store.mjs';
import { fakeCodex } from './fake-codex.mjs';

async function fixture(t, options = {}, clientOptions = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-chatgpt-'));
  const server = fakeCodex(options), client = new ChatGPTConnection(directory, { executable: 'fake-codex', spawnProcess: server.spawnProcess, ...clientOptions });
  t.after(async () => { client.stop(); await fs.rm(directory, { recursive: true, force: true }); });
  return { client, server, directory };
}
async function until(condition) { for (let i = 0; i < 100; i++) { if (condition()) return; await tick(); } assert.ok(condition(), 'Expected asynchronous state was not reached'); }

test('ChatGPT browser login publishes safe account state, cancels and signs out', async t => {
  const { client, server } = await fixture(t);
  assert.equal((await client.refresh()).signedIn, false);
  const started = await client.login(); assert.match(started.url, /^https:\/\/auth.openai.com\//); assert.equal(started.state.pending, true);
  server.finishLogin(); await until(() => client.snapshot().signedIn);
  const state = client.snapshot(); assert.equal(state.email, 'reader@example.test'); assert.equal(state.pending, false);
  assert.equal(JSON.stringify(state).includes('oauth/authorize'), false);
  await client.logout(); assert.equal(client.snapshot().signedIn, false); assert.equal(client.snapshot().email, null);
  await client.login(); await client.cancelLogin(); assert.equal(client.snapshot().pending, false); assert.equal(client.authUrl, null);
  assert.ok(server.messages.some(m => m.method === 'account/login/cancel'));
});

test('device login and completion-before-start-response race work without API credentials', async t => {
  const { client, server } = await fixture(t);
  const started = await client.login('device'); assert.equal(started.state.userCode, 'TEST-CODE');
  assert.equal(server.messages.find(m => m.method === 'account/login/start').params.type, 'chatgptDeviceCode');
  server.finishLogin(); await until(() => client.snapshot().signedIn); assert.equal(client.snapshot().userCode, null);
  const early = await fixture(t, { earlyLogin: true });
  const complete = await early.client.login(); assert.equal(complete.state.signedIn, true); assert.equal(complete.state.pending, false); assert.equal(complete.url, null);
});

test('rejects unsafe login URLs and cancels the rejected login', async t => {
  for (const url of ['http://auth.openai.com/', 'https://auth.openai.com.attacker.test/', 'file:///secret', 'https://user:password@auth.openai.com/', 'https://auth.openai.com:8443/']) assert.throws(() => trustedLoginUrl(url));
  const { client, server } = await fixture(t, { overrides: { 'account/login/start': (request, s) => s.respond(request, { loginId: 'bad', authUrl: 'https://attacker.test/' }) } });
  await assert.rejects(client.login(), /unexpected sign-in address/); assert.equal(client.authUrl, null);
  await until(() => server.messages.some(m => m.method === 'account/login/cancel'));
});

test('uses isolated OS credentials and disables shell, web search and app access', async t => {
  const { client, server, directory } = await fixture(t); await client.refresh();
  const launch = server.launches[0]; assert.equal(launch.options.windowsHide, true);
  for (const config of ['cli_auth_credentials_store="keyring"', 'features.shell_tool=false', 'web_search="disabled"', 'apps._default.enabled=false']) assert.ok(launch.args.includes(config));
  const env = runtimeEnvironment(directory); assert.equal(env.CODEX_HOME, directory); assert.equal(env.OPENAI_API_KEY, undefined); assert.equal(env.CODEX_ACCESS_TOKEN, undefined); assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  server.emit({ id: 450, method: 'item/commandExecution/requestApproval', params: {} });
  server.emit({ id: 451, method: 'item/permissions/requestApproval', params: {} });
  await until(() => server.messages.some(m => m.id === 451));
  assert.deepEqual(server.messages.find(m => m.id === 450).result, { decision: 'decline' });
  assert.deepEqual(server.messages.find(m => m.id === 451).result.permissions, {});
});

test('blocks signed-out and API-key accounts before sending document text', async t => {
  const { client, server } = await fixture(t);
  await assert.rejects(client.complete('auto', 'instructions', 'private document'), /Sign in with ChatGPT/);
  server.account = { type: 'apiKey' };
  await assert.rejects(client.models(), /Sign in with ChatGPT/);
  assert.equal(server.messages.some(m => ['thread/start', 'turn/start'].includes(m.method)), false);
});

test('selects workspace default model and extracts final answer without progress text', async t => {
  const { client, server } = await fixture(t, { signedIn: true });
  assert.deepEqual((await client.models()).map(m => m.id), ['test-default']);
  assert.equal(await client.complete('auto', 'Research template', 'Source text', { json: true }), '{"answer":"summary"}');
  const thread = server.messages.find(m => m.method === 'thread/start').params;
  assert.equal(thread.model, 'test-default'); assert.equal(thread.ephemeral, true); assert.equal(thread.sandbox, 'read-only'); assert.equal(thread.approvalPolicy, 'never'); assert.deepEqual(thread.environments, []);
  const turn = server.messages.find(m => m.method === 'turn/start').params;
  assert.deepEqual(turn.environments, []); assert.match(turn.input[0].text, /Source text/); assert.match(turn.input[0].text, /JSON/);
  assert.equal(client.listenerCount('notification'), 0);
});

test('cancellation interrupts an active turn and releases its thread', async t => {
  const { client, server } = await fixture(t, { signedIn: true, turnMode: 'hang' });
  const abort = new AbortController(); const result = client.complete('test-default', 'system', 'prompt', { signal: abort.signal });
  const rejected = assert.rejects(result, /cancelled/);
  await until(() => server.turnCalls === 1); await tick(); abort.abort(); await rejected;
  await until(() => server.messages.some(m => m.method === 'thread/unsubscribe'));
  assert.ok(server.messages.some(m => m.method === 'turn/interrupt'));
  assert.equal(client.listenerCount('notification'), 0);
});

test('cancellation before turn acknowledgment stops the runtime', async t => {
  const { client, server } = await fixture(t, { signedIn: true, turnMode: 'unacknowledged' });
  const abort = new AbortController(), result = client.complete('test-default', 'system', 'prompt', { signal: abort.signal });
  const rejected = assert.rejects(result, /cancelled/);
  await until(() => server.turnCalls === 1); abort.abort(); await rejected;
  assert.equal(server.child.killed, true); assert.equal(client.pending.size, 0);
});

test('connection loss settles requests and model errors never reveal upstream tokens', async t => {
  const { client, server } = await fixture(t, { signedIn: true, turnMode: 'hang' });
  const result = client.complete('test-default', 'system', 'prompt'); const rejected = assert.rejects(result, /runtime stopped/);
  await until(() => server.turnCalls === 1); server.child.emit('exit', 1); await rejected;
  assert.equal(client.snapshot().available, false); assert.equal(client.pending.size, 0);
  for (const message of ['403 organization policy secret-token', '401 token expired secret-token', '429 quota secret-token', 'unrecognized secret-token']) assert.equal(chatgptError({ message }).includes('secret-token'), false);
  assert.match(chatgptError({ message: '403 organization policy' }), /administrator/);
});

test('deadline cancels a stuck model request', async t => {
  const { client, server } = await fixture(t, { signedIn: true, turnMode: 'hang' }, { generationTimeout: 20 });
  await assert.rejects(client.complete('test-default', 'system', 'prompt'), /timed out/);
  await until(() => server.messages.some(m => m.method === 'turn/interrupt'));
});

test('new libraries default to ChatGPT; migration preserves configured providers and notes', async t => {
  const { directory } = await fixture(t);
  const store = await new Store(directory).init(); assert.equal(store.state.settings.activeProvider, 'chatgpt');
  store.state.settings.activeProvider = 'openai'; delete store.state.settings.connectionVersion; store.state.files.sample = { notes: 'Keep my note' }; await store.save();
  const migrated = await new Store(directory).init(); assert.equal(migrated.state.settings.activeProvider, 'chatgpt'); assert.equal(migrated.state.files.sample.notes, 'Keep my note');
  migrated.state.settings.activeProvider = 'ollama'; migrated.state.settings.providers.ollama.model = 'existing-local-model'; delete migrated.state.settings.connectionVersion; await migrated.save();
  assert.equal((await new Store(directory).init()).state.settings.activeProvider, 'ollama');
});
