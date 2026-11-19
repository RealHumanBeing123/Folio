import { setTimeout as delay } from 'node:timers/promises';
import { getChatgptConnection } from './chatgpt.mjs';
export function isLocal(baseUrl) { try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname); } catch { return false; } }
export function validateProvider(provider, requireModel = true) {
  if (requireModel && !provider.model?.trim()) throw new Error('Enter a model ID in AI settings first.');
  if (!['copilot', 'chatgpt'].includes(provider.kind)) {
    let url; try { url = new URL(provider.baseUrl); } catch { throw new Error('Enter a valid provider URL.'); }
    if (url.username || url.password || url.search || url.hash) throw new Error('The provider URL must not contain credentials, a query, or a fragment.');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(provider.baseUrl))) throw new Error('Use HTTPS for remote providers or HTTP for localhost.');
  }
  if (['openai', 'anthropic'].includes(provider.kind) && !provider.apiKey) throw new Error('Add an API key in AI settings first.');
}
async function request(url, init, signal, fetcher = fetch) {
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    let response;
    try { response = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(180000)]) }); }
    catch (error) { if (signal?.aborted) throw new Error('Cancelled.'); throw new Error(error.name === 'TimeoutError' ? 'The model timed out after 3 minutes. Try a faster model or smaller document.' : 'Could not reach the provider. Check its URL, your connection, and whether the local server is running.'); }
    if ([429, 502, 503, 504].includes(response.status) && attempt < 2) { await response.body?.cancel(); await delay(Math.min(15000, Number(response.headers.get('retry-after')) * 1000 || 1500 * 2 ** attempt), undefined, { signal }); continue; }
    if (!response.ok) {
      await response.body?.cancel();
      const messages = { 400: 'The provider rejected the request. Check the model ID and its context/output limits.', 401: 'The API key or token was not accepted.', 403: 'This account does not have access to that model.', 404: 'The model or API endpoint was not found.', 429: 'The provider rate or usage limit was reached. Try again later.' };
      throw new Error(messages[response.status] || `The provider returned HTTP ${response.status}.`);
    }
    return response.json();
  }
}
function auth(provider) { return { 'content-type': 'application/json', ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}) }; }
async function copilotClient(provider) {
  const { CopilotClient, RuntimeConnection } = await import('@microsoft/copilot-sdk');
  return new CopilotClient({ mode: 'empty', runtime: RuntimeConnection.forSpawnedStdio({ ...(provider.runtimeDirectory ? { baseDirectory: provider.runtimeDirectory } : {}) }), github: { ...(provider.apiKey ? { token: provider.apiKey, useLoggedInUser: false } : { useLoggedInUser: true }) }, observability: { logLevel: 'error' } });
}
export async function complete(provider, system, prompt, { signal, json = false, maxTokens = 7000, fetcher } = {}) {
  validateProvider(provider);
  signal?.throwIfAborted();
  if (provider.kind === 'chatgpt') return getChatgptConnection(provider.runtimeDirectory).complete(provider.model, system, prompt, { signal, json });
  if (provider.kind === 'copilot') {
    const client = await copilotClient(provider); let session;
    const abort = () => { void session?.abort().catch(() => {}); void client.stop().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await client.start(); signal?.throwIfAborted();
      session = await client.createSession({ model: provider.model, systemMessage: { mode: 'replace', content: system }, tools: { availableTools: [] }, enableConfigDiscovery: false, state: { infiniteSessions: { enabled: false }, skipEmbeddingRetrieval: true, embeddingCacheStorage: 'in-memory', enableCrossSessionStore: false }, permissions: { onRequest: async () => ({ kind: 'denied-interactively-by-user' }) } });
      const result = await session.sendAndWait({ prompt }, 180000);
      const text = result?.data?.content; if (!text) throw new Error('Copilot returned no text.'); return text;
    } finally { signal?.removeEventListener('abort', abort); if (session) { const id = session.sessionId; await session.disconnect().catch(() => {}); if (id) await client.deleteSession(id).catch(() => {}); } await client.stop().catch(() => {}); }
  }
  const base = provider.baseUrl.replace(/\/+$/, '');
  let endpoint, headers = auth(provider), body, read;
  const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }];
  if (provider.kind === 'openai') {
    endpoint = `${base}/responses`;
    body = { model: provider.model, instructions: system, input: prompt, max_output_tokens: maxTokens, store: false, ...(json ? { text: { format: { type: 'json_object' } } } : {}) };
    read = data => { if (data.status === 'incomplete') throw new Error('The model reached its output limit. Choose a model that can complete the summary.'); return data.output?.flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('\n'); };
  } else if (provider.kind === 'anthropic') {
    endpoint = `${base}/messages`; headers = { 'content-type': 'application/json', 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' };
    body = { model: provider.model, system, messages: messages.slice(1), max_tokens: maxTokens };
    read = data => { if (data.stop_reason === 'max_tokens') throw new Error('Claude reached its output limit. Try another model.'); return data.content?.filter(c => c.type === 'text').map(c => c.text).join('\n'); };
  } else if (provider.kind === 'ollama') {
    endpoint = `${base}/api/chat`; body = { model: provider.model, messages, stream: false, ...(json ? { format: 'json' } : {}), options: { num_ctx: 16384, num_predict: maxTokens } };
    read = data => { if (data.done_reason === 'length') throw new Error('The local model reached its output limit.'); return data.message?.content; };
  } else {
    endpoint = `${base}/chat/completions`; body = { model: provider.model, messages, max_tokens: maxTokens, ...(json ? { response_format: { type: 'json_object' } } : {}) };
    read = data => { if (data.choices?.[0]?.finish_reason === 'length') throw new Error('The model reached its output limit. Try a model with a larger output allowance.'); return data.choices?.[0]?.message?.content; };
  }
  const data = await request(endpoint, { method: 'POST', headers, body: JSON.stringify(body) }, signal, fetcher);
  const text = read(data); if (typeof text !== 'string' || !text.trim()) throw new Error('The model returned no usable text. Check the model’s capabilities.'); return text;
}
export async function listModels(provider, signal) {
  validateProvider(provider, false);
  if (provider.kind === 'chatgpt') return (await getChatgptConnection(provider.runtimeDirectory).models(signal)).map(m => m.model || m.id);
  if (provider.kind === 'copilot') {
    const client = await copilotClient(provider); const abort = () => { void client.stop().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try { signal?.throwIfAborted(); await client.start(); signal?.throwIfAborted(); return (await client.listModels()).map(m => m.id); }
    finally { signal?.removeEventListener('abort', abort); await client.stop().catch(() => {}); }
  }
  const headers = provider.kind === 'anthropic' ? { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' } : auth(provider);
  const data = await request(`${provider.baseUrl.replace(/\/+$/, '')}/${provider.kind === 'ollama' ? 'api/tags' : 'models'}`, { headers }, signal);
  return (provider.kind === 'ollama' ? data.models?.map(m => m.name) : data.data?.map(m => m.id)) || [];
}
export async function prepareProvider(provider) {
  if (provider.kind !== 'chatgpt') return provider;
  const client = getChatgptConnection(provider.runtimeDirectory);
  if (!(await client.refresh()).signedIn) throw new Error('Sign in with ChatGPT in AI settings first.');
  return { ...provider, model: await client.resolveModel(provider.model) };
}
