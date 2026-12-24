import test from 'node:test';
import assert from 'node:assert/strict';
import { pair, socketUrl, verifySession, requestJson, freshCredential, createDpopKey } from '../lib/auth.mjs';
import { checkProof } from './fixtures.mjs';
import { safeError, errorCode } from '../lib/errors.mjs';
const server = 'http://127.0.0.1:12345';
const environment = { environmentId: 'env', platform: { os: 'linux' }, orchestrationProtocolVersion: 2, serverVersion: '0.1.7' };
const token = { token_type: 'DPoP', access_token: 'PRIVATE-TOKEN', expires_in: 1000, scope: 'orchestration:read' };
const credential = { accessToken: 'PRIVATE-TOKEN', expiresAt: Date.now() + 100000 };
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });

test('pair requests narrow scope, consumes bootstrap once, verifies effective permissions', async () => {
  const calls = [];
  const results = [environment, token, { authenticated: true, permissions: ['orchestration:read'] }];
  const value = await pair(server, 'PRIVATE-BOOTSTRAP', { fetchImpl: async (url, options) => { calls.push({ url, options }); return response(results.shift()); } });
  assert.equal(value.environmentId, 'env');
  assert.equal(value.accessToken, token.access_token);
  assert.equal(calls[1].options.body.get('scope'), 'orchestration:read');
  assert.equal(calls[1].options.body.get('subject_token'), 'PRIVATE-BOOTSTRAP');
  assert.ok(checkProof(calls[1].options.headers.DPoP, { method: 'POST', url: `${server}/oauth/token` }));
  assert.equal(calls[1].options.headers.Authorization, undefined);
  assert.equal(calls[2].options.headers.Authorization, 'DPoP PRIVATE-TOKEN');
  assert.ok(checkProof(calls[2].options.headers.DPoP, { method: 'GET', url: `${server}/api/auth/session`, accessToken: 'PRIVATE-TOKEN' }));
  assert.equal(typeof value.dpopKey.d, 'string');
  assert.equal(calls[1].options.redirect, 'error');
  assert.equal(JSON.stringify(value).includes('PRIVATE-BOOTSTRAP'), false);
});
test('reject broader grants even if server ignores requested scope', async () => {
  const results = [environment, { ...token, scope: 'orchestration:read filesystem:read' }];
  await assert.rejects(pair(server, 'secret', { fetchImpl: async () => response(results.shift()) }), { code: 'scope' });
});
test('session uses permissions rather than legacy compatibility scopes', async () => {
  await assert.rejects(verifySession(server, credential, { fetchImpl: async () => response({ authenticated: true, scopes: ['orchestration:read'], permissions: ['orchestration:read', 'filesystem:read'] }) }), { code: 'scope' });
});
test('auth expiry/revocation is actionable and response secrets never appear in errors', async () => {
  await assert.rejects(verifySession(server, { ...credential, expiresAt: 0 }), { code: 'auth', fatal: true });
  try { await requestJson(server, '/oauth/token', { fetchImpl: async () => response({ error: 'PRIVATE-TOKEN' }, 401) }); assert.fail(); }
  catch (error) { assert.equal(error.code, 'auth'); assert.equal(safeError(error).includes('PRIVATE'), false); }
});
test('RPC ticket audience endpoint falls back only on 404; URL carries protocol 2', async () => {
  const calls = [];
  const url = await socketUrl(server, credential, { fetchImpl: async url => {
    calls.push(url.pathname);
    return calls.length === 1 ? response({}, 404) : response({ ticket: 'PRIVATE-TICKET', expiresAt: new Date(Date.now() + 60000).toISOString() });
  } });
  assert.deepEqual(calls, ['/api/auth/websocket-ticket/rpc', '/api/auth/websocket-ticket']);
  assert.equal(url.protocol, 'ws:');
  assert.equal(url.searchParams.get('orchestrationProtocol'), '2');
  assert.equal(url.searchParams.get('wsTicket'), 'PRIVATE-TICKET');
});
test('reject Bearer tokens when a proof-bound token was requested', async () => {
  const results = [environment, { ...token, token_type: 'Bearer' }];
  await assert.rejects(pair(server, 'secret', { fetchImpl: async () => response(results.shift()) }), { code: 'protocol' });
});
test('DPoP credentials renew shortly before expiry, keep their key, and bind the socket upgrade', async () => {
  const dpopKey = createDpopKey();
  const live = { ...credential, dpopKey, expiresAt: Date.now() + 3600000 };
  assert.equal(await freshCredential(server, live, { fetchImpl: async () => assert.fail('not due') }), live);
  const calls = [];
  const renewed = await freshCredential(server, { ...live, expiresAt: 0 }, { fetchImpl: async (url, options) => {
    calls.push(options); return response({ ...token, access_token: 'PRIVATE-RENEWED', expires_in: 3600 });
  } });
  assert.equal(renewed.accessToken, 'PRIVATE-RENEWED'); assert.equal(renewed.dpopKey, dpopKey); assert.ok(renewed.expiresAt > Date.now() + 3500000);
  assert.equal(calls[0].body.get('subject_token'), 'PRIVATE-TOKEN');
  assert.equal(calls[0].body.get('subject_token_type'), 'urn:ietf:params:oauth:token-type:access_token');
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.ok(checkProof(calls[0].headers.DPoP, { method: 'POST', url: `${server}/oauth/token` }));
  const url = await socketUrl(server, live, { fetchImpl: async (target, options) => {
    assert.ok(checkProof(options.headers.DPoP, { method: 'POST', url: `${server}/api/auth/websocket-ticket/rpc`, accessToken: 'PRIVATE-TOKEN' }));
    return response({ ticket: 'PRIVATE-TICKET', expiresAt: new Date(Date.now() + 60000).toISOString() });
  } });
  assert.ok(checkProof(url.searchParams.get('dpop'), { method: 'GET', url: `${server}/ws`, accessToken: 'PRIVATE-TICKET' }));
});
test('unexpected errors expose only well-formed codes', () => {
  const error = Object.assign(new Error('PRIVATE'), { code: 'ENOSPC' });
  assert.match(safeError(error), /\(ENOSPC\)/);
  assert.equal(safeError(error).includes('PRIVATE'), false);
  assert.equal(errorCode({ code: 'http://PRIVATE' }), 'unknown');
  assert.equal(errorCode(undefined), 'unknown');
});
