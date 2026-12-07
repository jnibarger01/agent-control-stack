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
const verifier = 'v'.repeat(43);
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

test('DC2 OAuth lane enforces resource, client, key and session boundaries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-oauth-'));
  const keyFile = path.join(dir, 'api-key');
  fs.writeFileSync(keyFile, 'upstream-secret\n', { mode: 0o600 });
  const upstream = http.createServer((req, res) => {
    assert.equal(req.headers['x-api-key'], 'upstream-secret');
    if (req.headers['mcp-session-id']) assert.equal(req.headers['mcp-session-id'], 'session-one');
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-one' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'safe_read' }] } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const gatewayPort = 21000 + Math.floor(Math.random() * 30000);
  const base = `http://127.0.0.1:${gatewayPort}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      PATH: process.env.PATH, GATEWAY_PORT: String(gatewayPort), PUBLIC_ORIGIN: origin,
      CONSENT_PASSPHRASE: 'owner-passphrase', SIGNING_KEY: 'k'.repeat(32), DATA_DIR: dir,
      DC2_ENABLED: '1', DC2_API_KEY_FILE: keyFile, DC2_ALLOWED_REDIRECT_URIS: redirect,
      EDGE_TEST_MODE: '1', DC2_TEST_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      JC_ENABLED: '1', JC_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      ACS_GATEWAY_URL: 'http://127.0.0.1:9', ACS_JC_GATEWAY_TOKEN: 'test-token',
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  try {
    let ready = false;
    for (let i = 0; i < 50 && !ready; i += 1) {
      try { ready = (await fetch(`${base}/healthz`)).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    assert.ok(ready, output);
    const request = (url, fields) => fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields), redirect: 'manual' });
    const mcp = (token, session) => fetch(`${base}/dc2/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal((await mcp()).status, 401);
    assert.equal((await mcp('invalid')).status, 401);
    const protectedMetadata = await fetch(`${base}/.well-known/oauth-protected-resource/dc2/mcp`).then((r) => r.json());
    assert.equal(protectedMetadata.resource, resource);
    assert.deepEqual(protectedMetadata.authorization_servers, [`${origin}/dc2`]);
    const metadata = await fetch(`${base}/.well-known/oauth-authorization-server/dc2`).then((r) => r.json());
    assert.equal(metadata.issuer, `${origin}/dc2`);
    assert.equal(metadata.authorization_response_iss_parameter_supported, true);
    assert.ok(metadata.scopes_supported.includes('offline_access'));
    const denied = await request('/register?oauth_lane=dc2', { redirect_uris: JSON.stringify(['https://evil.test/cb']) });
    assert.notEqual(denied.status, 201);
    const geminiRedirect = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-cd50b9879b27f8f38539ccdb';
    const geminiRegistration = await fetch(`${base}/register?oauth_lane=dc2`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [geminiRedirect], grant_types: ['authorization_code', 'refresh_token'] }),
    });
    assert.equal(geminiRegistration.status, 201, 'Gemini custom MCP redirect should be accepted for registration');
    const { client_id: geminiClientId } = await geminiRegistration.json();
    const geminiParams = { client_id: geminiClientId, redirect_uri: geminiRedirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'mcp', state: 'gemini-state' };
    assert.equal((await fetch(`${base}/authorize?${new URLSearchParams(geminiParams)}`)).status, 200,
      'the exact Gemini callback registered at DCR should pass authorization validation');
    const substitutedGeminiCallback = `${geminiRedirect}-attacker`;
    assert.notEqual((await fetch(`${base}/authorize?${new URLSearchParams({ ...geminiParams, redirect_uri: substitutedGeminiCallback })}`)).status, 200,
      'a callback not exactly registered for Gemini must remain rejected');
    for (const approved of [
      'https://oauth-redirect.googleusercontent.com/r/production-r-client',
      'https://oauth-redirect.googleusercontent.com/a/production-a-client',
      'https://oauth-redirect-sandbox.googleusercontent.com/r/sandbox-r-client',
      'https://oauth-redirect-sandbox.googleusercontent.com/a/sandbox-a-client',
      'https://oauth-redirect-test.googleusercontent.com/r/test-r-client',
      'https://oauth-redirect-test.googleusercontent.com/a/test-a-client',
    ]) {
      const response = await fetch(`${base}/register?oauth_lane=dc2`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [approved] }),
      });
      assert.equal(response.status, 201, `official Google callback pattern should be accepted: ${approved}`);
    }
    const lookalikeGoogleHost = await fetch(`${base}/register?oauth_lane=dc2`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://oauth-redirect.googleusercontent.com.attacker.test/r/client'] }),
    });
    assert.notEqual(lookalikeGoogleHost.status, 201, 'lookalike Google hosts must be rejected');
    const registered = await fetch(`${base}/register?oauth_lane=dc2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'] }) });
    assert.equal(registered.status, 201);
    const { client_id: clientId } = await registered.json();
    const params = { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'mcp offline_access', state: 'state-one' };
    assert.equal((await fetch(`${base}/authorize?${new URLSearchParams(params)}`)).status, 200);
    const errorResponse = await fetch(`${base}/authorize?${new URLSearchParams({ ...params, code_challenge: '', iss: 'https://attacker.test' })}`, { redirect: 'manual' });
    assert.equal(errorResponse.status, 302);
    const errorLocation = new URL(errorResponse.headers.get('location'));
    assert.equal(errorLocation.searchParams.get('error'), 'invalid_request');
    assert.equal(errorLocation.searchParams.get('iss'), metadata.issuer);
    const errorWithoutRequestIss = await fetch(`${base}/authorize?${new URLSearchParams({ ...params, code_challenge: '' })}`, { redirect: 'manual' });
    assert.equal(new URL(errorWithoutRequestIss.headers.get('location')).searchParams.get('iss'), metadata.issuer);
    const consent = await request('/authorize/consent', { ...params, passphrase: 'owner-passphrase' });
    assert.equal(consent.status, 302);
    const successLocation = new URL(consent.headers.get('location'));
    assert.equal(successLocation.searchParams.get('iss'), metadata.issuer);
    const code = successLocation.searchParams.get('code');
    const tokenFields = { client_id: clientId, redirect_uri: redirect, grant_type: 'authorization_code', code, code_verifier: verifier, resource };
    assert.equal((await request('/token?oauth_lane=jc', tokenFields)).status, 400);
    // A wrong-lane token attempt consumes the one-time code; obtain another after the negative test.
    const consent2 = await request('/authorize/consent', { ...params, passphrase: 'owner-passphrase' });
    tokenFields.code = new URL(consent2.headers.get('location')).searchParams.get('code');
    const issued = await request('/token?oauth_lane=dc2', tokenFields);
    assert.equal(issued.status, 200);
    const tokens = await issued.json();
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({ iss: `${origin}/jc`, aud: `${origin}/jc/mcp`, sub: 'jacen', client_id: clientId, scope: 'mcp', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    const jcToken = `${head}.${claims}.${crypto.createHmac('sha256', 'k'.repeat(32)).update(`${head}.${claims}`).digest('base64url')}`;
    assert.equal((await mcp(jcToken)).status, 401);
    assert.equal((await mcp(tokens.access_token)).status, 200);
    assert.equal((await mcp(tokens.access_token, 'unknown-session')).status, 403);
    assert.equal((await mcp(tokens.access_token, 'session-one')).status, 200);
    const otherRegistration = await fetch(`${base}/register?oauth_lane=dc2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect] }) });
    const otherClientId = (await otherRegistration.json()).client_id;
    const otherClaims = Buffer.from(JSON.stringify({ iss: `${origin}/dc2`, aud: resource, sub: 'jacen', client_id: otherClientId, scope: 'mcp', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    const otherToken = `${head}.${otherClaims}.${crypto.createHmac('sha256', 'k'.repeat(32)).update(`${head}.${otherClaims}`).digest('base64url')}`;
    assert.equal((await mcp(otherToken, 'session-one')).status, 403);
    assert.equal((await fetch(`${base}/jc/mcp`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).status, 401);
    assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).status, 401);
    const refresh = await request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, resource });
    assert.equal(refresh.status, 200);
    assert.equal((await request('/token?oauth_lane=jc', { grant_type: 'refresh_token', refresh_token: (await refresh.clone().json()).refresh_token, client_id: clientId, resource: `${origin}/jc/mcp` })).status, 400);
    assert.equal((await request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, resource })).status, 400);
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
