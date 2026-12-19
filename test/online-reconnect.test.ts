import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

function makeWindowMock() {
  const listeners: Record<string, Set<(e: unknown) => void>> = {};
  return {
    addEventListener(type: string, fn: (e: unknown) => void, opts?: { signal?: AbortSignal }) {
      (listeners[type] ??= new Set()).add(fn);
      opts?.signal?.addEventListener('abort', () => listeners[type]?.delete(fn));
    },
    removeEventListener() {},
    dispatch(type: string) {
      listeners[type]?.forEach((fn) => fn({}));
    },
  };
}

async function makeLeader(opts: Record<string, unknown> = {}) {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50, ...opts });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  await vi.advanceTimersByTimeAsync(5);
  return { ws, sock };
}

describe('reconnect on `online`', () => {
  let win: ReturnType<typeof makeWindowMock>;
  beforeEach(() => {
    vi.useFakeTimers();
    win = makeWindowMock();
    (globalThis as { window?: unknown }).window = win;
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { window?: unknown }).window;
  });

  it('reconnects at once instead of waiting for the backoff timer', async () => {
    const { ws, sock } = await makeLeader({ reconnectMaxDelay: 60_000 });
    sock.serverClose(1006);
    await vi.advanceTimersByTimeAsync(10);
    expect(ws.connectionState).toBe('reconnecting');
    const before = MockWebSocket.instances.length;

    win.dispatch('online');
    await vi.advanceTimersByTimeAsync(10);
    expect(MockWebSocket.instances.length).toBe(before + 1);
    ws.disconnect();
  });

  it('does nothing while connected', async () => {
    const { ws } = await makeLeader();
    const before = MockWebSocket.instances.length;
    win.dispatch('online');
    await vi.advanceTimersByTimeAsync(10);
    expect(MockWebSocket.instances.length).toBe(before);
    ws.disconnect();
  });

  it('does nothing after an explicit disconnect', async () => {
    const { ws } = await makeLeader();
    ws.disconnect();
    const before = MockWebSocket.instances.length;
    win.dispatch('online');
    await vi.advanceTimersByTimeAsync(10);
    expect(MockWebSocket.instances.length).toBe(before);
  });

  it('can be switched off with reconnectOnOnline: false', async () => {
    const { ws, sock } = await makeLeader({ reconnectOnOnline: false, reconnectMaxDelay: 60_000 });
    sock.serverClose(1006);
    await vi.advanceTimersByTimeAsync(10);
    const before = MockWebSocket.instances.length;
    win.dispatch('online');
    await vi.advanceTimersByTimeAsync(10);
    expect(MockWebSocket.instances.length).toBe(before);
    ws.disconnect();
  });
});
