import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

const SECRET = 'SECRET-TOKEN-123';
const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));
const logins = (s: MockWebSocket) => frames(s).filter((f) => f.event === '$auth:login');

async function makeTab(options: ConstructorParameters<typeof SharedWebSocket>[1] = {}) {
  const ws = new SharedWebSocket('wss://x/ws', { electionTimeout: 50, ...options });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return ws;
}

/** Drop the current socket abnormally and let the leader reconnect. */
async function dropAndReconnect(): Promise<MockWebSocket> {
  MockWebSocket.last().serverClose(1006);
  await vi.advanceTimersByTimeAsync(2000);
  const next = MockWebSocket.last();
  next.open();
  await vi.advanceTimersByTimeAsync(400);
  return next;
}

describe('static authToken is not reused after logout / revocation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('deauthenticate(): the next reconnect URL carries no token', async () => {
    const ws = await makeTab({ authToken: SECRET });
    const first = MockWebSocket.last();
    first.open();
    expect(first.url).toContain(SECRET);

    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(5);
    const next = await dropAndReconnect();

    expect(next).not.toBe(first);
    expect(next.url).toBe('wss://x/ws');
    ws.disconnect();
  });

  it('server revocation clears it too', async () => {
    const ws = await makeTab({ authToken: SECRET });
    MockWebSocket.last().open();
    MockWebSocket.last().emit(JSON.stringify({ event: '$auth:revoked', data: {} }));
    await vi.advanceTimersByTimeAsync(5);
    const next = await dropAndReconnect();
    expect(next.url).toBe('wss://x/ws');
    ws.disconnect();
  });

  it('logout in a FOLLOWER tab clears the leader\'s token', async () => {
    const leader = await makeTab({ authToken: SECRET });
    MockWebSocket.last().open();
    const follower = await makeTab();

    follower.deauthenticate();
    await vi.advanceTimersByTimeAsync(10);
    const next = await dropAndReconnect();
    expect(next.url).toBe('wss://x/ws');
    leader.disconnect();
    follower.disconnect();
  });

  it('a later authenticate() logs in via frame, never by resurrecting the static URL token', async () => {
    const ws = await makeTab({ authToken: SECRET });
    MockWebSocket.last().open();
    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(5);
    ws.authenticate('NEW-TOKEN');
    await vi.advanceTimersByTimeAsync(5);

    const next = await dropAndReconnect();
    expect(next.url).toBe('wss://x/ws');
    expect(logins(next)).toEqual([{ event: '$auth:login', data: { token: 'NEW-TOKEN' } }]);
    ws.disconnect();
  });

  it('the live connection stays open on logout (public events keep flowing)', async () => {
    const ws = await makeTab({ authToken: SECRET });
    const sock = MockWebSocket.last();
    sock.open();
    const got: unknown[] = [];
    ws.on('pub', (d) => got.push(d));
    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(5);
    sock.emit(JSON.stringify({ event: 'pub', data: 1 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(got).toEqual([1]);
    expect(MockWebSocket.instances).toHaveLength(1);
    ws.disconnect();
  });

  it('an auth() callback is left to the app (still called on reconnect)', async () => {
    const auth = vi.fn(() => 'FROM-CALLBACK');
    const ws = await makeTab({ auth });
    MockWebSocket.last().open();
    ws.deauthenticate();
    await vi.advanceTimersByTimeAsync(5);
    const calls = auth.mock.calls.length;
    await dropAndReconnect();
    expect(auth.mock.calls.length).toBeGreaterThan(calls);
    ws.disconnect();
  });
});

describe('runtime token stays out of app-visible state and the dispatch pipeline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('is not readable or overwritable through the sync API', async () => {
    const ws = await makeTab();
    MockWebSocket.last().open();
    ws.authenticate(SECRET);
    await vi.advanceTimersByTimeAsync(5);

    expect(ws.getSync('$auth:token')).toBeUndefined();
    const seen: unknown[] = [];
    ws.onSync('$auth:token', (v) => seen.push(v));
    ws.sync('$auth:token', 'evil'); // an app (or a bug) clobbering the old reserved key
    await vi.advanceTimersByTimeAsync(5);

    const next = await dropAndReconnect();
    expect(logins(next)).toEqual([{ event: '$auth:login', data: { token: SECRET } }]);
    ws.disconnect();
  });

  it('a follower authenticate() never puts the token on the DISPATCH/SYNC topics, yet the leader logs in once', async () => {
    const leader = await makeTab();
    const leaderSock = MockWebSocket.last();
    leaderSock.open();
    const follower = await makeTab();

    // Passive listener on the same channel: records every raw bus message.
    const spy = new BroadcastChannel('shared-ws');
    const seen: Array<{ topic: string; data: unknown }> = [];
    spy.onmessage = (ev) => seen.push(ev.data as { topic: string; data: unknown });

    follower.authenticate(SECRET);
    await vi.advanceTimersByTimeAsync(20);

    const carrying = seen.filter((m) => JSON.stringify(m).includes(SECRET)).map((m) => m.topic);
    expect(carrying).not.toContain('ws:dispatch');
    expect(carrying).not.toContain('ws:sync');
    expect(carrying).not.toContain('ws:dispatch-flushed');
    expect(carrying).toEqual(['ws:auth-token']); // the only carrier: needed for leader handover
    expect(logins(leaderSock)).toEqual([{ event: '$auth:login', data: { token: SECRET } }]);

    spy.close();
    leader.disconnect();
    follower.disconnect();
  });

  it('deauthenticate() wipes the token from every tab (no login on the next reconnect)', async () => {
    const leader = await makeTab();
    MockWebSocket.last().open();
    const follower = await makeTab();
    follower.authenticate(SECRET);
    await vi.advanceTimersByTimeAsync(20);
    follower.deauthenticate();
    await vi.advanceTimersByTimeAsync(20);

    const next = await dropAndReconnect();
    expect(logins(next)).toEqual([]);
    leader.disconnect();
    follower.disconnect();
  });

  it('a follower-supplied token still survives leader handover', async () => {
    const leader = await makeTab();
    MockWebSocket.last().open();
    const follower = await makeTab();
    follower.authenticate(SECRET);
    await vi.advanceTimersByTimeAsync(20);

    leader.disconnect(); // abdicates → follower promoted
    await vi.advanceTimersByTimeAsync(300);
    const sock = MockWebSocket.last();
    sock.open();
    await vi.advanceTimersByTimeAsync(400);
    expect(follower.tabRole).toBe('leader');
    expect(logins(sock)).toEqual([{ event: '$auth:login', data: { token: SECRET } }]);
    follower.disconnect();
  });
});
