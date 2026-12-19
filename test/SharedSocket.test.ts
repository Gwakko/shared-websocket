import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedSocket } from '../src/SharedSocket';
import { MockWebSocket } from './mocks/websocket';

describe('SharedSocket — heartbeat liveness watchdog', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends pings while the connection is alive', async () => {
    const s = new SharedSocket('wss://x', { heartbeatInterval: 1000, heartbeatTimeout: 2500 });
    await s.connect();
    MockWebSocket.last().open();

    await vi.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.last().sent.length).toBe(1); // one ping, still alive

    s[Symbol.dispose]();
  });

  it('force-reconnects when nothing inbound arrives within heartbeatTimeout', async () => {
    const s = new SharedSocket('wss://x', { heartbeatInterval: 1000, heartbeatTimeout: 2500, reconnect: true });
    await s.connect();
    MockWebSocket.last().open();
    expect(MockWebSocket.instances.length).toBe(1);

    // 1000ms & 2000ms ticks: still within window → ping. 3000ms: silent past
    // the 2500ms window → reconnect (a fresh socket is created).
    await vi.advanceTimersByTimeAsync(3000);
    expect(MockWebSocket.instances.length).toBe(2);

    s[Symbol.dispose]();
  });

  it('inbound traffic resets the watchdog (no spurious reconnect)', async () => {
    const s = new SharedSocket('wss://x', { heartbeatInterval: 1000, heartbeatTimeout: 2500, reconnect: true });
    await s.connect();
    const ws = MockWebSocket.last();
    ws.open();

    await vi.advanceTimersByTimeAsync(2000);
    ws.emit(JSON.stringify({ hello: 1 })); // resets lastInboundAt
    await vi.advanceTimersByTimeAsync(2000); // 4000 total, but <2500 since last inbound

    expect(MockWebSocket.instances.length).toBe(1); // never reconnected

    s[Symbol.dispose]();
  });

  it('watchdog is OFF by default (legacy fire-and-forget)', async () => {
    const s = new SharedSocket('wss://x', { heartbeatInterval: 1000 }); // no heartbeatTimeout
    await s.connect();
    MockWebSocket.last().open();

    await vi.advanceTimersByTimeAsync(10_000); // long silence
    expect(MockWebSocket.instances.length).toBe(1); // stays put

    s[Symbol.dispose]();
  });
});

describe('SharedSocket — reconnect backoff', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('delay grows exponentially across consecutive failed attempts', async () => {
    const s = new SharedSocket('wss://x', { reconnect: true, reconnectMaxDelay: 60_000 });
    await s.connect();

    const starts: number[] = [Date.now()];
    for (let i = 0; i < 4; i++) {
      MockWebSocket.last().close(1006); // abnormal drop → scheduleReconnect
      const before = MockWebSocket.instances.length;
      while (MockWebSocket.instances.length === before) await vi.advanceTimersByTimeAsync(100);
      starts.push(Date.now());
    }
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    // base 1s doubling, ±25% jitter, 100ms sampling slack
    expect(gaps[1]).toBeGreaterThan(1250);
    expect(gaps[2]).toBeGreaterThan(2500);
    expect(gaps[3]).toBeGreaterThan(5500);

    s[Symbol.dispose]();
  });

  it('successful open resets the backoff', async () => {
    const s = new SharedSocket('wss://x', { reconnect: true, reconnectMaxDelay: 60_000 });
    await s.connect();
    for (let i = 0; i < 3; i++) {
      MockWebSocket.last().close(1006);
      const before = MockWebSocket.instances.length;
      while (MockWebSocket.instances.length === before) await vi.advanceTimersByTimeAsync(100);
    }
    MockWebSocket.last().open(); // healthy again
    MockWebSocket.last().close(1006);
    const t0 = Date.now();
    const before = MockWebSocket.instances.length;
    while (MockWebSocket.instances.length === before) await vi.advanceTimersByTimeAsync(100);
    expect(Date.now() - t0).toBeLessThanOrEqual(1400);

    s[Symbol.dispose]();
  });
});

describe('SharedSocket — async auth() races', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const deferred = () => {
    let resolve!: (t: string) => void;
    const promise = new Promise<string>((r) => { resolve = r; });
    return { promise, resolve };
  };

  it('does not open a socket if disposed while auth() is pending', async () => {
    const d = deferred();
    const s = new SharedSocket('wss://x', { auth: () => d.promise });
    const p = s.connect();
    s[Symbol.dispose]();
    d.resolve('tok');
    await p;
    expect(MockWebSocket.instances.length).toBe(0);
  });

  it('a superseding reconnect() yields exactly one socket', async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first, second];
    const s = new SharedSocket('wss://x', { auth: () => queue.shift()!.promise });
    const p1 = s.connect();
    s.reconnect(); // starts a second connect while the first awaits auth()
    first.resolve('a');
    second.resolve('b');
    await p1;
    await vi.advanceTimersByTimeAsync(5);
    expect(MockWebSocket.instances.length).toBe(1);
    expect(MockWebSocket.last().url).toContain('token=b');
    s[Symbol.dispose]();
  });
});
