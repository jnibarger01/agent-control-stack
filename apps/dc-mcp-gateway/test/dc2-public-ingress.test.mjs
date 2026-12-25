import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { allowedDc2PublicRoute } from '../public-edge-policy.js';
import { createDc2PublicIngress } from '../public-edge-proxy.js';

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (s) => b64u(crypto.createHash('sha256').update(s).digest());
const u = (host, p = '') => ['https', '://', host, p].join('');

// Mirrors Claude's src/core/client-authz.mjs verifyAttestation contract exactly.
function verifyDc2Attestation(token, key, seenJtis) {
  assert.equal(typeof token, 'string');
  const parts = token.split('.');
  assert.equal(parts.length, 2, 'attestation must be payload.sig');
  const expected = crypto.createHmac('sha256', key).update(parts[0]).digest();
  const given = Buffer.from(parts[1], 'base64url');
  assert.equal(given.length, expected.length);
  assert.equal(crypto.timingSafeEqual(given, expected), true, 'HMAC mismatch');
  const p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  assert.ok(typeof p.client_id === 'string' && p.client_id.length > 0);
  assert.ok(typeof p.jti === 'string' && p.jti.length > 0);
  assert.ok(Number.isInteger(p.iat) && Number.isInteger(p.exp));
  assert.ok(p.exp - p.iat <= 60, 'TTL must be <= 60s');
  assert.equal(seenJtis.has(p.jti), false, `replayed jti: ${p.jti}`);
  seenJtis.add(p.jti);
  return p;
}

const ORIGIN = u('cachyos-x8664.tailaa6d41.ts.net');
const dc2Resource = `${ORIGIN}/dc2/mcp`;
const allowDc2 = (method, p, body = '') => allowedDc2PublicRoute(method, p, body, dc2Resource);

test('DC2-only public policy allows only DC2 discovery, OAuth, revoke, consent, and /dc2/mcp', () => {
  for (const p of [
    '/.well-known/oauth-protected-resource/dc2/mcp',
    '/.well-known/oauth-authorization-server/dc2',
    '/dc2/.well-known/oauth-authorization-server',
    '/dc2/.well-known/openid-configuration',
  ]) assert.equal(allowDc2('GET', p), true, `expected allow: ${p}`);

  for (const m of ['GET', 'POST', 'DELETE']) assert.equal(allowDc2(m, '/dc2/mcp'), true);
  for (const m of ['PUT', 'PATCH', 'OPTIONS', 'TRACE', 'CONNECT']) assert.equal(allowDc2(m, '/dc2/mcp'), false);

  const q = '?oauth_lane=dc2&resource=' + encodeURIComponent(dc2Resource);
  for (const [m, p] of [['GET', '/authorize'], ['POST', '/token'], ['POST', '/register'], ['POST', '/revoke']]) {
    assert.equal(allowDc2(m, p + q), true, `expected allow: ${m} ${p}`);
    assert.equal(allowDc2(m, p), false, `missing lane/resource must fail: ${m} ${p}`);
    assert.equal(allowDc2(m, p + '?oauth_lane=jc&resource=' + encodeURIComponent(dc2Resource)), false);
    assert.equal(allowDc2(m, p + '?oauth_lane=dc2&resource=' + encodeURIComponent(`${ORIGIN}/jc/mcp`)), false);
  }
  assert.equal(allowDc2('POST', '/authorize/consent', 'resource=' + encodeURIComponent(dc2Resource)), true);
  assert.equal(allowDc2('POST', '/authorize/consent', 'resource=' + encodeURIComponent(`${ORIGIN}/jc/mcp`)), false);
});

test('DC2 public policy allows the advertised GET /dc2/authorize endpoint', () => {
  const oauthQuery = '?' + new URLSearchParams({
    response_type: 'code',
    client_id: 'client-1',
    redirect_uri: u('chatgpt.com', '/connector_platform_oauth_redirect'),
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
    resource: dc2Resource,
  });
  assert.equal(allowDc2('GET', '/dc2/authorize'), true, 'advertised path without query must be reachable');
  assert.equal(allowDc2('GET', '/dc2/authorize' + oauthQuery), true, 'discovery clients omit oauth_lane');
  assert.equal(allowDc2('GET', '/dc2/authorize?oauth_lane=dc2&resource=' + encodeURIComponent(dc2Resource)), true);
  assert.equal(allowDc2('POST', '/dc2/authorize' + oauthQuery), false);
  assert.equal(allowDc2('GET', '/dc2/authorize?oauth_lane=jc&resource=' + encodeURIComponent(dc2Resource)), false);
  assert.equal(allowDc2('GET', '/dc2/authorize?oauth_lane=dc2&resource=' + encodeURIComponent(`${ORIGIN}/jc/mcp`)), false);
  assert.equal(allowDc2('GET', '/dc2/authorize?oauth_lane=dc2&oauth_lane=jc'), false);
  assert.equal(allowDc2('GET', '/dc2/authorize?resource=' + encodeURIComponent(dc2Resource) + '&resource=' + encodeURIComponent(`${ORIGIN}/jc/mcp`)), false);
});

test('DC2-only public policy denies JC, /mcp, /authority, /jc/ready, /ready, /health, and path traversal', () => {
  for (const p of [
    '/', '/mcp', '/jc/mcp', '/authority', '/jc/ready', '/ready', '/health', '/healthz', '/readyz',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/jc/mcp',
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server/jc',
    '/jc/.well-known/oauth-authorization-server',
    '/jc/.well-known/openid-configuration',
    '/dc2/mcp/', '/dc2//mcp', '/dc2/%6dcp', '/dc2/../jc/mcp', '/dc2\\mcp', '//dc2/mcp',
    '/dc2/mcp#frag', '/dc2/mcp?x=%zz', '/dc2/mcp?x=1%0d%0a',
  ]) {
    assert.equal(allowDc2('GET', p), false, `expected deny GET ${p}`);
    assert.equal(allowDc2('POST', p), false, `expected deny POST ${p}`);
  }
  assert.equal(allowDc2('GET', '/authorize?oauth_lane=dc2&oauth_lane=jc&resource=' + encodeURIComponent(dc2Resource)), false);
});

test('server.js refuses startup when DC2_REQUIRE_ATTESTATION=1 without dedicated >=32-char key (no GATEWAY_EXECUTION_TOKEN fallback)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-attest-fail-'));
  const keyFile = path.join(dir, 'dc2.key');
  fs.writeFileSync(keyFile, 'dc2-key\n', { mode: 0o600 });
  const baseEnv = {
    ...process.env,
    GATEWAY_PORT: '0',
    DATA_DIR: dir,
    PUBLIC_ORIGIN: ORIGIN,
    CONSENT_PASSPHRASE: 'secret',
    SIGNING_KEY: 's'.repeat(48),
    DC2_ENABLED: '1',
    DC2_API_KEY_FILE: keyFile,
    DC2_ALLOWED_REDIRECT_URIS: u('chatgpt.com', '/connector_platform_oauth_redirect'),
    DC2_REQUIRE_ATTESTATION: '1',
  };
  try {
    // 1. Short DC2_ATTESTATION_KEY rejected even when GATEWAY_EXECUTION_TOKEN is set
    const r1 = spawnSync(process.execPath, [new URL('../server.js', import.meta.url).pathname], {
      env: { ...baseEnv, DC2_ATTESTATION_KEY: '', GATEWAY_EXECUTION_TOKEN: 'g'.repeat(48) },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.notEqual(r1.status, 0);
    assert.match(r1.stderr, /DC2_REQUIRE_ATTESTATION/);

    // 2. Identical DC2_ATTESTATION_KEY and GATEWAY_EXECUTION_TOKEN rejected
    const shared = 'z'.repeat(48);
    const r2 = spawnSync(process.execPath, [new URL('../server.js', import.meta.url).pathname], {
      env: { ...baseEnv, DC2_ATTESTATION_KEY: shared, GATEWAY_EXECUTION_TOKEN: shared },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /distinct from GATEWAY_EXECUTION_TOKEN/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E 8011 DC2-only ingress + 8010 OAuth + attestation + anti-spoof + revoke for ChatGPT, Claude, Gemini, Grok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-e2e-'));
  const apiKey = 'dc2-test-api-key-0123456789';
  const apiKeyFile = path.join(dir, 'api-key');
  fs.writeFileSync(apiKeyFile, apiKey + '\n', { mode: 0o600 });
  const attestKey = 'a'.repeat(48);

  const upstreamRequests = [];
  const deletedSessions = [];
  let sidCounter = 0;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-api-key'] !== apiKey) {
        res.writeHead(401).end('bad key');
        return;
      }
      if (req.method === 'DELETE') {
        deletedSessions.push(req.headers['mcp-session-id']);
        res.writeHead(204).end();
        return;
      }
      upstreamRequests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const sid = req.headers['mcp-session-id'] || `sess-${++sidCounter}`;
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sid });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const gwPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const resource = `${ORIGIN}/dc2/mcp`;
  const allowedRedirects = [
    u('chatgpt.com', '/connector_platform_oauth_redirect'),
    u('claude.ai', '/api/mcp/auth_callback'),
    u('grok.com', '/connectors-oauth-exchange-code/'),
  ];

  const gw = spawn(process.execPath, [new URL('../server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(gwPort),
      DATA_DIR: dir,
      PUBLIC_ORIGIN: ORIGIN,
      CONSENT_PASSPHRASE: 'pass-test',
      SIGNING_KEY: 'k'.repeat(48),
      DC2_ENABLED: '1',
      DC2_TEST_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      DC2_API_KEY_FILE: apiKeyFile,
      DC2_ALLOWED_REDIRECT_URIS: allowedRedirects.join(','),
      DC2_GEMINI_OAUTH_CALLBACKS: '1',
      DC2_ATTESTATION_KEY: attestKey,
      DC2_REQUIRE_ATTESTATION: '1',
      EDGE_TEST_MODE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${gwPort}/healthz`);
      if (r.ok) { ready = true; break; }
    } catch {
      // Gateway is still starting.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, 'OAuth gateway did not start');

  const ingress = createDc2PublicIngress({ upstreamPort: gwPort, dc2Resource: resource });
  await new Promise((r) => ingress.listen(0, '127.0.0.1', r));
  const edgeBase = `http://127.0.0.1:${ingress.address().port}`;
  const gwBase = `http://127.0.0.1:${gwPort}`;

  const seenJtis = new Set();

  try {
    // 1. Negative route checks through 8011 ingress
    for (const blocked of ['/authority', '/jc/ready', '/ready', '/health', '/healthz', '/jc/mcp', '/mcp']) {
      const r = await fetch(edgeBase + blocked);
      assert.equal(r.status, 404, `8011 must 404 ${blocked}`);
    }

    // 2. Discovery through 8011 ingress
    const prm = await (await fetch(`${edgeBase}/.well-known/oauth-protected-resource/dc2/mcp`)).json();
    assert.equal(prm.resource, resource);
    const asMeta = await (await fetch(`${edgeBase}/.well-known/oauth-authorization-server/dc2`)).json();
    assert.ok(asMeta.revocation_endpoint.includes('/revoke?oauth_lane=dc2'));
    const oidc = await fetch(`${edgeBase}/dc2/.well-known/openid-configuration`);
    assert.equal(oidc.status, 200);

    // 3. Complete OAuth flow for ChatGPT, Claude, Gemini, Grok
    const clientDefs = [
      { label: 'ChatGPT', redirect: u('chatgpt.com', '/connector_platform_oauth_redirect'), isGemini: false },
      { label: 'Claude', redirect: u('claude.ai', '/api/mcp/auth_callback'), isGemini: false },
      { label: 'Gemini', redirect: u('oauth-redirect.googleusercontent.com', '/r/user_bound_custom-mcp-test123'), isGemini: true },
      { label: 'Grok', redirect: u('grok.com', '/connectors-oauth-exchange-code/'), isGemini: false },
    ];

    for (const c of clientDefs) {
      const regRes = await fetch(`${edgeBase}/register?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: c.label,
          redirect_uris: [c.redirect],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      assert.equal(regRes.status, 201, `${c.label} register failed`);
      const reg = await regRes.json();
      const verifier = b64u(crypto.randomBytes(32));
      const challenge = sha256(verifier);

      const authParams = new URLSearchParams({
        oauth_lane: 'dc2',
        resource,
        response_type: 'code',
        client_id: reg.client_id,
        redirect_uri: c.redirect,
        scope: 'mcp offline_access',
        state: `st-${c.label}`,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const authPage = await fetch(`${edgeBase}/authorize?${authParams}`);
      assert.equal(authPage.status, 200, `${c.label} authorize page failed`);
      const html = await authPage.text();
      assert.match(html, /action="\/authorize\/consent"/, `${c.label} missing consent form`);
      const hiddenFields = Object.fromEntries(
        [...html.matchAll(/<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"/g)].map((m) => [m[1], m[2]])
      );
      assert.equal(hiddenFields.resource, resource, `${c.label} hidden resource mismatch`);

      const consentBody = new URLSearchParams({
        ...hiddenFields,
        passphrase: 'pass-test',
      });
      const consentRes = await fetch(`${edgeBase}/authorize/consent`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: consentBody.toString(),
        redirect: 'manual',
      });
      assert.equal(consentRes.status, 302, `${c.label} consent redirect failed`);
      const loc = new URL(consentRes.headers.get('location'));
      const code = loc.searchParams.get('code');
      assert.ok(code, `${c.label} missing auth code`);

      const tokRes = await fetch(`${edgeBase}/token?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: c.redirect,
          client_id: reg.client_id,
          resource,
        }).toString(),
      });
      assert.equal(tokRes.status, 200, `${c.label} token exchange failed`);
      const tok = await tokRes.json();
      assert.ok(tok.access_token && tok.refresh_token);

      // Audience isolation: DC2 token must be rejected on /mcp (direct to 8010)
      const wrongAud = await fetch(`${gwBase}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(wrongAud.status, 401, `${c.label} DC2 token must not work on /mcp`);

      // Call /dc2/mcp with spoofed x-dc-* headers + verify audience/session/payload binding
      const body1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_host_info', arguments: {} } });
      const call1 = await fetch(`${edgeBase}/dc2/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tok.access_token}`,
          'content-type': 'application/json',
          'x-dc-agent': 'spoofed-root',
          'x-dc-client': 'spoofed-client',
          'x-dc-attestation': 'forged.token',
          'x-dc-role': 'admin',
        },
        body: body1,
      });
      assert.equal(call1.status, 200, `${c.label} call 1 failed`);
      const sid = call1.headers.get('mcp-session-id');
      assert.ok(sid);
      const req1 = upstreamRequests[upstreamRequests.length - 1];
      assert.equal(req1.headers['x-dc-client'], reg.client_id);
      assert.equal(req1.headers['x-dc-agent'], 'jacen');
      assert.equal(req1.headers['x-dc-role'], undefined, 'arbitrary x-dc-* header must be stripped');
      assert.equal(req1.headers['authorization'], undefined, 'bearer must never leak upstream');
      const att1 = verifyDc2Attestation(req1.headers['x-dc-attestation'], attestKey, seenJtis);
      assert.equal(att1.client_id, reg.client_id);
      assert.equal(att1.aud, resource);
      assert.equal(att1.session_id, null);
      assert.equal(att1.method, 'POST');
      assert.equal(att1.body_sha256, crypto.createHash('sha256').update(body1).digest('hex'));

      // Concurrent requests + legitimate retry on same session each get unique jti and session binding
      const body2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_host_info', arguments: {} } });
      const beforeConcurrent = upstreamRequests.length;
      const [c2a, c2b, c2retry] = await Promise.all([
        fetch(`${edgeBase}/dc2/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', 'mcp-session-id': sid },
          body: body2,
        }),
        fetch(`${edgeBase}/dc2/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', 'mcp-session-id': sid },
          body: body2,
        }),
        fetch(`${edgeBase}/dc2/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', 'mcp-session-id': sid },
          body: body2,
        }),
      ]);
      assert.equal(c2a.status, 200);
      assert.equal(c2b.status, 200);
      assert.equal(c2retry.status, 200);
      const batchReqs = upstreamRequests.slice(beforeConcurrent);
      assert.equal(batchReqs.length, 3);
      for (const r of batchReqs) {
        const att = verifyDc2Attestation(r.headers['x-dc-attestation'], attestKey, seenJtis);
        assert.equal(att.client_id, reg.client_id);
        assert.equal(att.aud, resource);
        assert.equal(att.session_id, sid);
        assert.equal(att.body_sha256, crypto.createHash('sha256').update(body2).digest('hex'));
      }

      // Batched tools/call must fail closed
      const batch = await fetch(`${edgeBase}/dc2/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', 'mcp-session-id': sid },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_host_info', arguments: {} } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_host_info', arguments: {} } },
        ]),
      });
      assert.equal(batch.status, 400, `${c.label} batched tools/call must fail closed`);

      // Refresh token rotation
      const refRes = await fetch(`${edgeBase}/token?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok.refresh_token,
          client_id: reg.client_id,
          resource,
        }).toString(),
      });
      assert.equal(refRes.status, 200, `${c.label} refresh failed`);
      const refTok = await refRes.json();
      assert.ok(refTok.access_token);
      if (!c.isGemini) {
        assert.notEqual(refTok.refresh_token, tok.refresh_token, `${c.label} refresh must rotate`);
        const replayRef = await fetch(`${edgeBase}/token?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: tok.refresh_token,
            client_id: reg.client_id,
            resource,
          }).toString(),
        });
        assert.equal(replayRef.status, 400, `${c.label} old refresh token replay must fail`);
      }

      // Revoke via 8011
      const revRes = await fetch(`${edgeBase}/revoke?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: reg.client_id,
          token: refTok.refresh_token,
        }).toString(),
      });
      assert.equal(revRes.status, 200, `${c.label} revoke failed`);

      const afterRevCall = await fetch(`${edgeBase}/dc2/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${refTok.access_token}`, 'content-type': 'application/json', 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      });
      assert.equal(afterRevCall.status, 401, `${c.label} access token must fail after revoke`);

      const afterRevRef = await fetch(`${edgeBase}/token?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refTok.refresh_token,
          client_id: reg.client_id,
          resource,
        }).toString(),
      });
      assert.equal(afterRevRef.status, 400, `${c.label} refresh token must fail after revoke`);
    }
    assert.ok(deletedSessions.length >= 4, 'upstream DELETE cleanup should be triggered on revoke');
  } finally {
    gw.kill('SIGKILL');
    await new Promise((r) => ingress.close(r));
    await new Promise((r) => upstream.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E public ingress follows advertised authorization_endpoint /dc2/authorize', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-authorize-ingress-'));
  const apiKeyFile = path.join(dir, 'api-key');
  fs.writeFileSync(apiKeyFile, 'dc2-test-api-key-0123456789\n', { mode: 0o600 });
  const redirect = u('chatgpt.com', '/connector_platform_oauth_redirect');

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const gwPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const gw = spawn(process.execPath, [new URL('../server.js', import.meta.url).pathname], {
    env: {
      PATH: process.env.PATH,
      GATEWAY_PORT: String(gwPort),
      DATA_DIR: dir,
      PUBLIC_ORIGIN: ORIGIN,
      CONSENT_PASSPHRASE: 'pass-test',
      SIGNING_KEY: 'k'.repeat(48),
      DC2_ENABLED: '1',
      DC2_API_KEY_FILE: apiKeyFile,
      DC2_ALLOWED_REDIRECT_URIS: redirect,
      DC2_ATTESTATION_KEY: 'a'.repeat(48),
      EDGE_TEST_MODE: '1',
      DC2_TEST_UPSTREAM: 'http://127.0.0.1:9',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${gwPort}/healthz`);
      if (r.ok) { ready = true; break; }
    } catch {
      // Gateway is still starting.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, 'OAuth gateway did not start');

  const ingress = createDc2PublicIngress({ upstreamPort: gwPort, dc2Resource });
  await new Promise((r) => ingress.listen(0, '127.0.0.1', r));
  const edgeBase = `http://127.0.0.1:${ingress.address().port}`;

  try {
    const asMeta = await (await fetch(`${edgeBase}/.well-known/oauth-authorization-server/dc2`)).json();
    const advertised = new URL(asMeta.authorization_endpoint);
    assert.equal(advertised.pathname, '/dc2/authorize');

    const registered = await fetch(`${edgeBase}/register?oauth_lane=dc2&resource=${encodeURIComponent(dc2Resource)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'discovery-client',
        redirect_uris: [redirect],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(registered.status, 201);
    const { client_id: clientId } = await registered.json();
    const challenge = sha256(b64u(crypto.randomBytes(32)));
    advertised.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      scope: 'mcp offline_access',
      state: 'st-advertised',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: dc2Resource,
    }).toString();

    const authPage = await fetch(`${edgeBase}${advertised.pathname}${advertised.search}`);
    assert.equal(authPage.status, 200, 'advertised /dc2/authorize must pass public ingress');
    assert.match(await authPage.text(), /action="\/authorize\/consent"/);
  } finally {
    gw.kill('SIGKILL');
    await new Promise((r) => ingress.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
