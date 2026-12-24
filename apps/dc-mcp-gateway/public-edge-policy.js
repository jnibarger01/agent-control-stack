// Public HTTPS ingress policy. This must run in front of the OAuth gateway,
// not be implemented as a broad "/" Tailscale Funnel reverse proxy.
const discovery = new Set([
  '/.well-known/oauth-protected-resource/jc/mcp',
  '/.well-known/oauth-authorization-server/jc',
  '/jc/.well-known/oauth-authorization-server',
  '/jc/.well-known/openid-configuration'
]);
const dc2Discovery = new Set([
  '/.well-known/oauth-protected-resource/dc2/mcp',
  '/.well-known/oauth-authorization-server/dc2',
  '/dc2/.well-known/oauth-authorization-server',
  '/dc2/.well-known/openid-configuration'
]);
function unique(params, key) {
  const values = params.getAll(key);
  return values.length === 1 ? values[0] : null;
}
function parseSafeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') ||
      rawUrl.includes('#') || rawUrl.includes('\\') ||
      [...rawUrl].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127) || /%0[ad]/i.test(rawUrl) ||
      /%(?![0-9a-f]{2})/i.test(rawUrl)) return null;
  const pathname = rawUrl.split('?')[0];
  // Compare raw paths, never decoded or normalized equivalents.
  if (!/^\/[A-Za-z0-9/._-]+$/.test(pathname) ||
      pathname.includes('//') || pathname.includes('/./') ||
      pathname.includes('/../') || pathname.endsWith('/.') ||
      pathname.endsWith('/..')) return null;
  let params;
  try { params = new URL(rawUrl, 'http://127.0.0.1').searchParams; }
  catch { return null; }
  return { pathname, params };
}
export function allowedPublicRoute(method, rawUrl, body = '', jcResource) {
  const parsed = parseSafeUrl(rawUrl);
  if (!parsed) return false;
  const { pathname, params } = parsed;
  if (method === 'GET' && discovery.has(pathname) && params.size === 0) return true;
  if (pathname === '/jc/mcp') return ['GET', 'POST', 'DELETE'].includes(method);
  if (method === 'POST' && pathname === '/authorize/consent') {
    if (params.size !== 0 || typeof body !== 'string' || body.length > 65536) return false;
    const form = new URLSearchParams(body);
    return unique(form, 'resource') === jcResource;
  }
  if (method === 'GET' && pathname === '/authorize' ||
      method === 'POST' && (pathname === '/token' || pathname === '/register')) {
    return unique(params, 'oauth_lane') === 'jc' &&
      unique(params, 'resource') === jcResource;
  }
  return false;
}
export function allowedDc2PublicRoute(method, rawUrl, body = '', dc2Resource) {
  const parsed = parseSafeUrl(rawUrl);
  if (!parsed) return false;
  const { pathname, params } = parsed;
  if (method === 'GET' && dc2Discovery.has(pathname) && params.size === 0) return true;
  if (pathname === '/dc2/mcp') return ['GET', 'POST', 'DELETE'].includes(method);
  if (method === 'POST' && pathname === '/authorize/consent') {
    if (params.size !== 0 || typeof body !== 'string' || body.length > 65536) return false;
    const form = new URLSearchParams(body);
    return unique(form, 'resource') === dc2Resource;
  }
  if (method === 'GET' && pathname === '/dc2/authorize') {
    // Discovery advertises /dc2/authorize without oauth_lane. The path itself
    // selects the DC2 lane; optional lane/resource params must still bind to DC2.
    if (params.has('oauth_lane') && unique(params, 'oauth_lane') !== 'dc2') return false;
    if (params.has('resource') && unique(params, 'resource') !== dc2Resource) return false;
    return true;
  }
  if (method === 'GET' && pathname === '/authorize' ||
      method === 'POST' && (pathname === '/token' || pathname === '/register' || pathname === '/revoke')) {
    return unique(params, 'oauth_lane') === 'dc2' &&
      unique(params, 'resource') === dc2Resource;
  }
  return false;
}
