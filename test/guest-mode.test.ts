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

async function dropAndReconnect(): Promise<MockWebSocket> {
  MockWebSocket.last().serverClose(1006);
  await vi.advanceTimersByTimeAsync(2000);
  const next = MockWebSocket.last();
  next.open();
  await vi.advanceTimersByTimeAsync(400);
  return next;
}

describe('guest mode after logout', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reconnects as a guest when auth() has nothing to return (instead of failing)', async () => {
    let token: string | null = 'TOK';
    const ws = await makeTab({ auth: () => token! });
    MockWebSocket.last().open();
    expect(MockWebSocket.last().url).toContain('TOK');

    ws.deauthenticate();
    token = null; // the app cleared its credentials on logout
    await vi.advanceTimersByTimeAsync(5);

    const next = await dropAndReconnect();
    expect(next.url).toBe('wss://x/ws');
    expect(next.readyState).toBe(MockWebSocket.OPEN);
    ws.disconnect();
  });

  it('auth() is not even consulted while logged out — a stale stored token cannot sneak back in', async () => {
    const auth = vi.fn(() => 'STALE-TOKEN'); // app forgot to clear its storage
    const ws = await makeTab({ auth });
    MockWebSocket.last().open();
    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(5);
    const calls = auth.mock.calls.length;

    const next = await dropAndReconnect();
    expect(auth.mock.calls.length).toBe(calls);
    expect(next.url).toBe('wss://x/ws');
    ws.disconnect();
  });

  it('after the next authenticate(), auth() is consulted again', async () => {
    let token = 'TOK1';
    const ws = await makeTab({ auth: () => token });
    MockWebSocket.last().open();
    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(5);
    token = 'TOK2';
    ws.authenticate('TOK2');
    await vi.advanceTimersByTimeAsync(5);

    const next = await dropAndReconnect();
    expect(next.url).toContain('TOK2');
    ws.disconnect();
  });

  it('logging out while the socket had given up (auth-failure close) reconnects as a guest immediately', async () => {
    const ws = await makeTab({ auth: () => 'EXPIRED' });
    const first = MockWebSocket.last();
    first.open();
    first.serverClose(1008); // server rejected the token → state 'failed'
    await vi.advanceTimersByTimeAsync(5);
    expect(MockWebSocket.instances).toHaveLength(1);

    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(5);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.last().url).toBe('wss://x/ws');
    ws.disconnect();
  });

  it('logout in a follower revives a failed leader socket as a guest', async () => {
    const leader = await makeTab({ auth: () => 'EXPIRED' });
    const first = MockWebSocket.last();
    first.open();
    const follower = await makeTab();
    first.serverClose(1008);
    await vi.advanceTimersByTimeAsync(5);

    follower.deauthenticate();
    await vi.advanceTimersByTimeAsync(20);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.last().url).toBe('wss://x/ws');
    leader.disconnect();
    follower.disconnect();
  });

  it('server revocation switches to guest mode too', async () => {
    const auth = vi.fn(() => 'TOK');
    const ws = await makeTab({ auth });
    MockWebSocket.last().open();
    MockWebSocket.last().emit(JSON.stringify({ event: '$auth:revoked', data: {} }));
    await vi.advanceTimersByTimeAsync(5);
    const calls = auth.mock.calls.length;
    const next = await dropAndReconnect();
    expect(auth.mock.calls.length).toBe(calls);
    expect(next.url).toBe('wss://x/ws');
    ws.disconnect();
  });

  it('a tab promoted to leader after a logout starts as a guest', async () => {
    const authA = vi.fn(() => 'TOK');
    const authB = vi.fn(() => 'TOK');
    const a = await makeTab({ auth: authA });
    MockWebSocket.last().open();
    const b = await makeTab({ auth: authB });
    b.deauthenticate();
    await vi.advanceTimersByTimeAsync(20);
    const calls = authB.mock.calls.length;

    a.disconnect(); // leader leaves → b takes over
    await vi.advanceTimersByTimeAsync(300);
    const sock = MockWebSocket.last();
    expect(b.tabRole).toBe('leader');
    expect(sock.url).toBe('wss://x/ws');
    expect(authB.mock.calls.length).toBe(calls);
    b.disconnect();
  });

  it('guest mode never touches the live connection', async () => {
    const ws = await makeTab({ auth: () => 'TOK' });
    const live = MockWebSocket.last();
    live.open();
    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(50);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(live.readyState).toBe(MockWebSocket.OPEN);
    ws.disconnect();
  });

  it('does not change anything for apps that never log out', async () => {
    const auth = vi.fn(() => 'TOK');
    const ws = await makeTab({ auth });
    MockWebSocket.last().open();
    const next = await dropAndReconnect();
    expect(next.url).toContain('TOK');
    expect(auth.mock.calls.length).toBeGreaterThanOrEqual(2);
    ws.disconnect();
  });
});
