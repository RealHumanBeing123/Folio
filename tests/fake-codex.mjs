// Test-only, in-memory simulation of the documented App Server protocol.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

export function fakeCodex({ signedIn = false, answer = '{"answer":"summary"}', overrides = {}, earlyLogin = false, turnMode = 'complete' } = {}) {
  const server = { messages: [], launches: [], turnCalls: 0, account: signedIn ? account() : null, loginSequence: 0, threadSequence: 0, child: null };
  function account() { return { type: 'chatgpt', email: 'reader@example.test', planType: 'business', workspaceName: 'Test workspace' }; }
  server.emit = message => { if (!server.child.killed) server.child.stdout.write(JSON.stringify(message) + '\n'); };
  server.respond = (request, result) => server.emit({ id: request.id, result });
  server.finishLogin = (success = true, error = null) => { server.account = success ? account() : null; server.emit({ method: 'account/login/completed', params: { loginId: server.loginId, success, error } }); };
  server.spawnProcess = (executable, args, options) => {
    server.launches.push({ executable, args, options });
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('exit', 0)); }; server.child = child;
    let buffer = '';
    child.stdin.on('data', data => {
      buffer += data.toString(); let end;
      while ((end = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); const message = JSON.parse(line); server.messages.push(message); queueMicrotask(() => handle(message)); }
    });
    return child;
  };
  function handle(message) {
    if (!message.method || message.id == null || server.child.killed) return;
    if (overrides[message.method]) { overrides[message.method](message, server); return; }
    switch (message.method) {
      case 'initialize': return server.respond(message, { userAgent: 'test-codex' });
      case 'account/read': return server.respond(message, { account: server.account, requiresOpenaiAuth: true });
      case 'account/login/start': {
        server.loginId = `login-${++server.loginSequence}`;
        if (earlyLogin) server.finishLogin();
        const device = message.params.type === 'chatgptDeviceCode';
        return server.respond(message, { type: message.params.type, loginId: server.loginId, ...(device ? { verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-CODE' } : { authUrl: 'https://auth.openai.com/oauth/authorize?state=test-only' }) });
      }
      case 'account/logout': server.account = null; return server.respond(message, {});
      case 'model/list': return server.respond(message, { data: [{ id: 'test-default', model: 'test-default', isDefault: true, inputModalities: ['text'] }, { id: 'hidden', hidden: true }, { id: 'image', inputModalities: ['image'] }], nextCursor: null });
      case 'thread/start': return server.respond(message, { thread: { id: `thread-${++server.threadSequence}` } });
      case 'turn/start': {
        server.turnCalls++;
        if (turnMode === 'unacknowledged') return;
        const threadId = message.params.threadId, turn = { id: `turn-${server.turnCalls}`, status: 'inProgress', items: [] };
        server.emit({ method: 'turn/started', params: { threadId, turn } });
        server.respond(message, { turn });
        if (turnMode === 'hang') return;
        server.emit({ method: 'item/completed', params: { threadId, item: { id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'Do not include this progress note in the answer.' } } });
        server.emit({ method: 'item/completed', params: { threadId, item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: answer } } });
        return server.emit({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed', items: [] } } });
      }
      default: return server.respond(message, {});
    }
  }
  return server;
}
