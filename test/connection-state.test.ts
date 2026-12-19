import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

async function makeTab(options: ConstructorParameters<typeof SharedWebSocket>[1] = {}) {
  const ws = new SharedWebSocket('wss://x/ws', { electionTimeout: 50, ...options });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return ws;
}

describe('connected / connectionState are honest in every tab', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a follower no longer claims to be connected while the leader is not', async () => {
    const leader = await makeTab();
    const follower = await makeTab();
    expect(leader.connectionState).toBe('connecting');
    expect(follower.connected).toBe(false); // used to be a constant `true`
    expect(follower.connectionState).toBe('connecting');

    MockWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(5);
    expect(leader.connected).toBe(true);
    expect(follower.connected).toBe(true);
    expect(follower.connectionState).toBe('connected');
    leader.disconnect();
    follower.disconnect();
  });

  it('follows the leader through a drop and the reconnect', async () => {
    const leader = await makeTab();
    const follower = await makeTab();
    MockWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(5);

    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(50);
    expect(follower.connectionState).toBe('reconnecting');
    expect(follower.connected).toBe(false);
    expect(leader.connected).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    MockWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(5);
    expect(follower.connectionState).toBe('connected');
    expect(follower.connected).toBe(true);
    leader.disconnect();
    follower.disconnect();
  });

  it("an auth-failure close shows as 'failed' (not hidden by the follow-up disconnect)", async () => {
    const leader = await makeTab();
    const follower = await makeTab();
    MockWebSocket.last().open();
    MockWebSocket.last().serverClose(1008);
    await vi.advanceTimersByTimeAsync(50);
    expect(leader.connectionState).toBe('failed');
    expect(follower.connectionState).toBe('failed');
    expect(follower.connected).toBe(false);
    leader.disconnect();
    follower.disconnect();
  });

  it('a lone tab before connecting is not connected', async () => {
    const ws = new SharedWebSocket('wss://x/ws', { electionTimeout: 50 });
    expect(ws.connected).toBe(false);
    expect(ws.connectionState).toBe('closed');
    ws.disconnect();
  });

  it('the leader leaving moves followers to closed, then the new leader takes over', async () => {
    const a = await makeTab();
    MockWebSocket.last().open();
    const b = await makeTab();
    await vi.advanceTimersByTimeAsync(5);
    expect(b.connected).toBe(true);

    a.disconnect();
    await vi.advanceTimersByTimeAsync(300);
    expect(b.tabRole).toBe('leader');
    expect(b.connected).toBe(false); // new socket not open yet
    MockWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(5);
    expect(b.connected).toBe(true);
    b.disconnect();
  });
});

describe('a late-opened tab adopts the connection state', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('connected: reports true and fires onConnect once', async () => {
    const leader = await makeTab();
    MockWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(5);

    const late = new SharedWebSocket('wss://x/ws', { electionTimeout: 50 });
    const connects: number[] = [];
    late.onConnect(() => connects.push(1));
    expect(late.connected).toBe(false); // snapshot not here yet
    await vi.advanceTimersByTimeAsync(10);

    expect(late.connected).toBe(true);
    expect(connects).toEqual([1]);
    leader.disconnect();
    late.disconnect();
  });

  it('reconnecting: the late tab sees it and fires onReconnecting', async () => {
    const leader = await makeTab();
    MockWebSocket.last().open();
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(50);

    const late = new SharedWebSocket('wss://x/ws', { electionTimeout: 50 });
    const events: string[] = [];
    late.onReconnecting(() => events.push('reconnecting'));
    late.onConnect(() => events.push('connect'));
    await vi.advanceTimersByTimeAsync(10);

    expect(late.connectionState).toBe('reconnecting');
    expect(events).toEqual(['reconnecting']);
    leader.disconnect();
    late.disconnect();
  });

  it('a live lifecycle event beats the snapshot', async () => {
    const leader = await makeTab();
    MockWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(5);

    const late = new SharedWebSocket('wss://x/ws', { electionTimeout: 50 });
    // The leader drops right as the new tab opens: the live event wins over a
    // snapshot that may still say "connected".
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(50);
    expect(late.connectionState).toBe('reconnecting');
    leader.disconnect();
    late.disconnect();
  });
});
