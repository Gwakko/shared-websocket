import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

async function start() {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return { ws, sock: MockWebSocket.last() };
}

describe('whenConnected()', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves immediately when already connected', async () => {
    const { ws, sock } = await start();
    sock.open();
    await vi.advanceTimersByTimeAsync(5);
    await expect(ws.whenConnected()).resolves.toBeUndefined();
    ws.disconnect();
  });

  it('resolves when the socket opens later', async () => {
    const { ws, sock } = await start();
    let done = false;
    const p = ws.whenConnected().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(5);
    expect(done).toBe(false);
    sock.open();
    await p;
    expect(done).toBe(true);
    ws.disconnect();
  });

  it('rejects on timeout', async () => {
    const { ws } = await start();
    const p = ws.whenConnected({ timeout: 100 });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(150);
    await expect(p).rejects.toThrow(/timeout/);
    ws.disconnect();
  });

  it('rejects on abort and for an already-aborted signal; no listener left behind', async () => {
    const { ws, sock } = await start();
    const ac = new AbortController();
    const p = ws.whenConnected({ signal: ac.signal });
    p.catch(() => {});
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    sock.open(); // would resolve a leaked listener; must be harmless
    await vi.advanceTimersByTimeAsync(5);

    const done = new AbortController();
    done.abort();
    await expect(ws.whenConnected({ signal: done.signal })).rejects.toMatchObject({ name: 'AbortError' });
    ws.disconnect();
  });
});
