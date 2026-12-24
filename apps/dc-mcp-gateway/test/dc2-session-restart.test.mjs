// The gateway keeps DC2 session ownership in memory, so a restart forgets every session. An MCP client
// starts a new session only when it is told 404; a 403 leaves it stuck on the dead session for good.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const origin = 'https://gw.test';
const resource = `${origin}/dc2/mcp`;
const redirect = 'https://chatgpt.test/oauth/callback';
const signingKey = 'k'.repeat(32);

function token(clientId) {
  const iat = Math.floor(Date.now() / 1000);
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ iss: `${origin}/dc2`, aud: resource, sub: 'jacen', client_id: clientId, scope: 'mcp', iat, exp: iat + 600 })}`;
  return `${body}.${crypto.createHmac('sha256', signingKey).update(body).digest('base64url')}`;
}

async function boot(dir, upstreamPort) {
  const port = 21000 + Math.floor(Math.random() * 30000);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      PATH: process.env.PATH, GATEWAY_PORT: String(port), PUBLIC_ORIGIN: origin,
      CONSENT_PASSPHRASE: 'owner-passphrase', SIGNING_KEY: signingKey, DATA_DIR: dir,
      DC2_ENABLED: '1', DC2_API_KEY_FILE: path.join(dir, 'api-key'), DC2_ALLOWED_REDIRECT_URIS: redirect,
      EDGE_TEST_MODE: '1', DC2_TEST_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(i < 99, output);
  }
  const mcp = (bearer, session, method = 'POST') => fetch(`${base}/dc2/mcp`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}`, ...(session ? { 'mcp-session-id': session } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) } : {}),
  });
  const register = async () => (await (await fetch(`${base}/register?oauth_lane=dc2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect] }) })).json()).client_id;
  const stop = () => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
  return { mcp, register, stop, output: () => output };
}

test('a session forgotten by a restart gets 404, never reaches DC2, and the client can start again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-restart-'));
  fs.writeFileSync(path.join(dir, 'api-key'), 'upstream-secret\n', { mode: 0o600 });
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const session = req.headers['mcp-session-id'] ?? null;
    seen.push({ method: req.method, session });
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': session ?? crypto.randomUUID() });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  let gw = await boot(dir, upstream.address().port);
  try {
    const bearer = token(await gw.register());
    const other = token(await gw.register());
    const old = (await gw.mcp(bearer)).headers.get('mcp-session-id');
    assert.ok(old);
    assert.equal((await gw.mcp(bearer, old)).status, 200);

    // Another client's live session stays refused as before.
    const before = seen.length;
    assert.equal((await gw.mcp(other, old)).status, 403);
    assert.equal(seen.length, before, 'a foreign session is not proxied');
    assert.match(gw.output(), /POST \/dc2\/mcp -> 403 session_owner_mismatch/);

    await gw.stop();
    gw = await boot(dir, upstream.address().port);
    const afterRestart = seen.length;
    for (const method of ['POST', 'GET', 'DELETE']) {
      const res = await gw.mcp(bearer, old, method);
      assert.equal(res.status, 404, `${method} on a forgotten session`);
      assert.deepEqual(await res.json(), { error: 'session_not_found' });
    }
    assert.equal(seen.length, afterRestart, 'a session the gateway cannot attribute is not proxied');
    assert.match(gw.output(), /POST \/dc2\/mcp -> 404 session_not_found/);
    assert.ok(!gw.output().includes(old), 'the session id is not logged');

    const fresh = (await gw.mcp(bearer)).headers.get('mcp-session-id');
    assert.ok(fresh && fresh !== old);
    assert.equal((await gw.mcp(bearer, fresh)).status, 200);
    assert.equal((await gw.mcp('invalid', old)).status, 401, 'authentication is still checked first');
  } finally {
    await gw.stop();
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
