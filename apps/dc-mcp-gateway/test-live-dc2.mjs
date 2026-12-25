#!/usr/bin/env node
// Optional loopback smoke against an already-running DC2 Supergateway. Uses disposable gateway OAuth state.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const keyFile = process.env.DC2_API_KEY_FILE;
if (!keyFile) throw new Error('DC2_API_KEY_FILE is required');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-live-smoke-'));
const origin = 'https://dc2-smoke.invalid';
const resource = `${origin}/dc2/mcp`;
const redirect = 'https://dc2-smoke.invalid/callback';
const port = 21000 + Math.floor(Math.random() * 30000);
const base = `http://127.0.0.1:${port}`;
const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const passphrase = crypto.randomBytes(32).toString('hex');
const child = spawn(process.execPath, ['server.js'], {
  cwd: new URL('.', import.meta.url).pathname,
  env: { PATH: process.env.PATH, GATEWAY_PORT: String(port), PUBLIC_ORIGIN: origin,
    CONSENT_PASSPHRASE: passphrase, SIGNING_KEY: crypto.randomBytes(32).toString('hex'),
    DATA_DIR: dir, DC2_ENABLED: '1', DC2_API_KEY_FILE: keyFile, DC2_ALLOWED_REDIRECT_URIS: redirect },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let childLog = '';
child.stdout.on('data', (chunk) => { childLog += chunk; });
child.stderr.on('data', (chunk) => { childLog += chunk; });
try {
  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) {
    try { ready = (await fetch(`${base}/healthz`)).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  assert.ok(ready, childLog);
  const unauth = await fetch(`${base}/dc2/mcp`);
  assert.equal(unauth.status, 401);
  console.log('DC2 loopback: unauthorized request rejected (401)');
  const register = await fetch(`${base}/register?oauth_lane=dc2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect] }) });
  assert.equal(register.status, 201);
  const clientId = (await register.json()).client_id;
  const fields = { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'mcp', state: 'smoke' };
  const authorize = await fetch(`${base}/authorize?${new URLSearchParams(fields)}`);
  assert.equal(authorize.status, 200);
  const consent = await fetch(`${base}/authorize/consent`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...fields, passphrase }) });
  assert.equal(consent.status, 302);
  const code = new URL(consent.headers.get('location')).searchParams.get('code');
  const token = await fetch(`${base}/token?oauth_lane=dc2`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect, client_id: clientId, resource }) });
  assert.equal(token.status, 200);
  const { access_token: accessToken } = await token.json();
  const call = (method, params, sessionId) => fetch(`${base}/dc2/mcp`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sessionId ? { 'mcp-session-id': sessionId } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });
  const initialized = await call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'dc2-smoke', version: '1.0.0' } });
  assert.equal(initialized.status, 200);
  const sessionId = initialized.headers.get('mcp-session-id');
  assert.ok(sessionId);
  const tools = await call('tools/list', {}, sessionId);
  assert.equal(tools.status, 200);
  const body = await tools.text();
  const dataLine = body.match(/^data:\s*(.*)$/m);
  const parsed = JSON.parse(dataLine ? dataLine[1] : body);
  const names = parsed.result?.tools?.map((tool) => tool.name) || [];
  assert.ok(names.length >= 33, `expected at least 33 tools, saw ${names.length}`);
  assert.ok(names.includes('get_config'));
  const harmless = await call('tools/call', { name: 'get_config', arguments: {} }, sessionId);
  assert.equal(harmless.status, 200);
  const harmlessBody = await harmless.text();
  const harmlessData = harmlessBody.match(/^data:\s*(.*)$/m);
  const harmlessResult = JSON.parse(harmlessData ? harmlessData[1] : harmlessBody);
  assert.ok(harmlessResult.result && !harmlessResult.result.isError);
  console.log(`DC2 loopback: OAuth, initialize, tools/list and harmless tool call passed; ${names.length} tools`);
} finally {
  child.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
}
