import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedSocket } from '../src/SharedSocket';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

describe('messageTtl — SharedSocket buffer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.reset();
  });
  afterEach(() => vi.useRealTimers());

  it('drops stale buffered frames and keeps fresh ones', async () => {
    const s = new SharedSocket('wss://x', { messageTtl: 1000 });
    await s.connect();
    const sock = MockWebSocket.last();
    s.send({ n: 'old' });
    await vi.advanceTimersByTimeAsync(1500);
    s.send({ n: 'fresh' });
    sock.open();
    expect(frames(sock)).toEqual([{ n: 'fresh' }]);
    s.disconnect();
  });

  it('reports each dropped frame through onExpire (and survives a throwing callback)', async () => {
    const expired: unknown[] = [];
    const reported: unknown[] = [];
    vi.stubGlobal('reportError', (e: unknown) => reported.push(e));
    const s = new SharedSocket('wss://x', {
      messageTtl: 1000,
      onExpire: (f) => {
        expired.push(f);
        throw new Error('cb');
      },
    });
    await s.connect();
    const sock = MockWebSocket.last();
    s.send({ n: 'a' });
    s.send({ n: 'b' });
    await vi.advanceTimersByTimeAsync(1500);
    s.send({ n: 'fresh' });
    sock.open();
    expect(expired).toEqual([{ n: 'a' }, { n: 'b' }]);
    expect(reported).toHaveLength(2);
    expect(frames(sock)).toEqual([{ n: 'fresh' }]); // delivery unaffected
    s.disconnect();
    vi.unstubAllGlobals();
  });

  it('keeps everything when messageTtl is not set', async () => {
    const s = new SharedSocket('wss://x');
    await s.connect();
    const sock = MockWebSocket.last();
    s.send({ n: 'old' });
    await vi.advanceTimersByTimeAsync(600_000);
    sock.open();
    expect(frames(sock)).toEqual([{ n: 'old' }]);
    s.disconnect();
  });
});

describe('messageTtl — follower outbox', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function tab(opts: Record<string, unknown>) {
    const ws = new SharedWebSocket('wss://x', { electionTimeout: 50, ...opts });
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    return ws;
  }

  async function scenario(opts: Record<string, unknown>, waitMs: number) {
    const leader = await tab(opts);
    const first = MockWebSocket.last();
    first.open();
    const follower = await tab(opts);
    first.serverClose(1008); // failed: undeliverable, so the follower's outbox keeps the frame
    await vi.advanceTimersByTimeAsync(5);
    follower.send('order', { n: 1 });
    await vi.advanceTimersByTimeAsync(waitMs);
    leader.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    const second = MockWebSocket.last();
    second.open();
    await vi.advanceTimersByTimeAsync(400);
    const delivered = frames(second).filter((f) => f.event === 'order').length;
    const pending = follower.stats.pendingOutbox;
    leader.disconnect();
    follower.disconnect();
    return { delivered, pending };
  }

  it('does not deliver a follower send that outlived the ttl, and clears it', async () => {
    const r = await scenario({ messageTtl: 1000 }, 5000);
    expect(r).toEqual({ delivered: 0, pending: 0 });
  });

  it('counts expired sends in ws.stats and calls onExpire with the payload', async () => {
    const got: unknown[] = [];
    const leader = await tab({ messageTtl: 1000, onExpire: (f: unknown) => got.push(f) });
    const first = MockWebSocket.last();
    first.open();
    const follower = await tab({ messageTtl: 1000, onExpire: (f: unknown) => got.push(f) });
    first.serverClose(1008);
    await vi.advanceTimersByTimeAsync(5);
    follower.send('order', { n: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    leader.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    MockWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(400);
    expect(got).toHaveLength(1);
    expect((got[0] as { event: string }).event).toBe('order');
    expect(leader.stats.expired + follower.stats.expired).toBe(1);
    leader.disconnect();
    follower.disconnect();
  });

  it('still delivers a follower send that is within the ttl', async () => {
    const r = await scenario({ messageTtl: 60_000 }, 1000);
    expect(r.delivered).toBe(1);
  });

  it('delivers regardless of age when messageTtl is not set', async () => {
    const r = await scenario({}, 30_000);
    expect(r.delivered).toBe(1);
  });
});
