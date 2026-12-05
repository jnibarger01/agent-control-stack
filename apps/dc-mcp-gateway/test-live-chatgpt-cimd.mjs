#!/usr/bin/env node
// Optional live compatibility smoke: fetches ChatGPT's actual CIMD URL, using disposable OAuth state.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const clientId = 'https://chatgpt.com/oauth/client.json';
const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
const origin = 'https://cachyos-x8664.tailaa6d41.ts.net';
const resource = `${origin}/dc2/mcp`;
const keyFile = process.env.DC2_API_KEY_FILE;
assert.ok(keyFile, 'DC2_API_KEY_FILE required');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-cimd-live-'));
const port = 21000 + Math.floor(Math.random() * 30000);
const base = `http://127.0.0.1:${port}`;
const passphrase = crypto.randomBytes(32).toString('hex');
const verifier = crypto.randomBytes(32).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const child = spawn(process.execPath, ['server.js'], {
  cwd: new URL('.', import.meta.url).pathname,
  env: { PATH: process.env.PATH, GATEWAY_PORT: String(port), PUBLIC_ORIGIN: origin,
    CONSENT_PASSPHRASE: passphrase, SIGNING_KEY: crypto.randomBytes(32).toString('hex'), DATA_DIR: dataDir,
    DC2_ENABLED: '1', DC2_API_KEY_FILE: keyFile, DC2_ALLOWED_REDIRECT_URIS: callback,
    DC2_ALLOWED_CLIENT_IDS: clientId },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => { stderr += chunk; });
const form = (pathname, fields) => fetch(`${base}${pathname}`, { method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
try {
  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) {
    try { ready = (await fetch(`${base}/healthz`)).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  assert.ok(ready, 'disposable gateway did not start');
  const metadata = await fetch(clientId).then((response) => response.json());
  assert.equal(metadata.client_id, clientId);
  assert.deepEqual(metadata.redirect_uris, [callback]);
  assert.ok(metadata.token_endpoint_auth_methods_supported.includes('none'));
  const fields = { client_id: clientId, redirect_uri: callback, response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'mcp offline_access', state: 'cimd-smoke' };
  const wrongCallback = await fetch(`${base}/authorize?${new URLSearchParams({ ...fields, redirect_uri: 'https://chatgpt.com/unapproved' })}`, { redirect: 'manual' });
  assert.equal(wrongCallback.status, 400);
  const authorize = await fetch(`${base}/authorize?${new URLSearchParams(fields)}`);
  assert.equal(authorize.status, 200, `ChatGPT CIMD authorize failed: ${stderr}`);
  const consent = await form('/authorize/consent', { ...fields, passphrase });
  assert.equal(consent.status, 302);
  const location = new URL(consent.headers.get('location'));
  assert.equal(location.searchParams.get('iss'), `${origin}/dc2`);
  const token = await form('/token?oauth_lane=dc2', { grant_type: 'authorization_code', code: location.searchParams.get('code'),
    code_verifier: verifier, redirect_uri: callback, client_id: clientId, resource });
  assert.equal(token.status, 200);
  const issued = await token.json();
  const claims = JSON.parse(Buffer.from(issued.access_token.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(claims.iss, `${origin}/dc2`);
  assert.equal(claims.aud, resource);
  assert.equal(claims.client_id, clientId);
  const refresh = await form('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: issued.refresh_token,
    client_id: clientId, resource });
  assert.equal(refresh.status, 200);
  const init = await fetch(`${base}/dc2/mcp`, { method: 'POST', headers: { authorization: `Bearer ${issued.access_token}`,
    'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cimd-smoke', version: '1' } } }) });
  assert.equal(init.status, 200);
  assert.ok(init.headers.get('mcp-session-id'));
  console.log('ChatGPT published CIMD URL: authorization, PKCE token, refresh, and MCP initialize passed');
} finally {
  child.kill('SIGKILL');
  fs.rmSync(dataDir, { recursive: true, force: true });
}
