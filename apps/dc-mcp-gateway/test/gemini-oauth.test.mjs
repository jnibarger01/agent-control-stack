// Gemini OAuth callback policy: unit cases and a real end-to-end DC2-lane flow against server.js.
// The policy is opt-in; everything else keeps the exact registered-URI match.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { geminiCallbackAllowed, GEMINI_CALLBACK_HOSTS } from '../gemini-callbacks.js';

const origin = 'https://gw.test';
const resource = `${origin}/dc2/mcp`;
const chatgptRedirect = 'https://chatgpt.test/oauth/callback';
const verifier = 'v'.repeat(43);
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const gemini = (host, kind, seg = 'proj-1') => `https://${host}/${kind}/${seg}`;
const SIX = GEMINI_CALLBACK_HOSTS.flatMap((h) => ['r', 'a'].map((k) => gemini(h, k)));

test('unit: six Gemini patterns are accepted only when enabled', () => {
  assert.equal(SIX.length, 6);
  for (const uri of SIX) {
    assert.equal(geminiCallbackAllowed(uri, { enabled: true }), true, uri);
    assert.equal(geminiCallbackAllowed(uri, { enabled: false }), false, `${uri} must be refused when disabled`);
    assert.equal(geminiCallbackAllowed(uri), false, 'disabled by default');
  }
});

test('unit: lookalikes, substitution and ambiguity are refused even when enabled', () => {
  const bad = [
    'https://oauth-redirect.googleusercontent.com.evil.test/r/x',
    'https://evil-oauth-redirect.googleusercontent.com/r/x',
    'https://oauth-redirect.googleusercontent.com/r/x?next=https://evil.test',
    'https://oauth-redirect.googleusercontent.com/r/x#frag',
    'https://oauth-redirect.googleusercontent.com:443/r/x',
    'https://oauth-redirect.googleusercontent.com:8443/r/x',
    'https://oauth-redirect.googleusercontent.com/r/x/extra',
    'https://oauth-redirect.googleusercontent.com/r/',
    'https://oauth-redirect.googleusercontent.com//r/x',
    'https://oauth-redirect.googleusercontent.com/r/..',
    'https://oauth-redirect.googleusercontent.com/r/%2e%2e',
    'https://oauth-redirect.googleusercontent.com/r/%41',
    'https://user:pass@oauth-redirect.googleusercontent.com/r/x',
    'http://oauth-redirect.googleusercontent.com/r/x',
    'https://OAUTH-REDIRECT.googleusercontent.com/r/x',
    'https://oauth-redirect.googleusercontent.com./r/x',
    'https://oauth-redirect.googleusercontent.com/r/x\\@evil.test',
    'https://oauth-redirect.googleusercontent.com/r/x y',
    'javascript:alert(1)',
    'https://oauth-redirect.googleusercontent.com/a/b/c',
  ];
  for (const uri of bad) assert.equal(geminiCallbackAllowed(uri, { enabled: true }), false, uri);
});

async function boot(extraEnv = {}, { dir: reuseDir = null, keep = false } = {}) {
  const dir = reuseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-oauth-'));
  const keyFile = path.join(dir, 'api-key');
  fs.writeFileSync(keyFile, 'upstream-secret\n', { mode: 0o600 });
  const upstreamRequests = [];
  let sessionSeq = 0;
  const upstream = http.createServer((req, res) => {
    upstreamRequests.push({ method: req.method, session: req.headers['mcp-session-id'] ?? null });
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `session-${++sessionSeq}` });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'safe_read' }] } }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const gatewayPort = 24000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${gatewayPort}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      PATH: process.env.PATH, GATEWAY_PORT: String(gatewayPort), PUBLIC_ORIGIN: origin,
      CONSENT_PASSPHRASE: 'owner-passphrase', SIGNING_KEY: 'k'.repeat(32), DATA_DIR: dir,
      DC2_ENABLED: '1', DC2_API_KEY_FILE: keyFile, DC2_ALLOWED_REDIRECT_URIS: chatgptRedirect,
      EDGE_TEST_MODE: '1', DC2_TEST_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      JC_ENABLED: '1', JC_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      ACS_GATEWAY_URL: 'http://127.0.0.1:9', ACS_JC_GATEWAY_TOKEN: 'test-token',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });
  let ready = false;
  for (let i = 0; i < 60 && !ready; i += 1) {
    if (child.exitCode !== null) break;
    try { ready = (await fetch(`${base}/healthz`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(ready, `gateway failed to start: ${output}`);
  const request = (url, fields) => fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields), redirect: 'manual' });
  const register = async (uris = [chatgptRedirect], authMethod = 'none') => {
    const r = await fetch(`${base}/register?oauth_lane=dc2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: authMethod }) });
    assert.equal(r.status, 201);
    const body = await r.json();
    return { clientId: body.client_id, clientSecret: body.client_secret };
  };
  return { base, dir, request, register, output, upstreamRequests, close: async () => { child.kill('SIGKILL'); await new Promise((r) => upstream.close(r)); if (!keep) fs.rmSync(dir, { recursive: true, force: true }); } };
}

const params = (clientId, redirect) => ({ client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'mcp offline_access', state: 'state-one' });

test('integration: registered Gemini patterns are accepted; substitution and disabled policy are refused', async () => {
  const on = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const { clientId } = await on.register([...SIX, chatgptRedirect]);
    for (const uri of SIX) {
      const r = await fetch(`${on.base}/authorize?${new URLSearchParams(params(clientId, uri))}`, { redirect: 'manual' });
      assert.equal(r.status, 200, `${uri} should reach consent: ${await r.text()}`);
    }
    // Cross-project substitution: the shape is valid but this exact URI is not registered.
    const substituted = gemini(GEMINI_CALLBACK_HOSTS[0], 'r', 'other-project');
    assert.equal((await fetch(`${on.base}/authorize?${new URLSearchParams(params(clientId, substituted))}`, { redirect: 'manual' })).status, 400);
    // A different registered client without any Gemini URI cannot use one either.
    const { clientId: other } = await on.register([chatgptRedirect]);
    assert.equal((await fetch(`${on.base}/authorize?${new URLSearchParams(params(other, SIX[0]))}`, { redirect: 'manual' })).status, 400);
    // The ordinary registered ChatGPT redirect still works.
    assert.equal((await fetch(`${on.base}/authorize?${new URLSearchParams(params(clientId, chatgptRedirect))}`, { redirect: 'manual' })).status, 200);
  } finally { await on.close(); }
  const off = await boot({});
  try {
    // With the policy off, Gemini URIs are refused at registration too.
    const refusedReg = await fetch(`${off.base}/register?oauth_lane=dc2`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [SIX[0]] }) });
    assert.equal(refusedReg.status, 403);
    const { clientId } = await off.register([chatgptRedirect]);
    const r = await fetch(`${off.base}/authorize?${new URLSearchParams(params(clientId, SIX[0]))}`, { redirect: 'manual' });
    assert.equal(r.status, 400, 'disabled policy must refuse a Gemini redirect even when registered');
  } finally { await off.close(); }
});

test('integration: consent, PKCE token exchange, MCP discovery and refresh rotation for a Gemini grant', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const redirect = SIX[0];
    // A confidential client: the token endpoint must verify its secret.
    const { clientId, clientSecret } = await gw.register([redirect, chatgptRedirect], 'client_secret_post');
    const p = params(clientId, redirect);
    // Malicious lookalike is refused at authorize even with the policy on.
    const bad = await fetch(`${gw.base}/authorize?${new URLSearchParams({ ...p, redirect_uri: 'https://oauth-redirect.googleusercontent.com.evil.test/r/x' })}`, { redirect: 'manual' });
    assert.equal(bad.status, 400);
    // Consent requires the owner passphrase and a valid S256 challenge.
    assert.equal((await gw.request('/authorize/consent', { ...p, passphrase: 'wrong' })).status, 401);
    assert.equal((await gw.request('/authorize/consent', { ...p, passphrase: 'owner-passphrase', code_challenge: 'short' })).status, 400);
    const consent = await gw.request('/authorize/consent', { ...p, passphrase: 'owner-passphrase' });
    assert.equal(consent.status, 302);
    const location = new URL(consent.headers.get('location'));
    assert.equal(location.origin + location.pathname, redirect);
    assert.equal(location.searchParams.get('state'), 'state-one');
    const code = location.searchParams.get('code');
    const tokenFields = { client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code', code, code_verifier: verifier, resource };
    assert.equal((await gw.request('/token?oauth_lane=dc2', { ...tokenFields, code_verifier: 'w'.repeat(43) })).status, 400, 'wrong verifier is refused');
    // A failed exchange consumes the one-time code; consent again for the positive path.
    const consent2 = await gw.request('/authorize/consent', { ...p, passphrase: 'owner-passphrase' });
    tokenFields.code = new URL(consent2.headers.get('location')).searchParams.get('code');
    assert.equal((await gw.request('/token?oauth_lane=dc2', { ...tokenFields, code: new URL((await gw.request('/authorize/consent', { ...p, passphrase: 'owner-passphrase' })).headers.get('location')).searchParams.get('code'), client_secret: 'wrong-secret' })).status, 401, 'wrong client secret is refused');
    const consent3 = await gw.request('/authorize/consent', { ...p, passphrase: 'owner-passphrase' });
    const redeemedCode = new URL(consent3.headers.get('location')).searchParams.get('code');
    const issued = await gw.request('/token?oauth_lane=dc2', { ...tokenFields, code: redeemedCode });
    assert.equal(issued.status, 200);
    const tokens = await issued.json();
    assert.notEqual((await gw.request('/token?oauth_lane=dc2', { ...tokenFields, code: redeemedCode })).status, 200, 'code is single use');
    const mcp = await fetch(`${gw.base}/dc2/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(mcp.status, 200, 'MCP tool discovery with the issued token');
    const refresh = await gw.request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, client_secret: clientSecret, resource });
    assert.equal(refresh.status, 200);
    const rotated = await refresh.json();
    // Gemini callback clients use Persistent Linking: the token is stable, not rotated.
    assert.equal(rotated.refresh_token, tokens.refresh_token, 'Gemini refresh token stays stable');
    assert.equal((await gw.request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId, client_secret: clientSecret, resource })).status, 200, 'repeated refresh remains valid');
  } finally { await gw.close(); }
});

/** Runs consent + code exchange for a redirect and returns the token response. */
async function grantFor(gw, clientId, clientSecret, redirect) {
  const p = params(clientId, redirect);
  const consent = await gw.request('/authorize/consent', { ...p, passphrase: 'owner-passphrase' });
  assert.equal(consent.status, 302, await consent.text());
  const code = new URL(consent.headers.get('location')).searchParams.get('code');
  const r = await gw.request('/token?oauth_lane=dc2', { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}), redirect_uri: redirect, grant_type: 'authorization_code', code, code_verifier: verifier, resource });
  const text = await r.text();
  assert.equal(r.status, 200, text);
  return JSON.parse(text);
}

test('integration: Gemini refresh is stable and idempotent while other clients still rotate', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const gem = await gw.register([SIX[0]], 'client_secret_post');
    const gemTokens = await grantFor(gw, gem.clientId, gem.clientSecret, SIX[0]);
    const r1 = await gw.request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: gemTokens.refresh_token, client_id: gem.clientId, client_secret: gem.clientSecret, resource });
    assert.equal(r1.status, 200);
    const t1 = await r1.json();
    assert.equal(t1.refresh_token, gemTokens.refresh_token, 'Gemini keeps the same refresh token (persistent linking)');
    // Repeated (double-submitted) refresh with the same token must not trip reuse detection.
    const r2 = await gw.request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: gemTokens.refresh_token, client_id: gem.clientId, client_secret: gem.clientSecret, resource });
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).refresh_token, gemTokens.refresh_token);
    // Wrong secret is still refused for the stable path.
    assert.equal((await gw.request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: gemTokens.refresh_token, client_id: gem.clientId, client_secret: 'wrong', resource })).status, 401);

    // A non-Gemini client keeps strict rotation and reuse detection.
    const chat = await gw.register([chatgptRedirect]);
    const chatTokens = await grantFor(gw, chat.clientId, undefined, chatgptRedirect);
    const rot = await gw.request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: chatTokens.refresh_token, client_id: chat.clientId, resource });
    assert.equal(rot.status, 200);
    assert.notEqual((await rot.json()).refresh_token, chatTokens.refresh_token, 'non-Gemini clients still rotate');
    assert.notEqual((await gw.request('/token?oauth_lane=dc2', { grant_type: 'refresh_token', refresh_token: chatTokens.refresh_token, client_id: chat.clientId, resource })).status, 200, 'reuse of a rotated token is refused');
    // Cross-lane: a DC2 refresh token is not accepted on the JC lane.
    assert.notEqual((await gw.request('/token?oauth_lane=jc', { grant_type: 'refresh_token', refresh_token: gemTokens.refresh_token, client_id: gem.clientId, client_secret: gem.clientSecret, resource: `${origin}/jc/mcp` })).status, 200);
  } finally { await gw.close(); }
});


const mcpCall = (base, token) => fetch(`${base}/dc2/mcp`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
});
const refreshWith = (gw, clientId, clientSecret, refreshToken) => gw.request('/token?oauth_lane=dc2', {
  grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}), resource,
});
const revoke = (gw, fields) => gw.request('/revoke?oauth_lane=dc2', fields);

test('integration: /revoke revokes exactly one DC2 family, idempotently', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const a = await gw.register([SIX[0]], 'client_secret_post');
    const b = await gw.register([chatgptRedirect], 'client_secret_post');
    const ta = await grantFor(gw, a.clientId, a.clientSecret, SIX[0]);
    const tb = await grantFor(gw, b.clientId, b.clientSecret, chatgptRedirect);

    // Bad client credentials are rejected and change nothing.
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: 'wrong', token: ta.refresh_token })).status, 401);
    assert.equal((await revoke(gw, { client_id: 'unknown-client', client_secret: a.clientSecret, token: ta.refresh_token })).status, 401);
    // A token of another client is answered 200 without touching that family (no token oracle).
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: tb.refresh_token })).status, 200);
    assert.equal((await refreshWith(gw, b.clientId, b.clientSecret, tb.refresh_token)).status, 200, 'other family is unaffected');

    // Refresh-token revocation: the whole family dies.
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: ta.refresh_token })).status, 200);
    assert.notEqual((await refreshWith(gw, a.clientId, a.clientSecret, ta.refresh_token)).status, 200, 'family refresh tokens are dead');
    // Outstanding family access token is rejected at the MCP boundary.
    assert.equal((await mcpCall(gw.base, ta.access_token)).status, 401, 'family access token is rejected');

    // Idempotent for the same token, unknown tokens, and a token_type_hint.
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: ta.refresh_token })).status, 200);
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: 'never-issued' })).status, 200);
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: 'never-issued', token_type_hint: 'refresh_token' })).status, 200);
    // Wrong lane is not served.
    assert.equal((await gw.request('/revoke?oauth_lane=jc', { client_id: a.clientId, client_secret: a.clientSecret, token: ta.refresh_token })).status, 404);

    // Durable family record on disk, and the DC2 metadata advertises revocation (only DC2).
    const families = JSON.parse(fs.readFileSync(path.join(gw.dir, 'revoked-families.json'), 'utf8'));
    assert.ok(Object.keys(families).length >= 1);
    const dc2meta = await fetch(`${gw.base}/.well-known/oauth-authorization-server/dc2`).then((r) => r.json());
    assert.match(dc2meta.revocation_endpoint, /\/revoke\?/);
    assert.match(dc2meta.revocation_endpoint, /oauth_lane=dc2/);
    const jcmeta = await fetch(`${gw.base}/.well-known/oauth-authorization-server/jc`).then((r) => r.json());
    assert.equal(jcmeta.revocation_endpoint, undefined, 'other lanes do not advertise revocation');
  } finally { await gw.close(); }
});

test('integration: a revoked family stays revoked after a gateway restart', async () => {
  const first = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' }, { keep: true });
  let dir; let accessToken;
  try {
    dir = first.dir;
    const a = await first.register([SIX[0]], 'client_secret_post');
    const ta = await grantFor(first, a.clientId, a.clientSecret, SIX[0]);
    accessToken = ta.access_token;
    assert.equal((await first.request('/revoke?oauth_lane=dc2', { client_id: a.clientId, client_secret: a.clientSecret, token: ta.refresh_token })).status, 200);
  } finally { await first.close(); }
  const second = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' }, { dir });
  try {
    assert.equal((await mcpCall(second.base, accessToken)).status, 401, 'revoked family is still rejected after restart');
  } finally { await second.close(); }
});


test('integration: refresh is bound to the grant redirect, not any other registered URI', async () => {
  const first = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' }, { keep: true });
  let dir; let clientId; let clientSecret; let refreshToken;
  try {
    dir = first.dir;
    const a = await first.register([SIX[0], chatgptRedirect], 'client_secret_post');
    clientId = a.clientId; clientSecret = a.clientSecret;
    const t = await grantFor(first, clientId, clientSecret, SIX[0]);
    refreshToken = t.refresh_token;
    assert.equal((await refreshWith(first, clientId, clientSecret, refreshToken)).status, 200, 'refresh works while the Gemini URI is registered');
  } finally { await first.close(); }
  // The Gemini callback is no longer registered; the still-approved ChatGPT callback remains.
  const clientsFile = path.join(dir, 'clients.json');
  const clients = JSON.parse(fs.readFileSync(clientsFile, 'utf8'));
  clients[clientId].redirect_uris = [chatgptRedirect];
  fs.writeFileSync(clientsFile, JSON.stringify(clients), { mode: 0o600 });
  const second = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' }, { dir });
  try {
    assert.notEqual((await refreshWith(second, clientId, clientSecret, refreshToken)).status, 200, 'must not refresh through a different registered URI');
  } finally { await second.close(); }
});


test('integration: families of one client cannot share a session; revoking one leaves the other', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const a = await gw.register([SIX[0]], 'client_secret_post');
    const f1 = await grantFor(gw, a.clientId, a.clientSecret, SIX[0]);
    const f2 = await grantFor(gw, a.clientId, a.clientSecret, SIX[0]);
    const r1 = await mcpCall(gw.base, f1.access_token);
    const s1 = r1.headers.get('mcp-session-id');
    assert.ok(s1, 'session established for family 1');
    // Family 2 holds a valid token for the same client but may not use family 1's session.
    const cross = await fetch(`${gw.base}/dc2/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${f2.access_token}`, 'mcp-session-id': s1 },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(cross.status, 403);
    // Revoking family 1 denies it and leaves family 2 callable.
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: f1.refresh_token })).status, 200);
    assert.equal((await mcpCall(gw.base, f1.access_token)).status, 401);
    assert.equal((await mcpCall(gw.base, f2.access_token)).status, 200, 'family 2 is unaffected');
    // Bounded upstream cleanup was attempted for family 1's session, and only for it.
    await new Promise((r) => setTimeout(r, 200));
    const deletes = gw.upstreamRequests.filter((r) => r.method === 'DELETE');
    assert.ok(deletes.some((d) => d.session === s1), 'upstream DELETE attempted for the revoked session');
    assert.ok(deletes.every((d) => d.session === s1), 'no unrelated session was deleted');
  } finally { await gw.close(); }
});

test('integration: revoking a family invalidates a rotated predecessor and its successor', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const b = await gw.register([chatgptRedirect], 'client_secret_post');
    const t0 = await grantFor(gw, b.clientId, b.clientSecret, chatgptRedirect);
    const t1 = await (await refreshWith(gw, b.clientId, b.clientSecret, t0.refresh_token)).json();
    assert.notEqual(t1.refresh_token, t0.refresh_token);
    assert.equal((await revoke(gw, { client_id: b.clientId, client_secret: b.clientSecret, token: t1.refresh_token })).status, 200);
    assert.notEqual((await refreshWith(gw, b.clientId, b.clientSecret, t1.refresh_token)).status, 200, 'current successor is revoked');
    assert.notEqual((await refreshWith(gw, b.clientId, b.clientSecret, t0.refresh_token)).status, 200, 'rotated predecessor is revoked');
  } finally { await gw.close(); }
});

const signAccess = (claims, key = 'k'.repeat(32)) => {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${h}.${p}.${crypto.createHmac('sha256', key).update(`${h}.${p}`).digest('base64url')}`;
};
const familyOf = (dir, clientId) => Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'tokens.json'), 'utf8')))
  .find((r) => r.client_id === clientId && r.active !== false)?.family;

test('integration: an expired but correctly signed access token still revokes its family; forged and foreign do not', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const a = await gw.register([chatgptRedirect], 'client_secret_post');
    const t1 = await grantFor(gw, a.clientId, a.clientSecret, chatgptRedirect);
    const fam1 = familyOf(gw.dir, a.clientId);
    const exp = Math.floor(Date.now() / 1000) - 10;
    const claims = { iss: `${origin}/dc2`, aud: resource, sub: 'jacen', client_id: a.clientId, scope: 'mcp', iat: exp - 600, exp, family: fam1 };
    // Forged signature and foreign issuer are no-ops (indistinguishable 200).
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: signAccess(claims, 'x'.repeat(32)) })).status, 200);
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: signAccess({ ...claims, iss: 'https://other.test/dc2' }) })).status, 200);
    assert.equal((await refreshWith(gw, a.clientId, a.clientSecret, t1.refresh_token)).status, 200, 'family still valid after no-op revokes');
    // Expired, correctly signed token revokes the family.
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: signAccess(claims) })).status, 200);
    assert.notEqual((await refreshWith(gw, a.clientId, a.clientSecret, t1.refresh_token)).status, 200, 'family revoked via expired access token');
  } finally { await gw.close(); }
});

test('integration: a legacy owner-only session is adopted by the first family token, then isolated', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const a = await gw.register([chatgptRedirect], 'client_secret_post');
    const nowSec = Math.floor(Date.now() / 1000);
    const legacy = signAccess({ iss: `${origin}/dc2`, aud: resource, sub: 'jacen', client_id: a.clientId, scope: 'mcp', iat: nowSec, exp: nowSec + 600 });
    const r0 = await mcpCall(gw.base, legacy);
    const session = r0.headers.get('mcp-session-id');
    assert.ok(session, 'legacy session created');
    const f1 = await grantFor(gw, a.clientId, a.clientSecret, chatgptRedirect);
    const f2 = await grantFor(gw, a.clientId, a.clientSecret, chatgptRedirect);
    const call = (token) => fetch(`${gw.base}/dc2/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'mcp-session-id': session }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal((await call(f1.access_token)).status, 200, 'legacy session adopted by family 1');
    assert.equal((await call(f2.access_token)).status, 403, 'a second family cannot use the adopted session');
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: f1.refresh_token })).status, 200);
    assert.equal((await call(f1.access_token)).status, 401);
    assert.equal((await call(f2.access_token)).status, 403, 'the adopted session is gone, family 2 unaffected');
    assert.equal((await mcpCall(gw.base, f2.access_token)).status, 200);
  } finally { await gw.close(); }
});

test('integration: legacy records without redirect_uri refresh only through the static allowlist', async () => {
  const first = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' }, { keep: true });
  let dir; let okClient; let mixedClient;
  try {
    dir = first.dir;
    okClient = await first.register([chatgptRedirect], 'client_secret_post');
    mixedClient = await first.register([chatgptRedirect, SIX[0]], 'client_secret_post');
    await grantFor(first, okClient.clientId, okClient.clientSecret, chatgptRedirect);
    await grantFor(first, mixedClient.clientId, mixedClient.clientSecret, chatgptRedirect);
  } finally { await first.close(); }
  // Simulate pre-Patch-2 records: remove redirect_uri from both clients' refresh records.
  const tokensFile = path.join(dir, 'tokens.json');
  const tokens = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
  for (const rec of Object.values(tokens)) delete rec.redirect_uri;
  fs.writeFileSync(tokensFile, JSON.stringify(tokens), { mode: 0o600 });
  const second = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' }, { dir });
  try {
    const legacyTokens = Object.entries(JSON.parse(fs.readFileSync(tokensFile, 'utf8')));
    const okRefresh = legacyTokens.find(([, r]) => r.client_id === okClient.clientId && r.active !== false)[0];
    const mixedRefresh = legacyTokens.find(([, r]) => r.client_id === mixedClient.clientId && r.active !== false)[0];
    const ok1 = await refreshWith(second, okClient.clientId, okClient.clientSecret, okRefresh);
    assert.equal(ok1.status, 200, 'static-allowlist-only legacy client still refreshes');
    assert.notEqual((await ok1.json()).refresh_token, okRefresh, 'legacy refresh still rotates');
    assert.equal((await refreshWith(second, mixedClient.clientId, mixedClient.clientSecret, mixedRefresh)).status, 403, 'a Gemini-shaped registration cannot piggyback on a legacy record');
  } finally { await second.close(); }
});

test('integration: a failed durable revocation returns 503 and claims nothing', async () => {
  const gw = await boot({ DC2_GEMINI_OAUTH_CALLBACKS: '1' });
  try {
    const a = await gw.register([chatgptRedirect], 'client_secret_post');
    const ta = await grantFor(gw, a.clientId, a.clientSecret, chatgptRedirect);
    const denyFile = path.join(gw.dir, 'revoked-families.json');
    // A directory at the target path makes the atomic persist fail.
    fs.mkdirSync(denyFile);
    const refused = await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: ta.refresh_token });
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get('retry-after'), '5');
    // Nothing was claimed: the access token is still usable.
    assert.equal((await mcpCall(gw.base, ta.access_token)).status, 200, 'access remains usable after a failed revoke');
    // Remove the obstruction and retry: now it commits and both token types are denied.
    fs.rmSync(denyFile, { recursive: true, force: true });
    assert.equal((await revoke(gw, { client_id: a.clientId, client_secret: a.clientSecret, token: ta.refresh_token })).status, 200);
    assert.equal((await mcpCall(gw.base, ta.access_token)).status, 401);
    assert.notEqual((await refreshWith(gw, a.clientId, a.clientSecret, ta.refresh_token)).status, 200);
  } finally { await gw.close(); }
});
