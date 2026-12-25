import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createDc2PublicIngress } from '../public-edge-proxy.js';

const CLAUDE_WT = '/home/jacen/projects/.worktrees/dc2-native-authz-20261213';
const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (s) => b64u(crypto.createHash('sha256').update(s).digest());
const u = (host, p = '') => ['https', '://', host, p].join('');

test('real interop: 8011 ingress -> 8010 OAuth gateway -> Claude client-authz.mjs & caller-context.mjs', async (t) => {
  const authzPath = path.join(CLAUDE_WT, 'src/core/client-authz.mjs');
  const callerPath = path.join(CLAUDE_WT, 'src/core/caller-context.mjs');
  if (!fs.existsSync(authzPath) || !fs.existsSync(callerPath)) {
    t.skip('Claude native-authz worktree not present');
    return;
  }

  const {
    AuthzError,
    parseClientPolicy,
    authorizeCaller,
    createFileJtiStore,
  } = await import(pathToFileURL(authzPath).href);
  const { callerFromAttestation, runAsCaller, currentCaller } = await import(pathToFileURL(callerPath).href);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc2-interop-'));
  const jtiDir = path.join(dir, 'jtis');
  fs.mkdirSync(jtiDir, { mode: 0o700 });
  const apiKey = 'dc2-interop-api-key-1234567890';
  const apiKeyFile = path.join(dir, 'api-key');
  fs.writeFileSync(apiKeyFile, apiKey + '\n', { mode: 0o600 });

  const attestKey = crypto.randomBytes(32).toString('hex'); // 64 chars
  const attestKeyFile = path.join(dir, 'dc2-attestation.key');
  fs.writeFileSync(attestKeyFile, attestKey + '\n', { mode: 0o600 });

  const jtiStore = createFileJtiStore(jtiDir);
  let policy = parseClientPolicy({ clients: {} });
  const capturedAttestations = [];

  // Mock DC2 native HTTP receiver executing Claude's real verification + authorization pipeline
  const dc2Upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-api-key'] !== apiKey) {
        res.writeHead(401).end(JSON.stringify({ error: 'bad_api_key' }));
        return;
      }
      const token = req.headers['x-dc-attestation'];
      capturedAttestations.push(token);
      try {
        const caller = callerFromAttestation(token, { key: attestKey, jtiStore });
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const toolName = body?.params?.name ?? 'read_file';
        const outcome = runAsCaller(caller, () => {
          const bound = currentCaller();
          assert.equal(bound.kind, 'remote');
          assert.equal(bound.client_id, caller.client_id);
          return authorizeCaller(policy, bound, toolName);
        });
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'interop-sess-1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { granted: outcome } }));
      } catch (err) {
        const code = err instanceof AuthzError ? err.code : 'UNKNOWN';
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: code, message: err.message }));
      }
    });
  });
  await new Promise((r) => dc2Upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = dc2Upstream.address().port;

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const gwPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const origin = u('cachyos-x8664.tailaa6d41.ts.net');
  const resource = `${origin}/dc2/mcp`;
  const claudeRedirect = u('claude.ai', '/api/mcp/auth_callback');
  const grokRedirect = u('grok.com', '/connectors-oauth-exchange-code/');

  const gw = spawn(process.execPath, [new URL('../server.js', import.meta.url).pathname], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(gwPort),
      DATA_DIR: dir,
      PUBLIC_ORIGIN: origin,
      CONSENT_PASSPHRASE: 'interop-pass',
      SIGNING_KEY: 's'.repeat(48),
      DC2_ENABLED: '1',
      DC2_TEST_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      DC2_API_KEY_FILE: apiKeyFile,
      DC2_ALLOWED_REDIRECT_URIS: `${claudeRedirect},${grokRedirect}`,
      DC2_ATTESTATION_KEY_FILE: attestKeyFile,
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
  assert.equal(ready, true, 'gateway did not start');

  const ingress = createDc2PublicIngress({ upstreamPort: gwPort, dc2Resource: resource });
  await new Promise((r) => ingress.listen(0, '127.0.0.1', r));
  const edgeBase = `http://127.0.0.1:${ingress.address().port}`;

  async function oauthFlow(label, redirect) {
    const reg = await (await fetch(`${edgeBase}/register?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: label,
        redirect_uris: [redirect],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    })).json();
    const verifier = b64u(crypto.randomBytes(32));
    const challenge = sha256(verifier);
    const authPage = await fetch(`${edgeBase}/authorize?${new URLSearchParams({
      oauth_lane: 'dc2', resource, response_type: 'code', client_id: reg.client_id,
      redirect_uri: redirect, scope: 'mcp offline_access', state: label,
      code_challenge: challenge, code_challenge_method: 'S256',
    })}`);
    const html = await authPage.text();
    const hidden = Object.fromEntries(
      [...html.matchAll(/<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"/g)].map((m) => [m[1], m[2]])
    );
    const consent = await fetch(`${edgeBase}/authorize/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...hidden, passphrase: 'interop-pass' }).toString(),
      redirect: 'manual',
    });
    const code = new URL(consent.headers.get('location')).searchParams.get('code');
    const tok = await (await fetch(`${edgeBase}/token?oauth_lane=dc2&resource=${encodeURIComponent(resource)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, code_verifier: verifier,
        redirect_uri: redirect, client_id: reg.client_id, resource,
      }).toString(),
    })).json();
    return { clientId: reg.client_id, accessToken: tok.access_token };
  }

  try {
    const trusted = await oauthFlow('Claude', claudeRedirect);
    const restricted = await oauthFlow('Grok', grokRedirect);

    // Policy grants trusted client full tools, restricted client read_file only
    policy = parseClientPolicy({
      clients: {
        [trusted.clientId]: { tier: 'trusted', roots: ['/home/jacen'] },
        [restricted.clientId]: { tier: 'restricted', tools: ['read_file'], roots: ['/home/jacen/projects'] },
      },
    });

    // 1. Trusted client succeeds on run_command through 8011 -> 8010 -> Claude's verifier
    const r1 = await fetch(`${edgeBase}/dc2/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${trusted.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_command', arguments: {} } }),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.result.granted.client_id, trusted.clientId);
    assert.equal(j1.result.granted.tier, 'trusted');

    // 2. Restricted client allowed on read_file, denied on run_command (even if caller spoofs trusted client header)
    const r2 = await fetch(`${edgeBase}/dc2/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${restricted.accessToken}`,
        'content-type': 'application/json',
        'x-dc-client': trusted.clientId,
        'x-dc-attestation': capturedAttestations[0],
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: {} } }),
    });
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).result.granted.client_id, restricted.clientId);

    const r3 = await fetch(`${edgeBase}/dc2/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${restricted.accessToken}`,
        'content-type': 'application/json',
        'x-dc-client': trusted.clientId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_command', arguments: {} } }),
    });
    assert.equal(r3.status, 403);
    assert.equal((await r3.json()).error, 'TOOL_NOT_PERMITTED');

    // 3. Direct replay of a captured attestation against Claude's file-backed JTI store MUST fail
    const replayed = await fetch(`http://127.0.0.1:${upstreamPort}/mcp`, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'x-dc-attestation': capturedAttestations[0],
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_file', arguments: {} } }),
    });
    assert.equal(replayed.status, 403);
    assert.equal((await replayed.json()).error, 'ATTESTATION_REPLAY');

    // 4. Concurrent legitimate calls from the same client all succeed with distinct file-claimed JTIs
    const concurrent = await Promise.all([1, 2, 3, 4, 5].map((id) =>
      fetch(`${edgeBase}/dc2/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${trusted.accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10 + id, method: 'tools/call', params: { name: 'run_command', arguments: {} } }),
      })
    ));
    for (const resp of concurrent) assert.equal(resp.status, 200);
  } finally {
    gw.kill('SIGKILL');
    await new Promise((r) => ingress.close(r));
    await new Promise((r) => dc2Upstream.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
