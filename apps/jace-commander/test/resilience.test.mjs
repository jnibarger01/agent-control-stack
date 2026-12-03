#!/usr/bin/env node
/**
 * Jace Commander auth/reliability hardening regressions:
 *  A. FileNonceStore lazy expiry (O(1) replay check, amortized sweep, cap)
 *  B. single-flight token refresh (mcp-auth + device-login)
 *  C. McpHttpClient retry safety: only idempotent methods retry on 5xx/timeout;
 *     tools/call is resent only on provable non-delivery or a confirmed stale-session 404
 *  D. OAuth discovery fetches carry an abort signal (bounded)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileNonceStore, JcAuthorizationError } from '../dist/contract.js';
import { JC_EXIT, McpHttpClient } from '../dist/mcp-http-client.js';
import { outcomeJson } from '../dist/cli.js';
import { discover, mcpAccessToken, mcpTokenPath } from '../dist/mcp-auth.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-resilience-'));
let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; console.log(`  ✓ ${name}`); };
const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });

// ---------------------------------------------------------------------------
// A. FileNonceStore
// ---------------------------------------------------------------------------
await test('nonce: O(1) replay check still rejects a re-used digest', () => {
  const store = new FileNonceStore(path.join(tmpRoot, 'replay'));
  const now = Date.now();
  store.reserve('once', now + 60_000, now);
  assert.throws(
    () => store.reserve('once', now + 60_000, now),
    (e) => e instanceof JcAuthorizationError && e.code === 'JC_CAPABILITY_NONCE_REPLAY',
  );
});

await test('nonce: lazy expiry sweeps a past-expiry entry and frees its digest', () => {
  const store = new FileNonceStore(path.join(tmpRoot, 'expiry'));
  const now = Date.now();
  store.reserve('stale', now - 1000, now); // created with a past expiry
  // Drive SWEEP_INTERVAL (64) reservations to trigger the amortized sweep.
  for (let i = 0; i < 64; i++) store.reserve(`fill-${i}`, now + 600_000, now);
  // The stale entry was swept, so its digest is reservable again (no EEXIST).
  assert.doesNotThrow(() => store.reserve('stale', now + 600_000, now));
});

await test('nonce: exceeding maxEntries fails closed', () => {
  const store = new FileNonceStore(path.join(tmpRoot, 'cap'), 4);
  const now = Date.now();
  let threw = false;
  try {
    for (let i = 0; i < 64; i++) store.reserve(`cap-${i}`, now + 600_000, now);
  } catch (e) {
    threw = e instanceof JcAuthorizationError && e.code === 'JC_CAPABILITY_NONCE_REPLAY';
  }
  assert.ok(threw, 'the entry cap must fail closed, not grow unbounded');
});

// ---------------------------------------------------------------------------
// B. single-flight refresh
// ---------------------------------------------------------------------------
await test('refresh: concurrent mcpAccessToken calls share one token request', async () => {
  const stateDir = path.join(tmpRoot, 'singleflight');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(mcpTokenPath(stateDir), JSON.stringify({ mcpUrl: 'https://edge.test/jc/mcp', clientId: 'c', accessToken: 'old', refreshToken: 'r', expiresAt: Date.now() - 1000 }));
  let tokenCalls = 0;
  const fake = async (url) => {
    if (url.includes('oauth-protected-resource')) return json({ resource: 'https://edge.test/jc/mcp', authorization_servers: ['https://as.test'] });
    if (url.includes('oauth-authorization-server')) return json({ authorization_endpoint: 'https://as.test/auth', token_endpoint: 'https://as.test/token', registration_endpoint: 'https://as.test/reg' });
    if (url.endsWith('/token')) {
      tokenCalls += 1;
      await new Promise((r) => setTimeout(r, 40)); // keep the request in flight so both callers overlap
      return json({ access_token: 'new', refresh_token: 'r2', expires_in: 3600 });
    }
    return new Response('', { status: 200 });
  };
  const [a, b] = await Promise.all([
    mcpAccessToken('https://edge.test/jc/mcp', stateDir, {}, fake),
    mcpAccessToken('https://edge.test/jc/mcp', stateDir, {}, fake),
  ]);
  assert.equal(tokenCalls, 1, 'concurrent refreshes must not each POST /token');
  assert.equal(a, b, 'both callers must receive the same refreshed access token');
});

// ---------------------------------------------------------------------------
// C. McpHttpClient retry + session re-init
// ---------------------------------------------------------------------------
const INIT_OK = (msg) => json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } });
const TOOL_OK = (msg) => json({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } });
const connError = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ${code}`), { code }) });
/** Fake edge: counts sends per method; `onToolCall(n, msg)` decides each tools/call answer. */
function fakeEdge({ onToolCall, onList, onInit, sessions = false } = {}) {
  const sends = { initialize: 0, 'notifications/initialized': 0, 'tools/list': 0, 'tools/call': 0 };
  const toolCallSessions = [];
  const fetchImpl = async (_url, init) => {
    const msg = JSON.parse(init.body);
    sends[msg.method] = (sends[msg.method] ?? 0) + 1;
    if (msg.method === 'tools/call') toolCallSessions.push(init.headers['mcp-session-id']);
    if (msg.method === 'initialize') {
      const res = onInit ? onInit(sends.initialize, msg) : INIT_OK(msg);
      if (sessions) res.headers.set('mcp-session-id', `s${sends.initialize}`);
      return res;
    }
    if (msg.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (msg.method === 'tools/list') return onList ? onList(sends['tools/list'], msg) : json({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
    if (msg.method === 'tools/call') return onToolCall(sends['tools/call'], msg);
    return new Response('', { status: 200 });
  };
  return { sends, toolCallSessions, client: new McpHttpClient({ url: 'http://edge.test/jc/mcp', token: async () => 't', fetchImpl }) };
}

await test('client: tools/call is NOT retried on a 503 (may already have executed)', async () => {
  const { sends, client } = fakeEdge({ onToolCall: (n, msg) => (n < 3 ? json({ error: 'server' }, 503) : TOOL_OK(msg)) });
  const result = await client.callTool('start_process', { command: 'x' });
  assert.equal(sends['tools/call'], 1, 'a 5xx tools/call must be sent exactly once');
  assert.equal(result.kind, 'execution_unknown', 'a bare 503 may follow execution: never "nothing ran"');
  assert.equal(result.exitCode, JC_EXIT.executionUnknown);
  assert.equal(result.retryable, false, 'a bare 503 on tools/call must not be marked retryable');
  assert.match(result.message, /may have executed.*HTTP 503/u);
});

await test('client: a managed_authorization_* refusal body on a 503 stays unavailable + retryable', async () => {
  const { sends, client } = fakeEdge({ onToolCall: () => json({ error: 'managed_authorization_unavailable', code: 'managed_fail_closed', detail: 'ACS down' }, 503) });
  const result = await client.callTool('start_process', { command: 'x' });
  assert.equal(sends['tools/call'], 1);
  assert.equal(result.kind, 'managed_authorization_unavailable', 'an edge refusal provably did not run');
  assert.equal(result.code, 'managed_fail_closed');
  assert.equal(result.retryable, true);
});

await test('client: tools/call is NOT retried on a 502/504', async () => {
  for (const status of [502, 504]) {
    const { sends, client } = fakeEdge({ onToolCall: () => json({ error: 'gw' }, status) });
    const result = await client.callTool('write_file', { path: '/x', content: 'y' });
    assert.equal(sends['tools/call'], 1, `HTTP ${status} tools/call must be sent exactly once`);
    assert.equal(result.kind, 'execution_unknown');
    assert.equal(result.retryable, false);
  }
});

await test('client: tools/call is NOT retried on a timeout', async () => {
  const { sends, client } = fakeEdge({ onToolCall: () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); } });
  const result = await client.callTool('start_process', { command: 'x' });
  assert.equal(sends['tools/call'], 1, 'a timed-out tools/call must be sent exactly once');
  assert.equal(result.kind, 'execution_unknown', 'a timeout after send must not claim nothing ran');
  assert.equal(result.code, 'execution_unknown');
  assert.equal(result.exitCode, JC_EXIT.executionUnknown);
  assert.equal(result.retryable, false, 'execution-unknown must not be marked retryable');
  assert.match(result.message, /may have executed/u);
  const j = outcomeJson(result);
  assert.equal(j.kind, 'execution_unknown');
  assert.equal(j.retryable, false, 'CLI JSON output must not say retryable');
});

await test('client: tools/call is NOT retried on a reset after send / ambiguous network error', async () => {
  for (const err of [connError('ECONNRESET'), connError('UND_ERR_SOCKET'), connError('UND_ERR_CONNECT_TIMEOUT'), new TypeError('fetch failed'), new Error('other side closed')]) {
    const { sends, client } = fakeEdge({ onToolCall: () => { throw err; } });
    const result = await client.callTool('privileged_exec', { command: 'x' });
    assert.equal(sends['tools/call'], 1, `ambiguous failure (${err.cause?.code ?? err.message}) must be sent exactly once`);
    assert.equal(result.kind, 'execution_unknown', 'a reset/ambiguous failure after send must report execution unknown');
    assert.equal(result.retryable, false);
  }
});

await test('client: tools/call IS retried on provable non-delivery (connection refused / DNS)', async () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
    const { sends, client } = fakeEdge({ onToolCall: (n, msg) => { if (n < 3) throw connError(code); return TOOL_OK(msg); } });
    const result = await client.callTool('read_file', { path: '/x' });
    assert.equal(result.kind, 'ok', `${code} before send is safe to resend`);
    assert.equal(sends['tools/call'], 3, `${code}: bounded to 3 sends`);
  }
  const { sends, client } = fakeEdge({ onToolCall: () => { throw connError('ECONNREFUSED'); } });
  const result = await client.callTool('read_file', { path: '/x' });
  assert.equal(sends['tools/call'], 3, 'persistent ECONNREFUSED is bounded to 3 sends');
  assert.equal(result.code, 'edge_unreachable');
  assert.equal(result.kind, 'managed_authorization_unavailable', 'provable non-delivery really means nothing ran');
  assert.equal(result.retryable, true);
});

await test('client: EHOSTUNREACH/ENETUNREACH after send (no connect syscall) does NOT retry tools/call', async () => {
  for (const code of ['EHOSTUNREACH', 'ENETUNREACH']) {
    for (const syscall of [undefined, 'read', 'write']) {
      const err = connError(code);
      if (syscall) err.cause.syscall = syscall;
      const { sends, client } = fakeEdge({ onToolCall: () => { throw err; } });
      const result = await client.callTool('start_process', { command: 'x' });
      assert.equal(sends['tools/call'], 1, `${code} (syscall=${syscall}) may be post-send and must be sent exactly once`);
      assert.equal(result.kind, 'execution_unknown');
    }
  }
});

await test('client: EHOSTUNREACH/ENETUNREACH from connect() IS retried (never sent)', async () => {
  for (const code of ['EHOSTUNREACH', 'ENETUNREACH']) {
    const { sends, client } = fakeEdge({ onToolCall: (n, msg) => { if (n < 2) { const e = connError(code); e.cause.syscall = 'connect'; throw e; } return TOOL_OK(msg); } });
    const result = await client.callTool('read_file', { path: '/x' });
    assert.equal(result.kind, 'ok');
    assert.equal(sends['tools/call'], 2, `${code} during connect() is safe to resend`);
  }
});

await test('client: a 404 on a session-bearing tools/call re-inits once and resends once (status alone, empty body)', async () => {
  const { sends, toolCallSessions, client } = fakeEdge({ sessions: true, onToolCall: (n, msg) => (n === 1 ? new Response('', { status: 404 }) : TOOL_OK(msg)) });
  const result = await client.callTool('read_file', { path: '/x' });
  assert.equal(result.kind, 'ok', 'MCP session contract: a 404 for a request with a session id means start a new session');
  assert.equal(sends.initialize, 2, 'exactly one re-init');
  assert.equal(sends['tools/call'], 2, 'resent exactly once');
  assert.deepEqual(toolCallSessions, ['s1', 's2'], 'the resend uses the new session');
});

await test('client: a 404 with a JSON-RPC session error body also re-inits (session-bearing)', async () => {
  const { sends, client } = fakeEdge({ sessions: true, onToolCall: (n, msg) => (n === 1 ? json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }, 404) : TOOL_OK(msg)) });
  const result = await client.callTool('read_file', { path: '/x' });
  assert.equal(result.kind, 'ok');
  assert.equal(sends['tools/call'], 2);
});

await test('client: a 404 on a request WITHOUT a session id is NOT resent', async () => {
  for (const body of [() => json({ error: 'not found' }, 404), () => json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }, 404)]) {
    const { sends, client } = fakeEdge({ sessions: false, onToolCall: (n, msg) => (n === 1 ? body() : TOOL_OK(msg)) });
    const result = await client.callTool('write_file', { path: '/x', content: 'y' });
    assert.equal(sends['tools/call'], 1, 'no session id was sent, so a 404 is not a session signal');
    assert.equal(sends.initialize, 1);
    assert.equal(result.code, 'edge_http_404');
  }
});

await test('client: 404-then-5xx and 404-then-404 send tools/call at most twice (was up to 6)', async () => {
  for (const second of [() => json({ error: 'server' }, 503), () => new Response('', { status: 404 })]) {
    const { sends, client } = fakeEdge({ sessions: true, onToolCall: (n) => (n === 1 ? new Response('', { status: 404 }) : second()) });
    const result = await client.callTool('start_process', { command: 'x' });
    assert.equal(sends['tools/call'], 2, 'one re-init, and the resend never retries');
    assert.equal(sends.initialize, 2);
    assert.ok(result.kind === 'execution_unknown' || result.code === 'edge_http_404', `unexpected ${result.kind}/${result.code}`);
  }
});

await test('client: 404 then 503 on tools/call is execution_unknown (2 sends)', async () => {
  const { sends, client } = fakeEdge({ sessions: true, onToolCall: (n) => (n === 1 ? new Response('', { status: 404 }) : json({ error: 'server' }, 503)) });
  const result = await client.callTool('start_process', { command: 'x' });
  assert.equal(sends['tools/call'], 2);
  assert.equal(result.kind, 'execution_unknown', 'the post-reinit 503 may follow execution');
  assert.equal(result.retryable, false);
  assert.equal(result.exitCode, JC_EXIT.executionUnknown);
});

await test('client: a 200 with no usable tool result is execution_unknown, never ok or "nothing ran"', async () => {
  const cases = [
    () => json({}),
    (msg) => json({ jsonrpc: '2.0', id: msg.id }),
    (msg) => json({ jsonrpc: '2.0', id: msg.id, result: 'nope' }),
    (msg) => json({ jsonrpc: '2.0', id: msg.id, error: 7 }),
    () => new Response('<html>proxy</html>', { status: 200 }),
    () => new Response('{"truncated', { status: 200, headers: { 'content-type': 'application/json' } }),
  ];
  for (const answer of cases) {
    const { sends, client } = fakeEdge({ onToolCall: (_n, msg) => answer(msg) });
    const result = await client.callTool('write_file', { path: '/x', content: 'y' });
    assert.equal(sends['tools/call'], 1, 'an unusable 200 is never resent');
    assert.equal(result.kind, 'execution_unknown');
    assert.equal(result.retryable, false);
    assert.equal(result.exitCode, JC_EXIT.executionUnknown);
  }
});

await test('client: tools/list re-inits on a session-bearing 404 (status alone)', async () => {
  const { sends, client } = fakeEdge({ sessions: true, onList: (n, msg) => (n === 1 ? new Response('', { status: 404 }) : json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'a' }] } })) });
  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  assert.equal(sends.initialize, 2);
});

await test('client: tools/list follows nextCursor pages without truncating', async () => {
  const cursors = [];
  const { sends, client } = fakeEdge({ onList: (n, msg) => {
    cursors.push(msg.params?.cursor);
    return json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: n === 1 ? 'a' : 'b' }], ...(n === 1 ? { nextCursor: 'page-2' } : {}) } });
  } });
  const tools = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['a', 'b']);
  assert.equal(sends['tools/list'], 2);
  assert.deepEqual(cursors, [undefined, 'page-2']);
});

await test('client: idempotent initialize / tools/list still retry on 5xx and network errors', async () => {
  {
    const { sends, client } = fakeEdge({ onInit: (n, msg) => (n < 3 ? json({ error: 'server' }, 503) : INIT_OK(msg)), onList: (n, msg) => (n < 3 ? json({ error: 'server' }, 503) : json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'a' }] } })) });
    const tools = await client.listTools();
    assert.equal(tools.length, 1);
    assert.equal(sends.initialize, 3, 'initialize is retried on 5xx');
    assert.equal(sends['tools/list'], 3, 'tools/list is retried on 5xx');
  }
  {
    const { sends, client } = fakeEdge({ onInit: (n, msg) => { if (n < 2) throw new DOMException('timeout', 'TimeoutError'); return INIT_OK(msg); }, onList: (n, msg) => { if (n < 2) throw connError('ECONNRESET'); return json({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }); } });
    await client.listTools();
    assert.equal(sends.initialize, 2, 'initialize is retried on timeout');
    assert.equal(sends['tools/list'], 2, 'tools/list is retried on an ambiguous network error');
  }
});

// ---------------------------------------------------------------------------
// D. OAuth discovery timeout
// ---------------------------------------------------------------------------
await test('discover: every fetch carries an abort signal (bounded)', async () => {
  const signals = [];
  const fake = async (url, init) => {
    signals.push(init?.signal);
    if (url.includes('oauth-protected-resource')) return json({ resource: 'https://edge.test/jc/mcp', authorization_servers: ['https://as.test'] });
    return json({ authorization_endpoint: 'https://as.test/auth', token_endpoint: 'https://as.test/token', registration_endpoint: 'https://as.test/reg' });
  };
  await discover('https://edge.test/jc/mcp', fake);
  assert.equal(signals.length, 2);
  for (const s of signals) assert.ok(s instanceof AbortSignal, 'every discovery fetch must carry an abort signal');
});

console.log(`\njace-commander resilience: ${passed} passed`);
fs.rmSync(tmpRoot, { recursive: true, force: true });
