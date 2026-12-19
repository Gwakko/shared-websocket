import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

async function makeTab() {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return ws;
}

describe('Outbox keeps frames the leader socket could not accept', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a follower send while the leader socket is failed is delivered after reconnect (once)', async () => {
    const leader = await makeTab();
    const first = MockWebSocket.last();
    first.open();
    const follower = await makeTab();

    first.serverClose(1008); // auth-failure close code → socket state 'failed'
    await vi.advanceTimersByTimeAsync(5);

    follower.send('order.create', { id: 1 });
    await vi.advanceTimersByTimeAsync(5);
    expect(frames(first).filter((f) => f.event === 'order.create')).toHaveLength(0);

    leader.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    const second = MockWebSocket.last();
    expect(second).not.toBe(first);
    second.open();
    await vi.advanceTimersByTimeAsync(400); // subs + pending gather windows

    expect(frames(second).filter((f) => f.event === 'order.create')).toHaveLength(1);

    // And not re-sent on a later reconnect: the originator dropped it.
    leader.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    const third = MockWebSocket.last();
    third.open();
    await vi.advanceTimersByTimeAsync(400);
    expect(frames(third).filter((f) => f.event === 'order.create')).toHaveLength(0);

    leader.disconnect();
    follower.disconnect();
  });

  it('a frame dropped by outgoing middleware is still flushed (no endless retry)', async () => {
    const leader = await makeTab();
    const sock = MockWebSocket.last();
    sock.open();
    leader.use('outgoing', (m) => ((m as { event?: string }).event === 'secret' ? null : m));
    const follower = await makeTab();

    follower.send('secret', { x: 1 });
    await vi.advanceTimersByTimeAsync(5);

    const pending = (follower as unknown as { outbox: { size: number } }).outbox.size;
    expect(pending).toBe(0);
    leader.disconnect();
    follower.disconnect();
  });
});
