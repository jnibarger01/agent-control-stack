// Opt-in Gemini OAuth callback policy for the DC2 lane.
//
// Gemini's MCP OAuth uses a shared Google redirect host with a per-project path:
//   https://oauth-redirect.googleusercontent.com/r/<project>
//   https://oauth-redirect.googleusercontent.com/a/<project>
// (plus the -test and -sandbox host variants). The project segment is not known in
// advance, so an exact registered-URI match cannot be configured for it.
//
// This policy is deliberately narrow and off by default:
//   - only the three exact Google hosts, HTTPS, no port, no userinfo, no query, no fragment;
//   - only /r/<segment> or /a/<segment>, one segment, unreserved characters only;
//   - no percent-encoding, backslash, whitespace or control character anywhere;
//   - the canonical URL serialization must equal the input, so case, dot-segment or
//     encoding normalization cannot hide a different destination.
// Everything that does not match keeps the existing exact-match / loopback rules.
export const GEMINI_CALLBACK_HOSTS = Object.freeze([
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
]);

const SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
const FORBIDDEN_RE = /[?#@%\\\s]/;

function hasControlCharacter(raw) {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** True only for a canonical Gemini callback URI when the policy is explicitly enabled. */
export function geminiCallbackAllowed(raw, { enabled = false, hosts = GEMINI_CALLBACK_HOSTS } = {}) {
  if (enabled !== true) return false;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  if (FORBIDDEN_RE.test(raw) || hasControlCharacter(raw)) return false;
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.port !== '') return false;
  if (u.username || u.password) return false;
  if (u.search || u.hash) return false;
  if (!hosts.includes(u.hostname)) return false;
  const m = /^\/(r|a)\/([^/]+)$/.exec(u.pathname);
  if (!m) return false;
  const segment = m[2];
  if (!SEGMENT_RE.test(segment) || segment === '.' || segment === '..') return false;
  if (decodeURIComponent(segment) !== segment) return false;
  return u.toString() === raw;
}
