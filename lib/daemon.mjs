import { setTimeout as delay } from 'node:timers/promises';
import { descriptor, freshCredential, socketUrl, verifySession } from './auth.mjs';
import { connectStream } from './protocol.mjs';
import { HoldController } from './inhibitor.mjs';
import { AppError, safeError, authError } from './errors.mjs';

export async function runDaemon({ config, credential, inhibitor, signal, log = console.error, status = async () => {},
  getDescriptor = descriptor, verify = verifySession, getSocketUrl = socketUrl, stream = connectStream, random = Math.random,
  refresh = freshCredential, saveCredential = async () => {} }) {
  const hold = new HoldController(inhibitor, config.disconnectGraceMs);
  const aborter = new AbortController();
  const combined = signal ? AbortSignal.any([signal, aborter.signal]) : aborter.signal;
  let failure = null;
  let current = { connected: false, activeThreads: 0, lastError: null, sequence: null };
  let lastHeld = false;
  let attempt = 0;
  let statusChain = Promise.resolve();
  let statusFailed = false;
  const publish = () => {
    const value = { ...current, held: inhibitor.active, updatedAt: new Date().toISOString() };
    // Status is informational: a full disk must not stop sleep inhibition. Log once per outage.
    statusChain = statusChain.then(() => status(value)).then(() => { statusFailed = false; }, error => {
      if (!statusFailed) log(`Cannot write private daemon status (${error?.code ?? 'unknown'}); continuing.`);
      statusFailed = true;
    });
  };
  const fail = error => { failure ??= error; aborter.abort(); };
  if (!credential.dpopKey) log(`This pairing cannot renew and expires ${new Date(credential.expiresAt).toISOString()}. Rerun the installer to pair with automatic renewal.`);
  // Renew the short-lived DPoP token before it expires, also while a socket stays open,
  // so the T3 session window keeps moving forward. One renewal runs at a time.
  let renewing = null;
  let renewRetryAt = 0;
  const ensureFresh = () => renewing ??= (async () => {
    try {
      const next = await refresh(config.server, credential, { signal: combined });
      if (next !== credential) {
        credential = next;
        // The previously saved token can still renew after a restart, so keep running.
        await saveCredential(next).catch(error => {
          if (error instanceof AppError && error.fatal) throw error;
          log(`Cannot save renewed credentials (${error?.code ?? 'unknown'}); continuing.`);
        });
      }
    } finally { renewing = null; }
  })();
  inhibitor.onLost = () => fail(new AppError('inhibitor', 'Sleep inhibitor exited unexpectedly; restarting the supervisor.'));
  const tick = async () => {
    try {
      if (!credential.dpopKey && credential.expiresAt <= Date.now()) { fail(authError()); return; }
      if (credential.dpopKey && !renewing && Date.now() >= renewRetryAt) {
        ensureFresh().catch(error => {
          if (combined.aborted) return;
          if (!(error instanceof AppError) || error.fatal) { fail(error); return; }
          renewRetryAt = Date.now() + 60000;
          log(safeError(error));
        });
      }
      await hold.reconcile();
      if (inhibitor.active !== lastHeld) {
        lastHeld = inhibitor.active;
        log(lastHeld ? 'Sleep inhibitor acquired.' : 'Sleep inhibitor released.');
      }
      publish();
    } catch (error) { fail(error); }
  };
  const ticker = setInterval(tick, 500);
  try {
    publish();
    while (!combined.aborted) {
      let synchronized = false;
      try {
        const environment = await getDescriptor(config.server, { signal: combined });
        if (environment.environmentId !== credential.environmentId) throw new AppError('environment', 'The local T3 environment changed. Run pair again for this environment.', true);
        await ensureFresh();
        await verify(config.server, credential, { signal: combined });
        const url = await getSocketUrl(config.server, credential, { signal: combined });
        await stream(url, { signal: combined, onState: state => {
          if (combined.aborted) return;
          if (!synchronized) { log('T3 shell snapshot synchronized.'); synchronized = true; attempt = 0; }
          current = { connected: true, activeThreads: state.activeCount, threadStates: state.threadStates ?? null, sequence: state.sequence, lastError: null };
          hold.commit(state.activeCount);
          void tick();
        } });
        if (!combined.aborted) throw new AppError('network', 'T3 status stream ended; reconnecting.');
      } catch (error) {
        if (combined.aborted) break;
        current = { ...current, connected: false, lastError: error instanceof AppError ? error.code : 'unknown' };
        if (error instanceof AppError && error.fatal) throw error;
        hold.disconnect();
        log(safeError(error));
        await tick();
        // Never reset the disconnect deadline on failed reconnects. A partial
        // snapshot is not recovery; only a synchronized snapshot is recovery.
        const backoff = Math.min(config.reconnectMaxMs, config.reconnectMinMs * 2 ** Math.min(attempt++, 16));
        await delay(Math.round(backoff * (0.8 + random() * 0.2)), undefined, { signal: combined }).catch(() => {});
      }
    }
    if (failure) throw failure;
  } catch (error) {
    current.lastError = error instanceof AppError ? error.code : 'unknown';
    throw error;
  } finally {
    clearInterval(ticker);
    aborter.abort();
    await hold.stop();
    current.connected = false;
    current.activeThreads = 0;
    current.threadStates = null;
    publish();
    await statusChain;
    log('Supervisor stopped; sleep inhibitor released.');
  }
}
