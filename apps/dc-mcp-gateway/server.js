#!/usr/bin/env node
/**
 * desktop-commander-mcp-gateway
 *
 * Single-purpose production edge for the Desktop Commander MCP server:
 *   - OAuth 2.1 authorization server (PKCE S256, DCR + CIMD, RFC 8707 resource binding)
 *   - OAuth 2.0 Protected Resource Metadata (RFC 9728) + AS metadata (RFC 8414)
 *   - Authenticating reverse proxy:  /mcp  ->  http://127.0.0.1:8002/mcp
 *
 * Zero runtime dependencies (node:http / node:crypto only). Fails closed.
 * Never logs bearer tokens, codes, or MCP tool arguments.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveJson } from './atomic-json.js';
import { fetchClientMetadata, isAllowedRedirectUri, matchesRegisteredLoopback } from './cimd-guard.js';
import { geminiCallbackAllowed } from './gemini-callbacks.js';
import { ClientInfoCache, createClientObserver, extractClientInfo } from './client-attribution.js';
import { localRoutingFromEnv, stripAuthorityMeta } from './jc-routing.js';
import { managedModeFromEnv, jcModeFromEnv, identityAttribution, capabilityTransport, acsPost, isToolsCall, dcRuntimeIdentityFromState, issueRuntimeBootstrap, completeRuntimeBootstrap, injectRuntimeBootstrap } from './managed.js';
import { enableAcsTiming } from './acs-timing.js';
import { dcBridgeReady, jcBridgeReady } from './readiness.js';
import { REPORTABLE_REFRESH_FAILURES, bearerChallenge, bearerRejectionStatus, classifyBearer, createAuthEventReporter, equalSecrets, resolveRefresh } from './auth-health.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Configuration (from protected env file; no secrets inline)
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.GATEWAY_PORT || '8010', 10);
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN || ''; // e.g. https://jacen-ubuntu.tailaa6d41.ts.net
const RESOURCE = process.env.RESOURCE || `${PUBLIC_ORIGIN}/mcp`;
const ISSUER = process.env.ISSUER || PUBLIC_ORIGIN;
const UPSTREAM = process.env.UPSTREAM || 'http://127.0.0.1:8002';
// Jace Commander lane (/jc/mcp): its own OAuth audience and its own bridge.
const JC_RESOURCE = process.env.JC_RESOURCE || `${PUBLIC_ORIGIN}/jc/mcp`;
const JC_ISSUER = process.env.JC_ISSUER || `${PUBLIC_ORIGIN}/jc`;
const JC_UPSTREAM = process.env.JC_UPSTREAM || 'http://127.0.0.1:8003';
const DC2_ENABLED = process.env.DC2_ENABLED === '1';
const DC2_RESOURCE = `${PUBLIC_ORIGIN}/dc2/mcp`;
const DC2_ISSUER = `${PUBLIC_ORIGIN}/dc2`;
const DC2_UPSTREAM = process.env.EDGE_TEST_MODE === '1' && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.DC2_TEST_UPSTREAM || '')
  ? process.env.DC2_TEST_UPSTREAM : 'http://127.0.0.1:8026';
const DC2_API_KEY_FILE = process.env.DC2_API_KEY_FILE || '';
const DC2_ALLOWED_REDIRECT_URIS = new Set((process.env.DC2_ALLOWED_REDIRECT_URIS || '').split(',').map((s) => s.trim()).filter(Boolean));
const DC2_ALLOWED_CLIENT_IDS = new Set((process.env.DC2_ALLOWED_CLIENT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
// Opt-in: accept Gemini's shared redirect host on the DC2 lane (see gemini-callbacks.js).
const DC2_GEMINI_OAUTH_CALLBACKS = process.env.DC2_GEMINI_OAUTH_CALLBACKS === '1';
const isGeminiCallback = (uri) => geminiCallbackAllowed(uri, { enabled: DC2_GEMINI_OAUTH_CALLBACKS });
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CONSENT_PASSPHRASE = process.env.CONSENT_PASSPHRASE || '';
const SIGNING_KEY = process.env.SIGNING_KEY || ''; // hex
const GATEWAY_EXECUTION_TOKEN = process.env.GATEWAY_EXECUTION_TOKEN || ''; // optional; enables executor identity attestation on legacy/JC lanes
const DC2_ATTESTATION_KEY_FILE = process.env.DC2_ATTESTATION_KEY_FILE || '';
const DC2_ATTESTATION_KEY_ENV = process.env.DC2_ATTESTATION_KEY || '';
const DC2_REQUIRE_ATTESTATION = process.env.DC2_REQUIRE_ATTESTATION === '1';

function loadDc2AttestationKey() {
  if (DC2_ATTESTATION_KEY_FILE) {
    const stat = fs.statSync(DC2_ATTESTATION_KEY_FILE);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error('DC2_ATTESTATION_KEY_FILE must be a private regular file (mode 0600)');
    }
    const key = fs.readFileSync(DC2_ATTESTATION_KEY_FILE, 'utf8').trim();
    if (key.length < 32 || key.includes('\n')) {
      throw new Error('DC2_ATTESTATION_KEY_FILE must contain a single-line key of at least 32 characters');
    }
    return key;
  }
  return DC2_ATTESTATION_KEY_ENV;
}
let DC2_ATTESTATION_KEY = '';
try {
  DC2_ATTESTATION_KEY = loadDc2AttestationKey();
} catch (err) {
  console.error(`gateway: ${err.message}`);
  process.exit(1);
}
// Token lifetimes are fixed in production. The override exists only for disposable compatibility labs and is honoured
// only with EDGE_TEST_MODE=1; it is announced loudly at startup so it can never be on by accident.
const EDGE_TEST_MODE = process.env.EDGE_TEST_MODE === '1';
const testTtl = (name, fallback) => {
  const v = Number.parseInt(process.env[name] || '', 10);
  return EDGE_TEST_MODE && Number.isFinite(v) && v > 0 ? Math.min(v, 86_400) : fallback; // lab only, capped at one day
};
const ACCESS_TTL_S = testTtl('EDGE_TEST_ACCESS_TTL_S', 3600);
const REFRESH_TTL_S = testTtl('EDGE_TEST_REFRESH_TTL_S', 30 * 24 * 3600);
if (EDGE_TEST_MODE) console.warn(`gateway: EDGE_TEST_MODE=1 (access ttl ${ACCESS_TTL_S}s, refresh ttl ${REFRESH_TTL_S}s). NOT FOR PRODUCTION.`);
const CODE_TTL_S = 300;
const MAX_BODY = 2 * 1024 * 1024; // 2 MB
const rawInitializeAcsTimeout = Number.parseInt(process.env.MCP_INITIALIZE_ACS_TIMEOUT_MS || "400", 10);
const MCP_INITIALIZE_ACS_TIMEOUT_MS = Number.isFinite(rawInitializeAcsTimeout)
  ? Math.max(100, Math.min(rawInitializeAcsTimeout, 750))
  : 400;
const rawInitializeUpstreamTimeout = Number.parseInt(process.env.MCP_INITIALIZE_UPSTREAM_TIMEOUT_MS || "1200", 10);
const MCP_INITIALIZE_UPSTREAM_TIMEOUT_MS = Number.isFinite(rawInitializeUpstreamTimeout)
  ? Math.max(250, Math.min(rawInitializeUpstreamTimeout, 1900))
  : 1200;

for (const [k, v] of Object.entries({ PUBLIC_ORIGIN, CONSENT_PASSPHRASE, SIGNING_KEY })) {
  if (!v) { console.error(`gateway: missing required env ${k}; refusing to start`); process.exit(1); }
}
if (DC2_ENABLED && (!DC2_API_KEY_FILE || DC2_ALLOWED_REDIRECT_URIS.size === 0 ||
  [...DC2_ALLOWED_REDIRECT_URIS].some((uri) => !isAllowedRedirectUri(uri) || uri.includes('*')))) {
  console.error('gateway: DC2 requires an API key file and exact approved redirect URIs'); process.exit(1);
}
if (DC2_ENABLED && [RESOURCE, JC_RESOURCE].includes(DC2_RESOURCE)) {
  console.error('gateway: DC2 resource overlaps an existing lane'); process.exit(1);
}
if (DC2_ENABLED && DC2_ATTESTATION_KEY && GATEWAY_EXECUTION_TOKEN && DC2_ATTESTATION_KEY === GATEWAY_EXECUTION_TOKEN) {
  console.error('gateway: DC2_ATTESTATION_KEY must be dedicated and distinct from GATEWAY_EXECUTION_TOKEN'); process.exit(1);
}
if (DC2_ENABLED && DC2_REQUIRE_ATTESTATION && DC2_ATTESTATION_KEY.length < 32) {
  console.error('gateway: DC2_REQUIRE_ATTESTATION=1 requires dedicated DC2_ATTESTATION_KEY or DC2_ATTESTATION_KEY_FILE (>= 32 chars; no fallback to GATEWAY_EXECUTION_TOKEN)'); process.exit(1);
}
const NATIVE_RUNTIME_BOOTSTRAP = process.env.ACS_NATIVE_RUNTIME_BOOTSTRAP === '1';
if (NATIVE_RUNTIME_BOOTSTRAP) enableAcsTiming(); // #375 diagnostics: event-loop delay baseline
let MANAGED = { enabled: false };
try {
  MANAGED = managedModeFromEnv();
  if (MANAGED.enabled) console.log('gateway: ACS MANAGED MODE enabled (capabilities issued by ACS only; no standalone fallback)');
} catch (e) {
  console.error(`gateway: ${e.message}`);
  process.exit(1);
}
let JC = { enabled: false };
try {
  JC = jcModeFromEnv();
  // Equal resources would make /mcp and /jc/mcp accept each other's tokens.
  if (JC.enabled && JC_RESOURCE === RESOURCE) throw new Error('JC_RESOURCE must differ from RESOURCE; refusing to start');
  if (JC.enabled && JC_ISSUER === ISSUER) throw new Error('JC_ISSUER must differ from ISSUER; refusing to start');
  if (JC.enabled) console.log(`gateway: Jace Commander lane enabled at /jc/mcp (resource=${JC_RESOURCE}; ACS-managed only)`);
} catch (e) {
  console.error(`gateway: ${e.message}`);
  process.exit(1);
}
// ADR 0026: with JC_PRESET=local the edge skips ACS capability ISSUANCE for tools whose
// effective authorizer is `local` (the JC server enforces them). Authentication is unchanged.
const JC_LOCAL = localRoutingFromEnv();
if (JC_LOCAL.error) console.error(`gateway: jc local routing: ${JC_LOCAL.error}`);
// RFC 8707: each OAuth surface is bound to exactly one protected resource.
// The JC issuer advertises root physical endpoints with an explicit lane hint
// so hosted clients do not need path-specific DCR support.
if (!GATEWAY_EXECUTION_TOKEN) console.log('gateway: GATEWAY_EXECUTION_TOKEN not set; executor identity attestation disabled (log-once)');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const META = {
  resource: RESOURCE,
  authorization_servers: [ISSUER],
  scopes_supported: ['mcp'],
};
const JC_META = {
  resource: JC_RESOURCE,
  authorization_servers: [JC_ISSUER],
  scopes_supported: ['mcp'],
};
const DC2_META = { resource: DC2_RESOURCE, authorization_servers: [DC2_ISSUER], scopes_supported: ['mcp', 'offline_access'] };

const DC_OAUTH_LANE = Object.freeze({
  name: 'dc', issuer: ISSUER, resource: RESOURCE, consentPath: '/authorize/consent',
});
const JC_OAUTH_LANE = Object.freeze({
  name: 'jc', issuer: JC_ISSUER, resource: JC_RESOURCE, consentPath: '/authorize/consent',
});
const DC2_OAUTH_LANE = Object.freeze({ name: 'dc2', issuer: DC2_ISSUER, resource: DC2_RESOURCE, consentPath: '/authorize/consent' });

const oauthEndpoint = (pathname, lane) => {
  const u = new URL(pathname, ISSUER);
  if (lane.name !== 'dc') {
    u.searchParams.set('oauth_lane', lane.name);
    u.searchParams.set('resource', lane.resource);
  }
  return u.toString();
};

const oauthMeta = (lane) => ({
  issuer: lane.issuer,
  authorization_endpoint: lane.name === 'dc2' ? new URL('/dc2/authorize', ISSUER).toString() : oauthEndpoint('/authorize', lane),
  token_endpoint: oauthEndpoint('/token', lane),
  registration_endpoint: oauthEndpoint('/register', lane),
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
  scopes_supported: lane.name === 'dc2' ? ['mcp', 'offline_access'] : ['mcp'],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
  resource: lane.resource,
  service_documentation: `${PUBLIC_ORIGIN}/`,
  // Only the DC2 lane implements revocation; other lanes must not advertise it.
  ...(lane.name === 'dc2' ? { revocation_endpoint: oauthEndpoint('/revoke', lane), revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post'] } : {}),
});
const AS_META = () => oauthMeta(DC_OAUTH_LANE);
const JC_AS_META = () => oauthMeta(JC_OAUTH_LANE);
const DC2_AS_META = () => oauthMeta(DC2_OAUTH_LANE);

function laneForGrant(grant) {
  if (!grant) return null;
  if (grant.resource === RESOURCE && grant.issuer === ISSUER) return DC_OAUTH_LANE;
  if (grant.resource === JC_RESOURCE && grant.issuer === JC_ISSUER) return JC_OAUTH_LANE;
  if (DC2_ENABLED && grant.resource === DC2_RESOURCE && grant.issuer === DC2_ISSUER) return DC2_OAUTH_LANE;
  return null;
}

function laneForClientResource(client, resource) {
  if (DC2_ENABLED && resource === DC2_RESOURCE) return DC2_OAUTH_LANE;
  if (resource === JC_RESOURCE) return JC_OAUTH_LANE;
  if (resource === RESOURCE) return DC_OAUTH_LANE;
  if (resource) return null;
  return client?.oauth_lane === 'jc' ? JC_OAUTH_LANE : client?.oauth_lane === 'dc2' && DC2_ENABLED ? DC2_OAUTH_LANE : DC_OAUTH_LANE;
}
function dc2ClientAllowed(clientId, client, redirectUri) {
  // The exact DC2 allowlist is unchanged. The Gemini policy, when enabled, additionally accepts a
  // Gemini-shaped URI ONLY when this client registered that exact URI -- no project substitution.
  const approvedUri = DC2_ALLOWED_REDIRECT_URIS.has(redirectUri) ||
    (isGeminiCallback(redirectUri) && Boolean(client?.redirect_uris?.includes(redirectUri)));
  return approvedUri && (DC2_ALLOWED_CLIENT_IDS.has(clientId) || client?.oauth_lane === 'dc2');
}

// ---------------------------------------------------------------------------
// Persistence: registered clients + refresh tokens (rotated). 0600 files.
// ---------------------------------------------------------------------------
const clientsFile = path.join(DATA_DIR, 'clients.json');
const tokensFile = path.join(DATA_DIR, 'tokens.json');
const loadJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const clients = loadJson(clientsFile, {});   // client_id -> {redirect_uris, scope, token_endpoint_auth_method, client_secret?}
const refreshTokens = loadJson(tokensFile, {}); // jti -> {client_id, exp, active, family, redirect_uri}
// Families revoked through /revoke. Durable, so a restart keeps rejecting their tokens.
const revokedFamiliesFile = path.join(DATA_DIR, 'revoked-families.json');
function loadRevokedFamilies(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    console.error('gateway: revoked-families.json is unreadable; refusing to start');
    process.exit(1);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error('gateway: revoked-families.json is malformed; refusing to start');
    process.exit(1);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('gateway: revoked-families.json is malformed; refusing to start');
    process.exit(1);
  }
  return parsed;
}
const revokedFamilies = loadRevokedFamilies(revokedFamiliesFile); // family -> {revoked_at, client_id}
const cimdCache = new Map();                  // client_id URL -> metadata doc

// ---------------------------------------------------------------------------
// JWT (HS256) helpers
// ---------------------------------------------------------------------------
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const signJwt = (payload) => {
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', SIGNING_KEY).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
};
const randId = () => crypto.randomBytes(24).toString('base64url');

// ---- Client attribution (visibility only; never authority) ----
// clientInfo from a client's `initialize` is cached so its later tools/call can carry it to ACS, and each
// verified client connection is reported to ACS so Mission Control can show who is on the lane.
const clientInfoCache = new ClientInfoCache();
const observers = new Map();
function observerFor(lane, managed) {
  if (!managed || !managed.enabled) return null;
  let observer = observers.get(lane);
  if (!observer) {
    const reporting = { ...managed, timeoutMs: Math.min(managed.timeoutMs || 1500, 1500) };
    observer = createClientObserver({
      post: (route, payload) => acsPost(reporting, route, payload),
      onError: (error) => console.warn(`gateway: client observation (${lane}) failed: ${error && error.message ? error.message : 'error'}`),
    });
    observers.set(lane, observer);
  }
  return observer;
}
/**
 * Record what this request tells us about the caller and return the claims to forward on a tools/call.
 * Fire-and-forget: it can never delay, alter or fail the request.
 */
function noteClient(lane, managed, auth, req, parsed) {
  try {
    const identity = identityAttribution(auth);
    if (!identity || !identity.clientId || !identity.subject) return undefined;
    const key = `${lane}|${identity.clientId}|${identity.subject}`;
    const method = parsed && !Array.isArray(parsed) && typeof parsed.method === 'string' ? parsed.method : '';
    if (method === 'initialize') clientInfoCache.set(key, extractClientInfo(parsed));
    const info = clientInfoCache.get(key);
    const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;
    const claims = { ...(info || {}), ...(ua ? { userAgent: ua } : {}) };
    const observer = observerFor(lane, managed);
    if (observer && req.method === 'POST') void observer.observe({ lane, identity, method, claims });
    return claims;
  } catch {
    return undefined;
  }
}
const now = () => Math.floor(Date.now() / 1000);

// Per-request identity attestation for the executor (bridge): base64url(JSON
// payload) + '.' + HMAC-SHA256(GATEWAY_EXECUTION_TOKEN, base64url-part).
// Short-lived (60s), minted fresh on every authorized /mcp request.
function mintAttestation(payload, key = GATEWAY_EXECUTION_TOKEN) {
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
  return `${body}.${sig}`;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
};

function send(res, status, body, headers = {}) {
  const h = { ...SECURITY_HEADERS, ...headers };
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    h['Content-Length'] = Buffer.byteLength(body);
    res.writeHead(status, h); res.end(body);
  } else {
    const b = JSON.stringify(body);
    h['Content-Type'] = 'application/json; charset=utf-8';
    h['Content-Length'] = Buffer.byteLength(b);
    res.writeHead(status, h); res.end(b);
  }
}
const redirect = (res, url) => send(res, 302, '', { Location: url });
const jsonError = (res, status, code, desc, extraHeaders = {}) =>
  send(res, status, { error: code, error_description: desc }, extraHeaders);

const MANAGED_TOOL_ERRORS = Object.freeze({
  denied: Object.freeze({ code: -32001, kind: 'managed_authorization_denied', retryable: false }),
  required: Object.freeze({ code: -32002, kind: 'managed_authorization_required', retryable: true }),
  unavailable: Object.freeze({ code: -32003, kind: 'managed_authorization_unavailable', retryable: true }),
});

function managedToolErrorResponse(parsed, failure) {
  const acsCode = failure && typeof failure.acsCode === 'string' ? failure.acsCode : 'managed_fail_closed';
  const acsDecision = failure && typeof failure.acsDecision === 'string' ? failure.acsDecision : null;
  // ACS `decision` is authoritative per docs/protocol/dc-authorization-arguments.md:
  // a deny stays a denial (-32001) even if the body carries a conflicting code,
  // and a stray 'require_approval' code without a require_approval decision is
  // malformed (-32003), not an approval challenge.
  const shape = acsDecision === 'require_approval'
    ? MANAGED_TOOL_ERRORS.required
    : acsDecision === 'deny'
      ? MANAGED_TOOL_ERRORS.denied
      : MANAGED_TOOL_ERRORS.unavailable;
  const details = {
    kind: shape.kind,
    acsCode,
    retryable: shape.retryable,
  };
  const sources = [failure?.acsDetails, failure?.acsApproval];
  for (const key of ['reason', 'detail', 'workItemId', 'actionHash', 'approvalInstructions']) {
    for (const source of sources) {
      if (source && typeof source[key] === 'string') {
        details[key] = source[key];
        break;
      }
    }
  }
  const message = shape === MANAGED_TOOL_ERRORS.required
    ? details.workItemId
      ? `ACS approval required: work item ${details.workItemId}. Approve it in ACS, then retry the identical call.`
      : 'ACS approval required. Approve the work item in ACS, then retry the identical call.'
    : shape === MANAGED_TOOL_ERRORS.denied
      ? details.reason
        ? `ACS denied this tool call: ${details.reason}`
        : 'ACS denied this tool call.'
      : 'ACS authorization unavailable; retry after ACS recovers.';
  const id = parsed && Object.prototype.hasOwnProperty.call(parsed, 'id') ? parsed.id : null;
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: shape.code,
      message,
      data: details,
    },
  };
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Never log query strings (codes/state/passphrases) or tokens.
function log(method, path, status, note = '') {
  console.log(`${new Date().toISOString()} ${method} ${path} -> ${status}${note ? ' ' + note : ''}`);
}

// ---------------------------------------------------------------------------
// CIMD: fetch + validate a client's metadata document
// ---------------------------------------------------------------------------
async function resolveClient(clientId) {
  if (clients[clientId]) return clients[clientId];
  if (typeof clientId !== 'string' || !/^https:\/\//.test(clientId)) return null; // CIMD ids must be https URLs
  const cached = cimdCache.get(clientId);
  if (cached && cached._fetched + 3600_000 > Date.now()) return cached;
  try {
    // Connection-time SSRF policy, no redirects, bounded time and size (see cimd-guard.js).
    const meta = await fetchClientMetadata(clientId);
    const doc = { ...meta, _fetched: Date.now() };
    cimdCache.set(clientId, doc);
    return doc;
  } catch (err) {
    console.warn(`gateway: client metadata rejected: ${logSafe(err && err.message)}`);
    return null;
  }
}

function validRedirect(client, redirectUri) {
  if (client.redirect_uris.includes(redirectUri)) return true;
  // Loopback: any port, but only on a host and path the client registered (RFC 8252 §7.3).
  return matchesRegisteredLoopback(redirectUri, client.redirect_uris);
}

// ---------------------------------------------------------------------------
// Consent page (single-owner deployment: passphrase-gated approval)
// ---------------------------------------------------------------------------
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function consentPage(q, lane = DC_OAUTH_LANE) {
  const hidden = Object.entries(q)
    .filter(([k]) => ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource'].includes(k))
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('\n');
  const requested = q.resource || lane.resource;
  const warning = requested === JC_RESOURCE
    ? 'Jace Commander access: ACS/codex-swarm/visualizer reads, mission submission, and ROOT commands (each root command still needs a separate human approval in ACS). Only approve clients you trust.'
    : 'Full Desktop Commander access (shell, filesystem). Only approve clients you trust.';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Desktop Commander MCP - Authorization</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.card{background:#1c1c1c;padding:2rem;border-radius:12px;max-width:420px;width:90%}h1{font-size:1.1rem}
code{background:#333;padding:2px 6px;border-radius:4px;font-size:.85em}
input{width:100%;padding:.6rem;margin:.5rem 0 1rem;border-radius:6px;border:1px solid #444;background:#252525;color:#eee;box-sizing:border-box}
button{width:100%;padding:.7rem;border:0;border-radius:6px;background:#4f8cff;color:#fff;font-size:1rem;cursor:pointer}
.warn{color:#ffb454;font-size:.85rem}</style></head>
<body><div class="card"><h1>Authorize MCP client?</h1>
<p>Client <code>${esc(q.client_id || '?')}</code> requests scope <code>${esc(q.scope || 'mcp')}</code> for
<code>${esc(requested)}</code>.</p>
<p class="warn">${esc(warning)}</p>
<form method="POST" action="/authorize/consent">
${hidden}
<label>Consent passphrase<input type="password" name="passphrase" autocomplete="off" required></label>
<button type="submit">Authorize</button></form></div></body></html>`;
}

function denyPage(msg) {
  return `<!doctype html><html><body style="font-family:system-ui;background:#111;color:#eee;display:flex;align-items:center;justify-content:center;height:100vh"><p>${esc(msg)}</p></body></html>`;
}

function parseQuery(url) { return Object.fromEntries(new URL(url, 'http://localhost').searchParams.entries()); }

async function handleAuthorize(req, res, q, laneHint = null) {
  const { client_id, redirect_uri, response_type, code_challenge, code_challenge_method, scope, state } = q;
  if (!client_id || !redirect_uri) return jsonError(res, 400, 'invalid_request', 'client_id and redirect_uri required');
  const client = await resolveClient(client_id);
  if (!client) return send(res, 400, denyPage('Unknown client.'), { 'Content-Type': 'text/html; charset=utf-8' });
  if (!validRedirect(client, redirect_uri)) return send(res, 400, denyPage('redirect_uri not registered for this client.'), { 'Content-Type': 'text/html; charset=utf-8' });
  const lane = laneHint || laneForClientResource(client, q.resource);
  const resource = q.resource || lane?.resource;
  const fail = (code, desc) => {
    // Only caller-owned constant error labels; never log request parameters.
    log('GET', '/authorize', 302, `oauth_reject lane=${lane?.name || 'unknown'} code=${code} reason=${desc}`);
    if (code === 'unsupported_response_type') log('GET', '/authorize', 302, `oauth_response_type present=${Object.hasOwn(q, 'response_type')} empty=${response_type === ''} query_separator_count=${Math.min((req.url.match(/\?/g) || []).length, 9)}`);
    const u = new URL(redirect_uri);
    u.searchParams.set('error', code); u.searchParams.set('error_description', desc);
    if (state) u.searchParams.set('state', state);
    if (lane?.issuer) u.searchParams.set('iss', lane.issuer);
    return redirect(res, u.toString());
  };
  if (!lane) return fail('invalid_target', 'unknown resource');
  if (lane.name === 'dc2' && !dc2ClientAllowed(client_id, client, redirect_uri)) return fail('unauthorized_client', 'client is not approved for DC2');
  if (response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code');
  if (!code_challenge || code_challenge_method !== 'S256') return fail('invalid_request', 'PKCE with S256 is required');
  // Same rule as the consent POST: an S256 challenge is exactly 43 base64url characters.
  if (!isPkceChallenge(code_challenge)) return fail('invalid_request', 'malformed code_challenge');
  if (resource !== lane.resource) return fail('invalid_target', 'resource does not belong to this OAuth lane');
  const reqScope = (scope || 'mcp').split(' ').filter((s) => s === 'mcp' || s === 'openid' || s === 'email' || s === 'profile' || (lane.name === 'dc2' && s === 'offline_access'));
  if (lane.name === 'dc2' && !reqScope.includes('mcp')) return fail('invalid_scope', 'mcp scope required');
  if (reqScope.length === 0) return fail('invalid_scope', 'no permitted scope requested');
  return send(res, 200, consentPage({ ...q, resource }, lane), { 'Content-Type': 'text/html; charset=utf-8' });
}

async function handleConsent(req, res, body, laneHint = null) {
  const params = Object.fromEntries(new URLSearchParams(body.toString('utf8')).entries());
  const { client_id, redirect_uri, scope, state, code_challenge, code_challenge_method } = params;
  const pass = params.passphrase || '';
  const passOk = pass.length > 0 && crypto.timingSafeEqual(
    Buffer.from(crypto.createHash('sha256').update(pass).digest()),
    Buffer.from(crypto.createHash('sha256').update(CONSENT_PASSPHRASE).digest()));
  if (!passOk) return send(res, 401, denyPage('Invalid consent passphrase.'), { 'Content-Type': 'text/html; charset=utf-8' });
  const client = await resolveClient(client_id);
  if (!client) return send(res, 400, denyPage('Invalid client/redirect.'), { 'Content-Type': 'text/html; charset=utf-8' });
  if (!client || !validRedirect(client, redirect_uri)) return send(res, 400, denyPage('Invalid client/redirect.'), { 'Content-Type': 'text/html; charset=utf-8' });
  const lane = laneHint || laneForClientResource(client, params.resource);
  if (!lane) return send(res, 400, denyPage('Unknown resource.'), { 'Content-Type': 'text/html; charset=utf-8' });
  if (lane.name === 'dc2' && !dc2ClientAllowed(client_id, client, redirect_uri)) return send(res, 403, denyPage('Client is not approved for DC2.'), { 'Content-Type': 'text/html; charset=utf-8' });
  const resource = params.resource || lane.resource;
  if (resource !== lane.resource) return send(res, 400, denyPage('Resource does not belong to this OAuth lane.'), { 'Content-Type': 'text/html; charset=utf-8' });
  // The consent POST is a second entry point: it must enforce the same PKCE rule as /authorize, not trust the form.
  if (code_challenge_method !== 'S256' || !isPkceChallenge(code_challenge)) return send(res, 400, denyPage('PKCE with S256 is required.'), { 'Content-Type': 'text/html; charset=utf-8' });
  const reqScope = (scope || 'mcp').split(' ').filter((s) => s === 'mcp' || s === 'openid' || s === 'email' || s === 'profile' || (lane.name === 'dc2' && s === 'offline_access'));
  if (lane.name === 'dc2' && !reqScope.includes('mcp')) return send(res, 400, denyPage('mcp scope required.'), { 'Content-Type': 'text/html; charset=utf-8' });
  if (reqScope.length === 0) return send(res, 400, denyPage('No permitted scope requested.'), { 'Content-Type': 'text/html; charset=utf-8' });
  const code = randId();
  codes.set(code, {
    client_id, redirect_uri, scope: reqScope.join(' '), resource, issuer: lane.issuer,
    code_challenge, code_challenge_method: 'S256', exp: now() + CODE_TTL_S,
  });
  const u = new URL(redirect_uri);
  u.searchParams.set('code', code);
  if (state) u.searchParams.set('state', state);
  u.searchParams.set('iss', lane.issuer);
  return redirect(res, u.toString());
}

// RFC 7636 section 4.1 / 4.2: 43-128 unreserved characters.
const isPkceVerifier = (v) => typeof v === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
const isPkceChallenge = (v) => typeof v === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(v);
const codes = new Map();
setInterval(() => { const t = now(); for (const [c, g] of codes) if (g.exp < t) codes.delete(c); }, 60_000);

function issueTokens(grant, lane = DC_OAUTH_LANE, family = randId().slice(0, 12), { stableRefresh = null } = {}) {
  const t = now();
  const jti = randId();
  const access = signJwt({
    iss: lane.issuer, sub: 'jacen', aud: lane.resource, client_id: grant.client_id,
    scope: grant.scope, iat: t, exp: t + ACCESS_TTL_S, jti, family,
  });
  // Persistent linking (Google Connected Apps): for the Gemini callback only, keep the same
  // refresh token and slide its expiry instead of rotating. Every other client rotates strictly.
  if (stableRefresh && refreshTokens[stableRefresh]) {
    refreshTokens[stableRefresh].exp = t + REFRESH_TTL_S;
    saveJson(tokensFile, refreshTokens);
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: stableRefresh, scope: grant.scope };
  }
  const rjti = randId();
  refreshTokens[rjti] = {
    client_id: grant.client_id, scope: grant.scope, resource: lane.resource, issuer: lane.issuer,
    exp: t + REFRESH_TTL_S, active: true, family,
    ...(typeof grant.redirect_uri === 'string' ? { redirect_uri: grant.redirect_uri } : {}),
  };
  saveJson(tokensFile, refreshTokens);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: rjti, scope: grant.scope };
}

// ---- Authentication health (ADR 0027) ----
// OAuth correctness (challenges, refresh classification) is always on. Only the REPORT to ACS is behind
// ACS_MCP_AUTH_EVENTS=1 (default off). Refresh-token rotation is strict and has no retry/cache path.
const AUTH_EVENTS = process.env.ACS_MCP_AUTH_EVENTS === '1';
const authReporters = new Map();
function authReporterFor(laneName) {
  const managed = laneName === 'jc' ? JC : MANAGED;
  let reporter = authReporters.get(laneName);
  if (!reporter) {
    const reporting = managed && managed.enabled ? { ...managed, timeoutMs: Math.min(managed.timeoutMs || 1500, 1500) } : null;
    reporter = createAuthEventReporter({
      enabled: AUTH_EVENTS && Boolean(reporting),
      post: (route, payload) => acsPost(reporting, route, payload),
      onError: (error) => console.warn(`gateway: auth event (${laneName}) failed: ${error && error.message ? error.message : 'error'}`),
    });
    authReporters.set(laneName, reporter);
  }
  return reporter;
}
/** Fire-and-forget. Never awaited, never throws, never changes a response. */
function reportAuth(laneName, identity, kind, reason, refreshExpiresAt, family) {
  try { void authReporterFor(laneName).report({ lane: laneName, identity, kind, reason, refreshExpiresAt, family }); } catch { /* reporting is best-effort */ }
}
/** Untrusted values in log lines: printable ASCII only (no forged lines or terminal control), bounded. */
const logSafe = (value) => String(value ?? '-').replace(/[^\x20-\x7e]/g, '?').slice(0, 64);
const isoFromSec = (sec) => new Date(sec * 1000).toISOString();

async function handleToken(req, res, body, laneHint = null) {
  const p = Object.fromEntries(new URLSearchParams(body.toString('utf8')).entries());
  const { grant_type, code, code_verifier, redirect_uri, client_id, client_secret, refresh_token, resource } = p;
  if (grant_type === 'authorization_code') {
    const g = code ? codes.get(code) : null;
    if (!g) return jsonError(res, 400, 'invalid_grant', 'unknown or expired code');
    codes.delete(code);
    const lane = laneForGrant(g);
    if (!lane || (laneHint && (lane.resource !== laneHint.resource || lane.issuer !== laneHint.issuer)))
      return jsonError(res, 400, 'invalid_target', 'authorization code belongs to a different OAuth lane');
    const client = await resolveClient(client_id || g.client_id);
    if (!client || (client_id && client_id !== g.client_id)) return jsonError(res, 400, 'invalid_grant', 'client mismatch');
    if (lane.name === 'dc2' && !dc2ClientAllowed(g.client_id, client, g.redirect_uri)) return jsonError(res, 403, 'unauthorized_client', 'client is not approved for DC2');
    if (client.client_secret && !equalSecrets(client.client_secret, client_secret)) return jsonError(res, 401, 'invalid_client', 'client auth failed');
    if (redirect_uri !== g.redirect_uri) return jsonError(res, 400, 'invalid_grant', 'redirect_uri mismatch');
    if (!code_verifier) return jsonError(res, 400, 'invalid_request', 'code_verifier required');
    if (!isPkceVerifier(code_verifier)) return jsonError(res, 400, 'invalid_grant', 'PKCE verification failed');
    const expect = b64u(crypto.createHash('sha256').update(code_verifier).digest());
    const a = Buffer.from(expect); const b = Buffer.from(g.code_challenge);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return jsonError(res, 400, 'invalid_grant', 'PKCE verification failed');
    if (resource && resource !== lane.resource) return jsonError(res, 400, 'invalid_target', 'resource mismatch');
    const issued = issueTokens(g, lane);
    reportAuth(lane.name, { clientId: g.client_id, subject: 'jacen' }, 'granted', undefined, isoFromSec(refreshTokens[issued.refresh_token].exp), refreshTokens[issued.refresh_token].family);
    return send(res, 200, issued, { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' });
  }
  if (grant_type === 'refresh_token') {
    // Authenticate the client first (RFC 6749 section 6): a confidential client's refresh token alone is not enough.
    const known = Object.hasOwn(refreshTokens, refresh_token) ? refreshTokens[refresh_token] : undefined;
    const refreshClient = known ? await resolveClient(known.client_id) : null;
    // A record whose own client is gone from clients.json must not fall back to "public client". https ids are CIMD
    // documents, which never carry a secret, so an unreachable metadata host must not turn into a refusal.
    if (known && !refreshClient && !/^https:\/\//.test(String(known.client_id))) {
      console.log(`auth: refresh refused reason=client_unknown client=${logSafe(known.client_id)}`);
      return jsonError(res, 400, 'invalid_grant', 'invalid refresh token');
    }
    const resolved = resolveRefresh(refreshTokens, refresh_token, now(), {
      clientSecret: refreshClient && refreshClient.client_secret,
      presentedSecret: client_secret,
      presentedClientId: client_id,
    });
    const rejectedLane = known ? laneForGrant(known) : null;
    if (resolved.ok === false) {
      // Every refusal leaves a trace (reason, lane, client; never a token), whether or not reporting to ACS is on.
      console.log(`auth: refresh refused reason=${resolved.reason} lane=${rejectedLane ? rejectedLane.name : '-'} client=${logSafe(resolved.clientId || client_id)}`);
      if (rejectedLane && resolved.clientId && REPORTABLE_REFRESH_FAILURES.has(resolved.reason)) reportAuth(rejectedLane.name, { clientId: resolved.clientId, subject: 'jacen' }, 'refresh_failed', resolved.reason, undefined, known && known.family);
      if (resolved.reason === 'invalid_client') return jsonError(res, 401, 'invalid_client', 'client auth failed');
      return jsonError(res, 400, 'invalid_grant', 'invalid refresh token');
    }
    const rec = resolved.record;
    const lane = laneForGrant(rec);
    if (!lane || (laneHint && (lane.resource !== laneHint.resource || lane.issuer !== laneHint.issuer)))
      return jsonError(res, 400, 'invalid_target', 'refresh token belongs to a different OAuth lane');
    if (resource && resource !== lane.resource) return jsonError(res, 400, 'invalid_target', 'resource mismatch');
    // Authorize against the redirect the grant was actually issued to, never any other URI the
    // client happens to have registered. Legacy records (issued before redirect_uri was stored)
    // are accepted ONLY through the static DC2 allowlist -- never through the Gemini shape.
    if (lane.name === 'dc2') {
      const grantRedirect = rec.redirect_uri;
      const approved = typeof grantRedirect === 'string'
        ? dc2ClientAllowed(rec.client_id, refreshClient, grantRedirect)
        : (DC2_ALLOWED_CLIENT_IDS.has(rec.client_id) || refreshClient?.oauth_lane === 'dc2') &&
          Array.isArray(refreshClient?.redirect_uris) && refreshClient.redirect_uris.length > 0 &&
          refreshClient.redirect_uris.every((uri) => DC2_ALLOWED_REDIRECT_URIS.has(uri));
      if (!approved) return jsonError(res, 403, 'unauthorized_client', 'client is not approved for DC2');
    }
    if (rec.family && Object.hasOwn(revokedFamilies, rec.family))
      return jsonError(res, 400, 'invalid_grant', 'invalid refresh token');
    // Google Persistent Linking: a Gemini callback grant keeps its refresh token, with a slid
    // expiry. Rotation and reuse detection stay strict for every other client and lane.
    const stable = lane.name === 'dc2' && isGeminiCallback(rec.redirect_uri) ? refresh_token : null;
    if (stable) {
      const t = issueTokens({ client_id: rec.client_id, scope: rec.scope, redirect_uri: rec.redirect_uri }, lane, rec.family, { stableRefresh: stable });
      reportAuth(lane.name, { clientId: rec.client_id, subject: 'jacen' }, 'refreshed', undefined, isoFromSec(refreshTokens[t.refresh_token].exp), rec.family);
      return send(res, 200, t, { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' });
    }
    rec.active = false;
    rec.rotatedAt = now();
    const t = issueTokens({ client_id: rec.client_id, scope: rec.scope, redirect_uri: rec.redirect_uri }, lane, rec.family);
    rec.successor = t.refresh_token;
    saveJson(tokensFile, refreshTokens);
    reportAuth(lane.name, { clientId: rec.client_id, subject: 'jacen' }, 'refreshed', undefined, isoFromSec(refreshTokens[t.refresh_token].exp), rec.family);
    return send(res, 200, t, { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' });
  }
  return jsonError(res, 400, 'unsupported_grant_type', 'supported: authorization_code, refresh_token');
}

/**
 * Verifies a DC2 access token for the revocation endpoint. Signature, issuer, audience, client and
 * family must be valid; expiry is deliberately NOT required, because Google may unlink after the
 * access token expired. Anything invalid is indistinguishable from an unknown token to the caller.
 */
function verifyDc2AccessForRevocation(token) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;
  try {
    const expected = crypto.createHmac('sha256', SIGNING_KEY).update(`${h}.${p}`).digest('base64url');
    const a = Buffer.from(sig); const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    if (payload.iss !== DC2_ISSUER) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(DC2_RESOURCE)) return null;
    if (typeof payload.client_id !== 'string' || payload.client_id.length === 0) return null;
    if (typeof payload.family !== 'string' || payload.family.length === 0) return null;
    if (typeof payload.exp !== 'number') return null;
    return { family: payload.family, clientId: payload.client_id };
  } catch { return null; }
}

/**
 * Best-effort upstream cleanup for revoked sessions. Bounded and fire-and-forget: the gateway
 * mappings are already removed, so access is denied even if this fails. The DC2 key policy is the
 * same one the proxy uses, and nothing is logged.
 */
const EMPTY_BODY_SHA256 = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');

function deleteUpstreamSessions(sessions) {
  let key;
  try { key = dc2ApiKey(); } catch { return; }
  // DC2 sessions live on the DC2 upstream, not the legacy lane's upstream.
  const upstream = new URL(DC2_UPSTREAM);
  for (const entry of sessions.slice(0, 32)) {
    const sid = typeof entry === 'string' ? entry : entry.sid;
    const sub = typeof entry === 'object' && entry ? String(entry.sub || '') : '';
    const clientId = typeof entry === 'object' && entry ? String(entry.clientId || '') : '';
    if (!sid) continue;
    try {
      const headers = { host: upstream.host, 'x-api-key': key, 'mcp-session-id': sid, connection: 'close' };
      if (DC2_ATTESTATION_KEY && clientId) {
        const iat = now();
        headers['x-dc-agent'] = sub;
        headers['x-dc-client'] = clientId;
        headers['x-dc-attestation'] = mintAttestation({
          sub,
          client_id: clientId,
          aud: DC2_RESOURCE,
          session_id: sid,
          method: 'DELETE',
          body_sha256: EMPTY_BODY_SHA256,
          jti: crypto.randomUUID(),
          iat,
          exp: iat + 60,
        }, DC2_ATTESTATION_KEY);
      }
      const r = http.request({
        protocol: upstream.protocol, hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        path: '/mcp', method: 'DELETE',
        headers,
        timeout: 2000,
      }, (ur) => ur.resume());
      r.on('error', () => {});
      r.on('timeout', () => r.destroy());
      r.end();
    } catch { /* best effort */ }
  }
}

/**
 * Revokes the DC2 grant family of one presented refresh or access token.
 * Always answers 200 for an unknown, foreign or already-revoked token (no token oracle) once the
 * client is authenticated. Only the DC2 lane is served.
 */
async function handleRevoke(res, body) {
  const p = Object.fromEntries(new URLSearchParams(body.toString('utf8')).entries());
  const { client_id, client_secret, token } = p;
  const client = client_id ? await resolveClient(client_id) : undefined;
  const clientApproved = client && (client.oauth_lane === 'dc2' || DC2_ALLOWED_CLIENT_IDS.has(client_id));
  if (!client || !clientApproved) return jsonError(res, 401, 'invalid_client', 'client authentication failed');
  if (client.token_endpoint_auth_method !== 'none') {
    if (typeof client_secret !== 'string' || !equalSecrets(client_secret, client.client_secret || '')) {
      return jsonError(res, 401, 'invalid_client', 'client authentication failed');
    }
  }
  if (typeof token !== 'string' || token.length === 0) return send(res, 200, {}, { 'Cache-Control': 'no-store' });

  let family = null;
  let tokenClient = null;
  const parts = token.split('.');
  if (parts.length === 3) {
    // Access token: signature, issuer, resource, client and family are verified; expiry is not
    // required so an unlink after expiry still revokes the family.
    const verified = verifyDc2AccessForRevocation(token);
    if (verified) { family = verified.family; tokenClient = verified.clientId; }
  } else if (Object.hasOwn(refreshTokens, token)) {
    const rec = refreshTokens[token];
    if (rec.resource === DC2_RESOURCE && rec.issuer === DC2_ISSUER) { family = rec.family ?? null; tokenClient = rec.client_id; }
  }
  // A token of another client or lane is answered exactly like an unknown one.
  if (!family || tokenClient !== client_id) return send(res, 200, {}, { 'Cache-Control': 'no-store' });

  if (!Object.hasOwn(revokedFamilies, family)) {
    revokedFamilies[family] = { revoked_at: now(), client_id };
    try {
      saveJson(revokedFamiliesFile, revokedFamilies);
    } catch {
      // The deny-list is the authoritative revocation state: no success until it is durable.
      // Google retries on 503 (per its unlink guidance). No token or secret is logged.
      delete revokedFamilies[family];
      return send(res, 503, { error: 'temporarily_unavailable' }, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
    }
  }
  // Every record of the family is explicitly revoked, including rotated predecessors and successors.
  let changed = false;
  for (const rec of Object.values(refreshTokens)) {
    if (rec.family !== family) continue;
    if (rec.revoked !== true || rec.active !== false || rec.revokedAt === undefined) {
      rec.revoked = true; rec.active = false; rec.revokedAt ??= now(); changed = true;
    }
  }
  if (changed) {
    try {
      saveJson(tokensFile, refreshTokens);
    } catch {
      // The family deny-list is durable and already blocks both access and refresh tokens.
      console.warn('[revoke] family deny-list persisted; refresh record update failed');
    }
  }
  // Remove the gateway mappings first: access is denied even if the upstream cleanup fails.
  const revokedSessions = [];
  for (const [sid, fam] of dc2SessionFamily) {
    if (fam !== family) continue;
    const owner = dc2Sessions.get(sid);
    const colon = typeof owner === 'string' ? owner.indexOf(':') : -1;
    const sub = colon > 0 ? owner.slice(0, colon) : 'owner';
    const clientId = colon > 0 ? owner.slice(colon + 1) : '';
    revokedSessions.push({ sid, sub, clientId });
    dc2SessionFamily.delete(sid);
    dc2Sessions.delete(sid);
  }
  deleteUpstreamSessions(revokedSessions);
  return send(res, 200, {}, { 'Cache-Control': 'no-store' });
}

// Dynamic client registration is unauthenticated; bound its rate so a flood cannot starve /mcp (each write is a full, fsynced rewrite).
const registrations = [];
const REGISTER_LIMIT_PER_MIN = 60;
async function handleRegister(req, res, body, lane = DC_OAUTH_LANE) {
  const t0 = Date.now();
  while (registrations.length && t0 - registrations[0] > 60_000) registrations.shift();
  if (registrations.length >= REGISTER_LIMIT_PER_MIN) return jsonError(res, 429, 'temporarily_unavailable', 'too many registrations; retry later', { 'Retry-After': '30' });
  registrations.push(t0);
  let meta;
  try { meta = JSON.parse(body.toString('utf8')); } catch { return jsonError(res, 400, 'invalid_client_metadata', 'body must be JSON'); }
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 20 || !uris.every(isAllowedRedirectUri))
    return jsonError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be 1-20 https (or loopback http) URIs without fragments or userinfo');
  if (lane.name === 'dc2' && !uris.every((uri) => DC2_ALLOWED_REDIRECT_URIS.has(uri) || isGeminiCallback(uri)))
    return jsonError(res, 403, 'unauthorized_client', 'redirect URI is not approved for DC2');
  const grants = meta.grant_types || ['authorization_code'];
  if (!grants.every((g) => ['authorization_code', 'refresh_token'].includes(g)))
    return jsonError(res, 400, 'invalid_client_metadata', 'unsupported grant_types');
  const client_id = randId();
  const client_secret = meta.token_endpoint_auth_method && meta.token_endpoint_auth_method !== 'none' ? randId() : undefined;
  clients[client_id] = {
    client_name: String(meta.client_name || 'dynamic-client').slice(0, 100),
    redirect_uris: uris, grant_types: grants,
    token_endpoint_auth_method: meta.token_endpoint_auth_method || 'none',
    oauth_lane: lane.name,
    scope: 'mcp', client_id_issued_at: now(),
  };
  if (client_secret) { clients[client_id].client_secret = client_secret; clients[client_id].client_secret_expires_at = 0; }
  saveJson(clientsFile, clients);
  return send(res, 201, {
    client_id, ...clients[client_id].client_secret ? { client_secret, client_secret_expires_at: 0 } : {},
    client_id_issued_at: clients[client_id].client_id_issued_at,
    redirect_uris: uris, grant_types: grants,
    token_endpoint_auth_method: clients[client_id].token_endpoint_auth_method,
    scope: 'mcp',
  }, { 'Cache-Control': 'no-store' });
}

// ---------------------------------------------------------------------------
// Bearer validation for /mcp
// ---------------------------------------------------------------------------
const CHALLENGE = () => 'Bearer resource_metadata="' + ISSUER + '/.well-known/oauth-protected-resource", scope="mcp"';
const JC_CHALLENGE = () => 'Bearer resource_metadata="' + ISSUER + '/.well-known/oauth-protected-resource/jc/mcp", scope="mcp"';
const DC2_CHALLENGE = () => 'Bearer resource_metadata="' + ISSUER + '/.well-known/oauth-protected-resource/dc2/mcp", scope="mcp"';

function checkAuthDetailed(req, expectedResource = RESOURCE, expectedIssuer = ISSUER) {
  const classified = classifyBearer(req.headers['authorization'] || '', { signingKey: SIGNING_KEY, issuer: expectedIssuer, resource: expectedResource, nowSec: now() });
  // The family claim is only trusted after the signature, issuer and resource verified.
  if (classified.ok && typeof classified.payload.family === 'string' && Object.hasOwn(revokedFamilies, classified.payload.family)) {
    return { ok: false, reason: 'revoked', clientId: classified.payload.client_id };
  }
  return classified;
}
/** 401 (or 403 for a missing scope) with the right RFC 6750 challenge; reports an attributable rejection (verified signature only). */
function rejectBearer(res, laneName, result, baseChallenge) {
  // Only an expired token is worth telling ACS about (it is renewable, so it never raises a warning by itself). Wrong
  // audience / issuer are configuration or cross-lane mistakes and are not authentication health.
  if (result.clientId && result.reason === 'expired') reportAuth(laneName, { clientId: result.clientId, subject: result.subject }, 'token_rejected', result.reason);
  const status = bearerRejectionStatus(result.reason);
  return send(res, status, { error: status === 403 ? 'insufficient_scope' : 'unauthorized' }, { 'WWW-Authenticate': bearerChallenge(baseChallenge, result.reason) });
}

// ---------------------------------------------------------------------------
// Proxy /mcp -> Supergateway (streamable HTTP, streamed both directions)
// ---------------------------------------------------------------------------
const HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'authorization', 'content-length', 'expect', 'x-api-key']);
const dc2Sessions = new Map();
// mcp-session-id -> family, for family-scoped revocation of live DC2 sessions.
const dc2SessionFamily = new Map();
function dc2ApiKey() {
  const stat = fs.statSync(DC2_API_KEY_FILE);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('DC2 API key file must be a private regular file');
  const key = fs.readFileSync(DC2_API_KEY_FILE, 'utf8').trim();
  if (!key || key.includes('\n')) throw new Error('DC2 API key file must contain one key');
  return key;
}

function proxyMcp(req, res, bodyBuf, auth, target = { base: UPSTREAM, pathname: null }) {
  const url = new URL(req.url, target.base);
  if (target.pathname) url.pathname = target.pathname; // /jc/mcp -> upstream /mcp
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (HOP.has(lk)) continue;
    if (lk === 'x-forwarded-host' || lk === 'x-forwarded-proto' || lk === 'forwarded') continue; // never leak origin hints upstream
    if (lk.startsWith('x-dc-')) continue; // strip all client-supplied x-dc-* headers (attestation contract v1)
    headers[k] = v;
  }
  headers['x-forwarded-for'] = 'gateway-authenticated';
  if (target.dc2) {
    const session = req.headers['mcp-session-id'];
    if (session && dc2Sessions.get(session) !== `${auth.sub}:${auth.client_id}`) {
      return send(res, 403, { error: 'session_owner_mismatch' });
    }
    // Family isolation with legacy compatibility. A session with a recorded family requires
    // the exact token family. A legacy session (pre-deploy, no family) is adopted by the first
    // valid family-bearing token of the same owner. A family-less token never uses a family session.
    if (session) {
      const sessionFamily = dc2SessionFamily.get(session);
      const tokenFamily = typeof auth.family === 'string' ? auth.family : null;
      if (sessionFamily !== undefined) {
        if (tokenFamily === null || tokenFamily !== sessionFamily) return send(res, 403, { error: 'session_family_mismatch' });
      } else if (tokenFamily !== null) {
        dc2SessionFamily.set(session, tokenFamily);
      }
    }
    try { headers['x-api-key'] = dc2ApiKey(); }
    catch { return send(res, 503, { error: 'dc2_credential_unavailable' }); }
  }
  if (target.dc2 && auth) {
    if (DC2_ATTESTATION_KEY) {
      const iat = now();
      headers['x-dc-agent'] = String(auth.sub || '');
      headers['x-dc-client'] = String(auth.client_id || '');
      // Fresh per-request jti for replay protection in DC2 client-authz.mjs;
      // bound to audience, principal, MCP session, HTTP method, and body SHA-256.
      const bodyHash = crypto.createHash('sha256').update(bodyBuf || Buffer.alloc(0)).digest('hex');
      headers['x-dc-attestation'] = mintAttestation({
        sub: auth.sub,
        client_id: auth.client_id,
        aud: DC2_RESOURCE,
        session_id: typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : null,
        method: req.method,
        body_sha256: bodyHash,
        jti: crypto.randomUUID(),
        token_jti: auth.jti,
        iat,
        exp: iat + 60,
      }, DC2_ATTESTATION_KEY);
    } else if (DC2_REQUIRE_ATTESTATION) {
      return send(res, 503, { error: 'attestation_unavailable' });
    }
  } else if (GATEWAY_EXECUTION_TOKEN && auth) {
    // Trusted transport attribution: attest the authenticated identity to the
    // executor. The bearer token itself is never forwarded (HOP-stripped).
    const iat = now();
    headers['x-dc-agent'] = String(auth.sub || '');
    headers['x-dc-client'] = String(auth.client_id || '');
    headers['x-dc-attestation'] = mintAttestation({
      sub: auth.sub, client_id: auth.client_id, jti: auth.jti, iat, exp: iat + 60,
    });
  }
  const upstream = new URL(target.base);
  headers.host = upstream.host;
  const opts = { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search, method: req.method, headers };
  const ureq = http.request(opts, (ures) => {
    if (target.dc2 && typeof ures.headers['mcp-session-id'] === 'string' && ures.headers['mcp-session-id']) {
      dc2Sessions.set(ures.headers['mcp-session-id'], `${auth.sub}:${auth.client_id}`);
      if (typeof auth.family === 'string') dc2SessionFamily.set(ures.headers['mcp-session-id'], auth.family);
    }
    if (target.dc2 && req.method === 'DELETE' && req.headers['mcp-session-id']) { dc2Sessions.delete(req.headers['mcp-session-id']); dc2SessionFamily.delete(req.headers['mcp-session-id']); }
    const out = {};
    for (const [k, v] of Object.entries(ures.headers)) if (!HOP.has(k.toLowerCase())) out[k] = v;
    res.writeHead(ures.statusCode || 502, out);
    ures.pipe(res); // stream: SSE / JSON both preserved, no buffering
  });
  ureq.setTimeout(15 * 60_000, () => ureq.destroy(new Error('upstream timeout')));
  ureq.on('error', () => { if (!res.headersSent) { log(req.method, target.dc2 ? '/dc2/mcp' : target.pathname ? '/jc/mcp' : '/mcp', 502, 'upstream error'); send(res, 502, { error: 'upstream_unavailable' }); } else res.destroy(); });
  if (bodyBuf && bodyBuf.length) ureq.write(bodyBuf);
  ureq.end();
  req.on('aborted', () => ureq.destroy());
}

/**
 * Buffered initialize proxy with runtime-bootstrap attestation.
 *
 * Unlike `proxyMcp` (which streams), this path buffers the child's initialize
 * response so the gateway can extract `result._meta.acsRuntimeIdentity` — the
 * child's own proof — and hand that exact object to ACS's completion endpoint.
 * The child's initialize success is only released to the client after ACS
 * answers 204. Missing or malformed proof, non-200 child response, or ACS
 * rejection all fail closed with 503 before anything is exposed.
 */
function proxyInitializeWithAttestation(req, res, bodyBuf, identity, challenge, auth) {
  const initializeManaged = {
    ...MANAGED,
    timeoutMs: Math.min(MANAGED.timeoutMs || MCP_INITIALIZE_ACS_TIMEOUT_MS, MCP_INITIALIZE_ACS_TIMEOUT_MS),
  };
  return new Promise((resolve, reject) => {
    const url = new URL(req.url, UPSTREAM);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (HOP.has(lk)) continue;
      if (lk === 'x-forwarded-host' || lk === 'x-forwarded-proto' || lk === 'forwarded') continue;
      if (lk === 'x-dc-agent' || lk === 'x-dc-client' || lk === 'x-dc-attestation') continue;
      headers[k] = v;
    }
    headers['x-forwarded-for'] = 'gateway-authenticated';
    if (GATEWAY_EXECUTION_TOKEN && auth) {
      const iat = now();
      headers['x-dc-agent'] = String(auth.sub || '');
      headers['x-dc-client'] = String(auth.client_id || '');
      headers['x-dc-attestation'] = mintAttestation({
        sub: auth.sub, client_id: auth.client_id, jti: auth.jti, iat, exp: iat + 60,
      });
    }
    const upstream = new URL(UPSTREAM);
    headers.host = upstream.host;
    const opts = { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search, method: req.method, headers };
    // A failed attestation must not strand the bridge session the child's
    // initialize already created: the client never learns its id, so it can
    // never DELETE it, and the bridge does not evict idle sessions.
    let upstreamSessionId;
    const closeUpstreamSession = () => {
      if (!upstreamSessionId) return;
      const del = http.request({ ...opts, method: 'DELETE', headers: { ...headers, 'mcp-session-id': upstreamSessionId } }, (r) => r.resume());
      del.on('error', () => {});
      del.end();
      upstreamSessionId = undefined;
    };
    const fail = (acsCode) => {
      closeUpstreamSession();
      const err = Object.assign(new Error(`managed initialize attestation failed: ${acsCode}`), { acsCode });
      reject(err);
    };
    const ureq = http.request(opts, (ures) => {
      if (typeof ures.headers['mcp-session-id'] === 'string') upstreamSessionId = ures.headers['mcp-session-id'];
      const chunks = [];
      let size = 0;
      ures.on('data', (c) => { size += c.length; if (size > 4 * 1024 * 1024) { ures.destroy(); fail('initialize_response_too_large'); } else chunks.push(c); });
      ures.on('error', () => fail('initialize_upstream_error'));
      ures.on('end', async () => {
        try {
          if ((ures.statusCode || 0) !== 200) return fail('initialize_upstream_not_ok');
          const payload = Buffer.concat(chunks);
          const contentType = String(ures.headers['content-type'] || '');
          // MCP streamable-HTTP children may answer initialize with either a
          // plain JSON document or an SSE stream (`data:` frames). Handle both:
          // proof extraction parses the frame, but the client is always given
          // the child's original bytes, unmodified.
          let parsedInitializeResponse;
          try {
            if (contentType.includes('text/event-stream')) {
              const dataLines = payload.toString('utf8')
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim())
                .filter(Boolean);
              if (dataLines.length === 0) return fail('initialize_response_not_json');
              parsedInitializeResponse = JSON.parse(dataLines[dataLines.length - 1]);
            } else {
              parsedInitializeResponse = JSON.parse(payload.toString('utf8'));
            }
          } catch {
            return fail('initialize_response_not_json');
          }
          // The proof must be the child's own object, present and well-formed.
          // It is forwarded exactly as produced — never reconstructed here.
          const runtimeIdentity =
            parsedInitializeResponse && typeof parsedInitializeResponse === 'object'
              ? parsedInitializeResponse?.result?._meta?.acsRuntimeIdentity
              : undefined;
          const valid =
            runtimeIdentity && typeof runtimeIdentity === 'object' && !Array.isArray(runtimeIdentity) &&
            runtimeIdentity.schemaVersion === 1 &&
            typeof runtimeIdentity.runtimeId === 'string' && runtimeIdentity.runtimeId.length > 0 &&
            typeof runtimeIdentity.challenge === 'string' && runtimeIdentity.challenge.length > 0 &&
            Array.isArray(runtimeIdentity.scopes);
          if (!valid) return fail('runtime_identity_proof_missing_or_malformed');
          try {
            await completeRuntimeBootstrap(initializeManaged, identity, challenge, runtimeIdentity);
          } catch (error) {
            // ACS rejection keeps its explicit code; transport failures have a
            // distinct, non-sensitive code so intermittent CI failures are diagnosable.
            if (error && error.acsCode) throw error;
            throw Object.assign(new Error('ACS bootstrap completion unavailable'), { acsCode: 'bootstrap_complete_unavailable' });
          }
          const out = {};
          for (const [k, v] of Object.entries(ures.headers)) if (!HOP.has(k.toLowerCase())) out[k] = v;
          delete out['transfer-encoding'];
          out['content-length'] = String(payload.length);
          res.writeHead(ures.statusCode || 200, out);
          res.end(payload);
          log(req.method, '/dc/runtime/bootstrap/complete', 204);
          resolve();
        } catch (e) {
          closeUpstreamSession();
          reject(e && e.acsCode ? e : Object.assign(new Error('managed initialize attestation failed'), { acsCode: 'bootstrap_complete_failed' }));
        }
      });
    });
    ureq.setTimeout(MCP_INITIALIZE_UPSTREAM_TIMEOUT_MS, () => ureq.destroy(new Error('initialize upstream timeout')));
    ureq.on('error', () => fail('initialize_upstream_unreachable'));
    if (bodyBuf && bodyBuf.length) ureq.write(bodyBuf);
    ureq.end();
    req.on('aborted', () => { ureq.destroy(); closeUpstreamSession(); reject(Object.assign(new Error('client aborted during initialize'), { acsCode: 'initialize_client_aborted' })); });
  });
}

// ---------------------------------------------------------------------------
// /ready + /authority support (hardening item #2)
// ---------------------------------------------------------------------------
async function checkAcsIssuanceReady(config = MANAGED) {
  if (!config.enabled || !config.acsGatewayUrl) return { reachable: false, detail: 'ACS managed issuance not configured' };
  try {
    const url = new URL('/readyz', config.acsGatewayUrl);
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return { reachable: r.ok, httpStatus: r.status };
  } catch (e) {
    return { reachable: false, detail: `ACS gateway unreachable: ${e?.message || 'error'}` };
  }
}
async function fetchBridgeAuthority(upstreamBase = UPSTREAM) {
  try {
    const url = new URL('/authority', upstreamBase);
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return { ok: false, error: `bridge /authority HTTP ${r.status}` };
    return { ok: true, data: await r.json() };
  } catch (e) {
    return { ok: false, error: e?.message || 'bridge unreachable' };
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const pathName = u.pathname.replace(/\/+$/, '') || '/';
  try {
    // local health (no auth; contains no data)
    if (pathName === '/healthz') { log('GET', '/healthz', 200); return send(res, 200, { ok: true, service: 'desktop-commander-mcp-gateway' }); }
    if (pathName === '/health') { log('GET', '/health', 200); return send(res, 200, { ok: true, pid: process.pid, service: 'desktop-commander-mcp-gateway' }); }

    if (pathName === '/jc/ready' && req.method === 'GET') {
      const configured = !!(JC.enabled && !JC.acsOptional && !JC_LOCAL.enabled && JC.acsGatewayUrl && JC.acsGatewayToken && GATEWAY_EXECUTION_TOKEN);
      const [acs, bridge] = configured
        ? await Promise.all([checkAcsIssuanceReady(JC), fetchBridgeAuthority(JC_UPSTREAM)])
        : [{ reachable: false }, { ok: false }];
      const bridgeReady = bridge.ok && jcBridgeReady(bridge.data);
      const issuanceReady = acs.reachable === true;
      const ready = configured && bridgeReady && issuanceReady;
      log('GET', '/jc/ready', ready ? 200 : 503);
      return send(res, ready ? 200 : 503, { ready, configured, bridgeReady, issuanceReady });
    }

    // /ready and /authority (hardening item #2): non-secret structured state
    // only — never capability payloads, keys, tokens, or credentials.
    if (pathName === '/ready' || pathName === '/authority') {
      const acsIssuance = await checkAcsIssuanceReady();
      const bridgeAuthority = await fetchBridgeAuthority();
      // The optional JC lane must never delay or gate the primary /ready probe.
      // Report it on /authority only; /ready remains scoped to the primary DC lane.
      const jcAuthority = pathName === '/authority' && JC.enabled ? await fetchBridgeAuthority(JC_UPSTREAM) : null;
      if (pathName === '/authority') {
        const body = {
          managedIssuance: { configured: MANAGED.enabled, ...acsIssuance },
          bridge: bridgeAuthority.ok ? bridgeAuthority.data : { reachable: false, error: bridgeAuthority.error },
          ...(jcAuthority ? { jcBridge: jcAuthority.ok ? jcAuthority.data : { reachable: false, error: jcAuthority.error } } : {}),
        };
        log('GET', '/authority', 200);
        return send(res, 200, body);
      }
      // The edge applies the bridge's own /ready predicate (readiness.js) to the
      // bridge's /authority JSON, so an ambiguous, expired, malformed, or
      // process-mismatched executor lease the bridge rejects can never make the
      // edge ready. A jc bridge on UPSTREAM (variant !== 'dc') is never ready.
      const bridgeReady = bridgeAuthority.ok && dcBridgeReady(bridgeAuthority.data, { managed: MANAGED.enabled });
      const issuanceReady = !MANAGED.enabled || acsIssuance.reachable;
      // /ready gates the primary DC route; the JC bridge is reported, not gating.
      const jcBridgeReady = jcAuthority ? !!(jcAuthority.ok && jcAuthority.data?.variant === 'jc' && jcAuthority.data?.bridge?.hasUpstreamPair) : undefined;
      const ready = !!bridgeReady && !!issuanceReady;
      log('GET', '/ready', ready ? 200 : 503);
      return send(res, ready ? 200 : 503, { ready, bridgeReady: !!bridgeReady, issuanceReady, ...(jcAuthority ? { jcBridgeReady } : {}) });
    }

    // ---- discovery (public, no secrets) ----
    if (pathName === '/.well-known/oauth-protected-resource' || pathName === '/.well-known/oauth-protected-resource/mcp') {
      log('GET', pathName, 200); return send(res, 200, META);
    }
    if (pathName === '/.well-known/oauth-protected-resource/jc/mcp' && JC.enabled) {
      log('GET', pathName, 200); return send(res, 200, JC_META);
    }
    if (pathName === '/.well-known/oauth-protected-resource/dc2/mcp' && DC2_ENABLED) {
      log('GET', pathName, 200); return send(res, 200, DC2_META);
    }
    if (pathName === '/.well-known/oauth-authorization-server' || pathName === '/.well-known/oauth-authorization-server/mcp' || pathName === '/.well-known/openid-configuration') {
      log('GET', pathName, 200); return send(res, 200, AS_META());
    }
    if (JC.enabled && (pathName === '/.well-known/oauth-authorization-server/jc' || pathName === '/jc/.well-known/oauth-authorization-server' || pathName === '/jc/.well-known/openid-configuration')) {
      log('GET', pathName, 200); return send(res, 200, JC_AS_META());
    }
    if (DC2_ENABLED && (pathName === '/.well-known/oauth-authorization-server/dc2' || pathName === '/dc2/.well-known/oauth-authorization-server' || pathName === '/dc2/.well-known/openid-configuration')) {
      log('GET', pathName, 200); return send(res, 200, DC2_AS_META());
    }

    // ---- OAuth endpoints ----
    if ((pathName === '/authorize' || (DC2_ENABLED && pathName === '/dc2/authorize')) && req.method === 'GET') {
      const q = parseQuery(req.url);
      if (pathName === '/dc2/authorize') {
        if (u.searchParams.getAll('oauth_lane').length > 1 || (q.oauth_lane && q.oauth_lane !== 'dc2')) return jsonError(res, 400, 'invalid_target', 'conflicting OAuth lane');
        q.oauth_lane = 'dc2';
      }
      if (q.oauth_lane && !['dc', ...(JC.enabled ? ['jc'] : []), ...(DC2_ENABLED ? ['dc2'] : [])].includes(q.oauth_lane)) return jsonError(res, 400, 'invalid_target', 'unknown OAuth lane');
      const lane = JC.enabled && q.oauth_lane === 'jc' ? JC_OAUTH_LANE : DC2_ENABLED && q.oauth_lane === 'dc2' ? DC2_OAUTH_LANE : null;
      await handleAuthorize(req, res, q, lane); log('GET', '/authorize', res.statusCode); return;
    }
    if (pathName === '/authorize/consent' && req.method === 'POST') {
      const body = await readBody(req);
      await handleConsent(req, res, body); log('POST', '/authorize/consent', res.statusCode); return;
    }
    if (pathName === '/token' && req.method === 'POST') {
      const body = await readBody(req);
      const q = parseQuery(req.url);
      if (q.oauth_lane && !['dc', ...(JC.enabled ? ['jc'] : []), ...(DC2_ENABLED ? ['dc2'] : [])].includes(q.oauth_lane)) return jsonError(res, 400, 'invalid_target', 'unknown OAuth lane');
      const lane = JC.enabled && q.oauth_lane === 'jc' ? JC_OAUTH_LANE : DC2_ENABLED && q.oauth_lane === 'dc2' ? DC2_OAUTH_LANE : null;
      await handleToken(req, res, body, lane); log('POST', '/token', res.statusCode); return;
    }
    if (pathName === '/revoke' && req.method === 'POST') {
      const body = await readBody(req);
      const q = parseQuery(req.url);
      // Revocation is a DC2-lane endpoint only.
      if (q.oauth_lane !== 'dc2' || !DC2_ENABLED) return jsonError(res, 404, 'not_found', 'no such route');
      await handleRevoke(res, body);
      log('POST', '/revoke', res.statusCode); return;
    }
    if (pathName === '/register' && req.method === 'POST') {
      const body = await readBody(req);
      const q = parseQuery(req.url);
      if (q.oauth_lane && !['dc', ...(JC.enabled ? ['jc'] : []), ...(DC2_ENABLED ? ['dc2'] : [])].includes(q.oauth_lane)) return jsonError(res, 400, 'invalid_target', 'unknown OAuth lane');
      const lane = JC.enabled && q.oauth_lane === 'jc' ? JC_OAUTH_LANE : DC2_ENABLED && q.oauth_lane === 'dc2' ? DC2_OAUTH_LANE : DC_OAUTH_LANE;
      await handleRegister(req, res, body, lane); log('POST', '/register', res.statusCode); return;
    }

    if (pathName === '/dc2/mcp' && DC2_ENABLED) {
      const authResult = checkAuthDetailed(req, DC2_RESOURCE, DC2_ISSUER);
      if (!authResult.ok) {
        log(req.method, '/dc2/mcp', bearerRejectionStatus(authResult.reason), `auth required (${authResult.reason})`);
        return rejectBearer(res, 'dc2', authResult, DC2_CHALLENGE());
      }
      const client = await resolveClient(authResult.payload.client_id);
      if (!client?.redirect_uris?.some((uri) => dc2ClientAllowed(authResult.payload.client_id, client, uri)))
        return send(res, 403, { error: 'unauthorized_client' });
      const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : null;
      if (req.method === 'POST' && isToolsCall(body).hasBatchedCall) {
        log(req.method, '/dc2/mcp', 400, 'dc2 fail-closed: batched_tools_call');
        return send(res, 400, { error: 'batched_tools_call_rejected' });
      }
      return proxyMcp(req, res, body, authResult.payload, { base: DC2_UPSTREAM, pathname: '/mcp', dc2: true });
    }

    // ---- MCP proxy (auth required, all methods) ----
    if (pathName === '/mcp') {
      const authResult = checkAuthDetailed(req);
      const auth = authResult.ok ? authResult.payload : null;
      if (!auth) {
        log(req.method, '/mcp', bearerRejectionStatus(authResult.reason), `auth required (${authResult.reason})`);
        return rejectBearer(res, 'dc', authResult, CHALLENGE());
      }
      let body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : null;
      if (MANAGED.enabled && req.method === 'POST') {
        const { isCall, parsed, hasBatchedCall } = isToolsCall(body);
        const dcClaims = noteClient('dc', MANAGED, auth, req, parsed);
        if (hasBatchedCall) {
          // Fail closed: a batch containing tools/call would otherwise bypass
          // per-call ACS issuance and anti-spoof metadata stripping.
          log(req.method, '/mcp', 503, 'managed fail-closed: batched_tools_call');
          return send(res, 503, { error: 'managed_authorization_unavailable', code: 'batched_tools_call_rejected' });
        }
        if (isCall) {
          try {
            // With the jc lane on, UPSTREAM may be swapped with JC_UPSTREAM:
            // never issue or forward a DC capability to the jc bridge.
            if (JC.enabled) {
              const dcBridge = await fetchBridgeAuthority(UPSTREAM);
              if (!dcBridge.ok || (dcBridge.data?.variant ?? 'dc') !== 'dc') {
                throw Object.assign(new Error('/mcp upstream is not the Desktop Commander bridge'), { acsCode: 'dc_bridge_mismatch' });
              }
            }
            const rewrite = capabilityTransport(MANAGED, {
              identity: identityAttribution(auth, dcClaims),
              requestId: randId(),
            });
            body = Buffer.from(JSON.stringify(await rewrite(parsed)), 'utf8');
          } catch (e) {
            const code = e && e.acsCode ? e.acsCode : 'managed_fail_closed';
            // A parsed single tools/call refusal is an MCP application error,
            // not an HTTP transport failure. Keep the call fail-closed — it is
            // never forwarded — while preserving the request id and ACS
            // approval metadata for the caller.
            log(req.method, '/mcp', 200, `managed fail-closed: ${code}`);
            return send(res, 200, managedToolErrorResponse(parsed, e));
          }
        } else if (parsed && parsed.method === 'initialize' && NATIVE_RUNTIME_BOOTSTRAP) {
          // Managed initialize: fetch an ACS runtime bootstrap challenge and
          // transport it to the child in _meta.acsRuntimeBootstrap. The child
          // structurally validates it during initialize and returns its own
          // proof in result._meta.acsRuntimeIdentity. That exact object is the
          // completion payload ACS requires; initialize is buffered (not
          // streamed) until the proof is verified and ACS accepts completion.
          // Any failure is fail-closed: the client never sees a successful
          // initialize without a completed attestation.
          try {
            const identity = dcRuntimeIdentityFromState();
            if (!identity) throw Object.assign(new Error('DC runtime identity unavailable'), { acsCode: 'runtime_identity_unavailable' });
            const initializeManaged = {
              ...MANAGED,
              timeoutMs: Math.min(MANAGED.timeoutMs || MCP_INITIALIZE_ACS_TIMEOUT_MS, MCP_INITIALIZE_ACS_TIMEOUT_MS),
            };
            const challenge = await issueRuntimeBootstrap(initializeManaged, identity);
            body = Buffer.from(JSON.stringify(injectRuntimeBootstrap(parsed, challenge)), 'utf8');
            await proxyInitializeWithAttestation(req, res, body, identity, challenge, auth);
            log(req.method, '/mcp', 200, 'initialize attested + proxied');
          } catch (e) {
            const code = e && e.acsCode ? e.acsCode : 'managed_fail_closed';
            log(req.method, '/mcp', 503, `managed initialize fail-closed: ${code}`);
            if (!res.headersSent) return send(res, 503, { error: 'managed_authorization_unavailable', code });
            return res.destroy();
          }
          return;
        }
      }
      proxyMcp(req, res, body, auth);
      log(req.method, '/mcp', 200, 'proxied'); // status approximate; stream continues
      return;
    }

    // ---- Jace Commander MCP proxy (auth required; ACS-managed only) ----
    if (pathName === '/jc/mcp' && JC.enabled) {
      const authResult = checkAuthDetailed(req, JC_RESOURCE, JC_ISSUER);
      const auth = authResult.ok ? authResult.payload : null;
      if (!auth) {
        log(req.method, '/jc/mcp', bearerRejectionStatus(authResult.reason), `auth required (${authResult.reason})`);
        return rejectBearer(res, 'jc', authResult, JC_CHALLENGE());
      }
      let body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : null;
      if (req.method === 'POST') {
        const { isCall, parsed, hasBatchedCall } = isToolsCall(body);
        const jcClaims = noteClient('jc', JC, auth, req, parsed);
        if (hasBatchedCall) {
          // Fail closed: a batch would bypass per-call ACS issuance and
          // anti-spoof metadata stripping. Clients must send single requests.
          log(req.method, '/jc/mcp', 503, 'managed fail-closed: batched_tools_call');
          return send(res, 503, { error: 'managed_authorization_unavailable', code: 'batched_tools_call_rejected' });
        }
        if (isCall) {
          try {
            // Never issue or forward a JC capability to anything but the JC
            // bridge (e.g. JC_UPSTREAM mistakenly pointed at the DC bridge).
            const jcBridge = await fetchBridgeAuthority(JC_UPSTREAM);
            if (!jcBridge.ok || jcBridge.data?.variant !== 'jc') {
              throw Object.assign(new Error('jc upstream is not the Jace Commander bridge'), { acsCode: 'jc_bridge_mismatch' });
            }
            const jcToolName = typeof parsed?.params?.name === 'string' ? parsed.params.name : '';
            if (JC_LOCAL.enabled && JC_LOCAL.isLocal(jcToolName)) {
              // No ACS issuance; client-supplied authority metadata is still stripped.
              body = Buffer.from(JSON.stringify(stripAuthorityMeta(parsed)), 'utf8');
              log(req.method, '/jc/mcp', 200, `jc local: no ACS issuance for ${jcToolName}`);
            } else {
              const rewrite = capabilityTransport(JC, { identity: identityAttribution(auth, jcClaims), requestId: randId() });
              body = Buffer.from(JSON.stringify(await rewrite(parsed)), 'utf8');
            }
          } catch (e) {
            // Local preset: an unreachable ACS is the distinct, actionable ACS_UNAVAILABLE
            // (managed keeps acs_http_unreachable so its responses are unchanged).
            if (JC_LOCAL.enabled && e && e.acsCode === 'acs_http_unreachable') e.acsCode = 'ACS_UNAVAILABLE';
            const code = e && e.acsCode ? e.acsCode : 'managed_fail_closed';
            log(req.method, '/jc/mcp', 200, `managed fail-closed: ${code}`);
            return send(res, 200, managedToolErrorResponse(parsed, e));
          }
        }
      }
      proxyMcp(req, res, body, auth, { base: JC_UPSTREAM, pathname: '/mcp' });
      log(req.method, '/jc/mcp', 200, 'proxied');
      return;
    }

    log(req.method, pathName, 404);
    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    log(req.method, pathName, status, e && e.status ? 'rejected' : 'error');
    if (!res.headersSent) return jsonError(res, status, status === 413 ? 'payload_too_large' : 'server_error', status === 500 ? 'internal error' : String(e.message || 'error'));
    res.destroy();
  }
});

server.headersTimeout = 30_000;
server.requestTimeout = 0;           // SSE streams may be long-lived
server.keepAliveTimeout = 65_000;
server.maxHeadersCount = 100;
server.listen(PORT, '127.0.0.1', () => {
  console.log(`gateway: listening on 127.0.0.1:${PORT}`);
  console.log(`gateway: issuer=${ISSUER} resource=${RESOURCE} upstream=${UPSTREAM}${JC.enabled ? ` jc_resource=${JC_RESOURCE} jc_upstream=${JC_UPSTREAM}` : ''}`);
});
