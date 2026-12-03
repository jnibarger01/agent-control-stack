/**
 * Authentication health on the managed edge lanes: why a credential was refused, and what a refresh outcome means.
 *
 * Pure functions (no I/O, no clock, no globals) so the OAuth behaviour is unit-testable without booting server.js.
 * Nothing here grants authority. A reason is only ever used to (a) pick the RFC 6750 challenge and (b) tell ACS,
 * for Mission Control, that a client needs to reconnect.
 */
import crypto from "node:crypto";
import { sanitizeClaim } from "./client-attribution.js";

/**
 * A refresh that arrives this soon after the token was rotated is almost certainly a double-submitted request from a client
 * that already holds the successor, not a lost authorization. It is refused like any reuse but is not reported as a problem.
 */
export const DUPLICATE_REFRESH_WINDOW_S = 10;

export const equalSecrets = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length === 0 || b.length === 0) return false;
  const x = crypto.createHash("sha256").update(a).digest();
  const y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
};

/**
 * Classify the Authorization header of a request. `clientId`/`subject` are returned only when the HMAC signature
 * verified, so a forged or garbage token can never be attributed to (or flag) a real client.
 */
export function classifyBearer(header, { signingKey, issuer, resource, nowSec }) {
  return classifyTokenAuth(header, { signingKey, issuer, resource, nowSec, allowedSchemes: ["bearer"] });
}

export function classifyTokenAuth(
  header,
  { signingKey, issuer, resource, nowSec, allowedSchemes = ["bearer", "dpop"] },
) {
  const match = typeof header === "string" ? /^(Bearer|DPoP)\s+(\S+)\s*$/i.exec(header) : null;
  if (!match) return { ok: false, reason: "missing" };
  const scheme = match[1].toLowerCase();
  if (!allowedSchemes.includes(scheme)) return { ok: false, reason: "missing" };
  const token = match[2];
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return { ok: false, scheme, reason: "malformed" };
  const [h, p, sig] = parts;
  let payload;
  try {
    const expected = crypto.createHmac("sha256", signingKey).update(`${h}.${p}`).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, scheme, reason: "bad_signature" };
    payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object") return { ok: false, scheme, reason: "malformed" };
  } catch {
    return { ok: false, scheme, reason: "malformed" };
  }
  const identity = {
    ...(typeof payload.client_id === "string" ? { clientId: payload.client_id } : {}),
    ...(typeof payload.sub === "string" ? { subject: payload.sub } : {})
  };
  if (typeof payload.exp !== "number") return { ok: false, scheme, reason: "malformed", ...identity };
  // Lane first: an expired token minted for the OTHER lane must not be reported as an expiry on this one.
  if (payload.iss !== issuer) return { ok: false, scheme, reason: "wrong_issuer", ...identity };
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(resource)) return { ok: false, scheme, reason: "wrong_audience", ...identity };
  // The resource advertises the `mcp` scope. A token that does not carry it (for example an identity-only grant from
  // `openid email profile` consent) must not authorize this resource, whatever its signature says.
  const scopes = typeof payload.scope === "string" ? payload.scope.split(" ") : [];
  if (!scopes.includes(REQUIRED_SCOPE)) return { ok: false, scheme, reason: "insufficient_scope", ...identity };
  if (payload.exp < nowSec) return { ok: false, scheme, reason: "expired", ...identity };
  return { ok: true, scheme, token, payload };
}

const REQUIRED_SCOPE = "mcp";

const DESCRIPTIONS = {
  insufficient_scope: "the access token does not carry the mcp scope",
  expired: "the access token expired",
  wrong_audience: "the access token is for a different resource",
  wrong_issuer: "the access token was issued by a different server",
  bad_signature: "the access token is not valid",
  malformed: "the access token is not valid",
  dpop_required: "DPoP authentication is required for this token",
  dpop_invalid: "DPoP proof is invalid",
  dpop_replay: "DPoP proof jti has already been used",
  device_revoked: "the device has been revoked",
  use_dpop_nonce: "DPoP nonce required",
};

/**
 * RFC 6750 section 3.1: a request with no credential gets a bare challenge (no `error`) so the client starts a fresh
 * sign-in; a presented-but-unusable token gets `error="invalid_token"` so the client refreshes or reconnects.
 * The description is fixed text and never echoes token material.
 */
export function bearerChallenge(base, reason) {
  if (reason === "missing" || !DESCRIPTIONS[reason]) return base;
  const error = reason === "insufficient_scope" ? "insufficient_scope" : "invalid_token";
  return `${base}, error="${error}", error_description="${DESCRIPTIONS[reason]}"`;
}

/**
 * RFC 6750 section 3.1: a valid token that lacks the required scope is a 403, so an MCP client steps up its scopes
 * instead of refreshing the same grant. Every other rejection is a 401.
 */
export function bearerRejectionStatus(reason) {
  return reason === "insufficient_scope" ? 403 : 401;
}

export function dpopChallenge(base, reason) {
  if (reason === "missing" || !DESCRIPTIONS[reason]) return base;
  const error = reason === "use_dpop_nonce" ? "use_dpop_nonce" : "invalid_token";
  return `${base}, error="${error}", error_description="${DESCRIPTIONS[reason]}"`;
}

/**
 * Decide what a presented refresh token means.
 *
 * Rotation is strict: a token that was already used is never accepted again, and nothing about a previous response is
 * ever stored or re-served (an earlier opt-in "idempotent retry" cached live tokens at rest and was removed).
 *
 * @returns {{ok:true, record:object} | {ok:false, reason:string, clientId?:string}}
 */
export function resolveRefresh(records, token, nowSec, options = {}) {
  // Own properties only: "__proto__" / "constructor" must not resolve to a record.
  const record = typeof token === "string" && Object.hasOwn(records, token) ? records[token] : undefined;
  if (!record || typeof record !== "object") return { ok: false, reason: "refresh_unknown" };
  const clientId = record.client_id;
  // RFC 6749 section 6: the token is bound to the client it was issued to. A different client_id is not an event about
  // the real client (anyone holding a token could send it), so it is rejected and left unattributed.
  if (typeof options.presentedClientId === "string" && options.presentedClientId !== clientId) {
    return { ok: false, reason: "client_mismatch" };
  }
  const confidential = typeof options.clientSecret === "string" && options.clientSecret.length > 0;
  if (confidential && !equalSecrets(options.clientSecret, options.presentedSecret)) {
    return { ok: false, reason: "invalid_client", clientId };
  }
  // Only after the caller has proven it is the client may the record's state (revoked / expired) be revealed or reported.
  if (record.revoked) return { ok: false, reason: "revoked", clientId };
  if (typeof record.exp !== "number" || record.exp < nowSec) return { ok: false, reason: "refresh_expired", clientId };
  if (record.active) return { ok: true, record };
  // The token was already rotated. If its successor has itself been used, the client demonstrably holds and uses a
  // working credential, so this is a stale duplicate (a double-submitted refresh), not a lost authorization: refuse it,
  // but do not call it a problem with the client. If the successor is still unused we cannot tell a duplicate request
  // from a client that lost the response, so it stays `refresh_reused`.
  const successor = typeof record.successor === "string" && Object.hasOwn(records, record.successor) ? records[record.successor] : undefined;
  if (successor && successor.active === false) return { ok: false, reason: "refresh_superseded", clientId };
  if (typeof record.rotatedAt === "number" && nowSec - record.rotatedAt <= DUPLICATE_REFRESH_WINDOW_S) {
    return { ok: false, reason: "refresh_superseded", clientId };
  }
  return { ok: false, reason: "refresh_reused", clientId };
}

/**
 * Refresh refusals worth telling ACS about: the client's own authorization is gone. A wrong secret, a mismatched client_id and
 * stale duplicates describe the CALLER (anyone holding a leaked token can cause them), so they are logged but never reported,
 * which keeps a stranger from flagging the real client.
 */
export const REPORTABLE_REFRESH_FAILURES = new Set(["refresh_expired", "refresh_reused", "revoked"]);

/** Map an edge-side reason to the ACS auth-event vocabulary. `refresh_unknown` is ACS's `refresh_rejected`. */
export function acsReason(reason) {
  if (reason === "refresh_unknown") return "refresh_rejected";
  if (reason === "expired") return "access_token_expired";
  return reason;
}

/**
 * Reports authentication outcomes to ACS (`POST /mcp-clients/auth-event`). `post(path, body)` is injected.
 * Never throws or rejects, never delays a request (callers do not await it), and a failure only ever drops an event:
 * under-reporting can hide a problem for a while, but it can never invent a reauthentication requirement.
 * Disabled (a no-op) unless `enabled`. This is the only thing ACS_MCP_AUTH_EVENTS controls.
 */
export function createAuthEventReporter({ enabled = false, post, timeoutMs = 1_500, throttleMs = 60_000, now = Date.now, onError = () => {} }) {
  const last = new Map();
  const stats = { sent: 0, throttled: 0, failed: 0, disabled: 0 };
  async function report({ lane, identity, kind, reason, refreshExpiresAt, family }) {
    try {
      if (!enabled) {
        stats.disabled += 1;
        return false;
      }
      const clientId = identity && typeof identity.clientId === "string" ? identity.clientId : "";
      if (!clientId) return false;
      const subject = sanitizeClaim(identity.subject, 128);
      const mapped = reason ? acsReason(reason) : undefined;
      const observedAt = new Date(now()).toISOString();
      // Success is always worth sending; a repeated identical rejection is throttled.
      const key = JSON.stringify([lane, clientId, family ?? "", kind, mapped ?? ""]);
      const t = now();
      if (kind === "token_rejected" || kind === "refresh_failed") {
        const previous = last.get(key);
        if (previous !== undefined && t - previous < throttleMs) {
          stats.throttled += 1;
          return false;
        }
        last.set(key, t);
        if (last.size > 2_000) for (const [k, at] of last) if (t - at > throttleMs) last.delete(k);
      }
      const payload = {
        lane,
        clientId,
        ...(subject ? { subject } : {}),
        kind,
        ...(mapped ? { reason: mapped } : {}),
        ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
        ...(family ? { family: sanitizeClaim(family, 64) } : {}),
        observedAt
      };
      const result = await Promise.race([
        post("/mcp-clients/auth-event", payload),
        new Promise((_, reject) => setTimeout(() => reject(new Error("auth-event timeout")), timeoutMs).unref())
      ]);
      if (result && typeof result.status === "number" && result.status >= 400) throw new Error(`acs_http_${result.status}`);
      stats.sent += 1;
      return true;
    } catch (error) {
      stats.failed += 1;
      try {
        onError(error);
      } catch {
        /* reporting must never throw */
      }
      return false;
    }
  }
  return { report, stats };
}
