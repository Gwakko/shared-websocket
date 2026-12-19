import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

/**
 * The WebSocket is shared by every tab, so a server-side leave/unsubscribe may
 * only be sent once NO handle in ANY tab still uses the channel/topic.
 */

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));
const leaves = (s: MockWebSocket, ch: string) =>
  frames(s).filter((f) => f.event === '$channel:leave' && f.data.channel === ch);
const unsubs = (s: MockWebSocket, t: string) =>
  frames(s).filter((f) => f.event === '$topic:unsubscribe' && f.data.topic === t);

async function makeTab() {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return ws;
}

describe('channel/topic leave across handles and tabs', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('same tab: leaving one of two handles keeps the server subscription', async () => {
    const ws = await makeTab();
    const sock = MockWebSocket.last();
    sock.open();
    const a = ws.channel('room:1');
    const b = ws.channel('room:1');

    a.leave();
    await vi.advanceTimersByTimeAsync(300);
    expect(leaves(sock, 'room:1')).toHaveLength(0);

    b.leave();
    await vi.advanceTimersByTimeAsync(300);
    expect(leaves(sock, 'room:1')).toHaveLength(1);
    ws.disconnect();
  });

  it('cross tab: a follower leaving does not cut off the leader', async () => {
    const leader = await makeTab();
    const sock = MockWebSocket.last();
    sock.open();
    const follower = await makeTab();

    const lc = leader.channel('room:1');
    const fc = follower.channel('room:1');
    lc.on('m', () => {});

    fc.leave();
    await vi.advanceTimersByTimeAsync(300);
    expect(leaves(sock, 'room:1')).toHaveLength(0);

    lc.leave();
    await vi.advanceTimersByTimeAsync(300);
    expect(leaves(sock, 'room:1')).toHaveLength(1);
    leader.disconnect();
    follower.disconnect();
  });

  it('re-joining while the release check is pending cancels the leave', async () => {
    const ws = await makeTab();
    const sock = MockWebSocket.last();
    sock.open();
    ws.channel('room:1').leave();
    ws.channel('room:1'); // re-join before the gather window closes
    await vi.advanceTimersByTimeAsync(300);
    expect(leaves(sock, 'room:1')).toHaveLength(0);
    ws.disconnect();
  });

  it('topics: cross-tab unsubscribe only when no tab holds the topic', async () => {
    const leader = await makeTab();
    const sock = MockWebSocket.last();
    sock.open();
    const follower = await makeTab();

    leader.subscribe('t');
    follower.subscribe('t');

    follower.unsubscribe('t');
    await vi.advanceTimersByTimeAsync(300);
    expect(unsubs(sock, 't')).toHaveLength(0);

    leader.unsubscribe('t');
    await vi.advanceTimersByTimeAsync(300);
    expect(unsubs(sock, 't')).toHaveLength(1);
    leader.disconnect();
    follower.disconnect();
  });
});
