// Synthetic, privacy-safe V2 wire fixtures. Field names verified against T3
// 310a0d5 contracts/orchestrationV2.ts and Effect 4.1.2 RpcMessage.ts.
export const thread = (id, overrides = {}) => ({
  id, status: 'idle', activeRunId: null, activityRunStatus: null,
  pendingRuntimeRequest: null, pendingBackgroundTasks: [], deletedAt: null,
  ...overrides,
});
export const snapshot = (threads = [], sequence = 1) => ({ kind: 'snapshot', snapshot: {
  schemaVersion: 2, snapshotSequence: sequence, projects: [], threads, archivedThreads: [],
} });
export const synchronized = { kind: 'synchronized' };
export const update = (value, sequence = 2) => ({ kind: 'thread.updated', sequence, location: 'active', thread: value });
export const chunk = values => ({ _tag: 'Chunk', requestId: 'shell', values });
export class FakeSocket extends EventTarget {
  static instances = [];
  readyState = 0;
  sent = [];
  constructor(url) {
    super(); this.url = url; FakeSocket.instances.push(this);
    queueMicrotask(() => { if (this.readyState === 3) return; this.readyState = 1; this.dispatchEvent(new Event('open')); });
  }
  send(value) { this.sent.push(JSON.parse(value)); }
  receive(value) { this.dispatchEvent(new MessageEvent('message', { data: typeof value === 'string' ? value : JSON.stringify(value) })); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
}
export const turn = () => new Promise(resolve => setImmediate(resolve));
// Independent RFC 9449 check of a DPoP proof, mirroring T3's verifyDpopProof.
import { createHash, createPublicKey, verify } from 'node:crypto';
export function checkProof(proof, { method, url, accessToken }) {
  const [header, payload, signature] = proof.split('.');
  const h = JSON.parse(Buffer.from(header, 'base64url')); const p = JSON.parse(Buffer.from(payload, 'base64url'));
  if (h.typ !== 'dpop+jwt' || h.alg !== 'ES256' || h.jwk.d !== undefined) return false;
  if (p.htm !== method || p.htu !== url || !p.jti || Math.abs(p.iat - Date.now() / 1000) > 300) return false;
  if ((p.ath ?? null) !== (accessToken ? createHash('sha256').update(accessToken).digest('base64url') : null)) return false;
  return verify('sha256', Buffer.from(`${header}.${payload}`), { key: createPublicKey({ key: h.jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
}
