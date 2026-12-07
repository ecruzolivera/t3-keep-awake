import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { AppError, authError, protocolError } from './errors.mjs';

const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
// T3 issues one-hour DPoP tokens whose session renews for 30 days from each renewal.
const RENEW_BEFORE_MS = 10 * 60 * 1000;
const base64url = value => Buffer.from(value).toString('base64url');

export function createDpopKey() {
  const { kty, crv, x, y, d } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  return { kty, crv, x, y, d };
}
// RFC 9449 proof: ES256 over the request method and URL without query, bound to the token when one is sent.
export function dpopProof(key, method, url, accessToken) {
  const htu = new URL(url); htu.search = ''; htu.hash = '';
  const header = base64url(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: key.kty, crv: key.crv, x: key.x, y: key.y } }));
  const payload = base64url(JSON.stringify({ htm: method, htu: htu.href, jti: randomUUID(), iat: Math.floor(Date.now() / 1000),
    ...(accessToken ? { ath: createHash('sha256').update(accessToken).digest('base64url') } : {}) }));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: createPrivateKey({ key, format: 'jwk' }), dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

export async function requestJson(server, path, { method = 'GET', token, dpopKey, body, signal, fetchImpl = fetch } = {}) {
  let response;
  const url = new URL(path, server);
  const authorization = token ? { Authorization: `${dpopKey ? 'DPoP' : 'Bearer'} ${token}` } : {};
  try {
    response = await fetchImpl(url, {
      method, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      headers: { 'x-t3-orchestration-protocol': '2', ...authorization, ...(dpopKey ? { DPoP: dpopProof(dpopKey, method, url, token) } : {}),
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      ...(body ? { body } : {}),
    });
  } catch { throw new AppError('network', 'Local T3 HTTP connection failed; retrying with bounded backoff.'); }
  if ([400, 401, 403].includes(response.status)) throw authError();
  if (response.status === 426) throw protocolError();
  if (!response.ok) throw new AppError(`http-${response.status}`, 'Local T3 endpoint unavailable; verify compatibility and server availability.');
  try { return await response.json(); } catch { throw protocolError(); }
}
export function checkScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== 'orchestration:read') {
    throw new AppError('scope', 'Expected exactly orchestration:read permission; create a narrowly scoped pairing and pair again.', true);
  }
}
export async function descriptor(server, options = {}) {
  const value = await requestJson(server, '/.well-known/t3/environment', options);
  if (value.orchestrationProtocolVersion !== 2 || typeof value.environmentId !== 'string' || value.platform?.os !== 'linux') throw protocolError();
  return value;
}
function issuedToken(result) {
  if (result.token_type !== 'DPoP' || typeof result.access_token !== 'string' || !result.access_token || !Number.isFinite(result.expires_in) || result.expires_in <= 0) throw protocolError();
  checkScopes(result.scope?.split(/\s+/));
  return { accessToken: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 };
}
export async function pair(server, bootstrap, options = {}) {
  const environment = await descriptor(server, options);
  // A DPoP-bound pairing renews itself; a Bearer pairing dies after 30 days.
  const dpopKey = createDpopKey();
  const result = await requestJson(server, '/oauth/token', {
    ...options, method: 'POST', dpopKey, body: new URLSearchParams({
      grant_type: TOKEN_EXCHANGE,
      subject_token: bootstrap,
      subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap',
      requested_token_type: ACCESS_TOKEN_TYPE,
      scope: 'orchestration:read', client_label: 't3-keep-awake', client_device_type: 'bot', client_os: 'linux',
    }),
  });
  const credential = { server, environmentId: environment.environmentId, ...issuedToken(result), dpopKey };
  await verifySession(server, credential, options);
  return credential;
}
/** Returns the same credential when no renewal is due; legacy Bearer credentials cannot renew. */
export async function freshCredential(server, credential, options = {}) {
  if (!credential.dpopKey || credential.expiresAt - Date.now() > RENEW_BEFORE_MS) return credential;
  // T3 accepts an expired access token here while its session is within the renewal window.
  const result = await requestJson(server, '/oauth/token', {
    ...options, method: 'POST', dpopKey: credential.dpopKey, body: new URLSearchParams({
      grant_type: TOKEN_EXCHANGE, subject_token: credential.accessToken,
      subject_token_type: ACCESS_TOKEN_TYPE, requested_token_type: ACCESS_TOKEN_TYPE,
    }),
  });
  return { ...credential, ...issuedToken(result) };
}
export async function verifySession(server, credential, options = {}) {
  if (credential.expiresAt <= Date.now()) throw authError();
  const session = await requestJson(server, '/api/auth/session', { ...options, token: credential.accessToken, dpopKey: credential.dpopKey });
  if (session.authenticated !== true) throw authError();
  checkScopes(session.permissions ?? session.scopes);
  return session;
}
export async function socketUrl(server, credential, options = {}) {
  if (credential.expiresAt <= Date.now()) throw authError();
  let ticket;
  try {
    ticket = await requestJson(server, '/api/auth/websocket-ticket/rpc', { ...options, method: 'POST', token: credential.accessToken, dpopKey: credential.dpopKey });
  } catch (error) {
    if (error.code !== 'http-404') throw error;
    ticket = await requestJson(server, '/api/auth/websocket-ticket', { ...options, method: 'POST', token: credential.accessToken, dpopKey: credential.dpopKey });
  }
  if (typeof ticket.ticket !== 'string' || !ticket.ticket || !Number.isFinite(Date.parse(ticket.expiresAt)) || Date.parse(ticket.expiresAt) <= Date.now()) throw protocolError();
  const url = new URL('/ws', server);
  // A WebSocket cannot send headers, so the upgrade proof names the HTTP URL and rides in the query.
  const proof = credential.dpopKey ? dpopProof(credential.dpopKey, 'GET', url, ticket.ticket) : null;
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('orchestrationProtocol', '2');
  url.searchParams.set('wsTicket', ticket.ticket);
  if (proof) url.searchParams.set('dpop', proof);
  return url;
}
