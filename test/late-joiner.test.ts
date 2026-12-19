import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MessageBus } from '../src/MessageBus';
import { TabStateSync } from '../src/TabStateSync';
import { MockWebSocket } from './mocks/websocket';

const logins = (s: MockWebSocket) =>
  s.sent.map((x) => JSON.parse(x as string)).filter((f) => f.event === '$auth:login');

async function makeTab(options: ConstructorParameters<typeof SharedWebSocket>[1] = {}) {
  const ws = new SharedWebSocket('wss://x/ws', { electionTimeout: 50, ...options });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  return ws;
}

/** A tab that opens late: constructed (state request sent) but not yet answered. */
function openLate() {
  return new SharedWebSocket('wss://x/ws', { electionTimeout: 50 });
}

describe('late-joining tab gets the shared state it missed', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sync() values set before the tab opened are visible, and onSync listeners fire', async () => {
    const first = await makeTab();
    MockWebSocket.last().open();
    first.sync('theme', 'dark');
    first.sync('cart', { items: 2 });
    await vi.advanceTimersByTimeAsync(10);

    const late = openLate();
    const seen: unknown[] = [];
    late.onSync('theme', (v) => seen.push(v)); // registered right after construction
    await vi.advanceTimersByTimeAsync(10);

    expect(late.getSync('theme')).toBe('dark');
    expect(late.getSync('cart')).toEqual({ items: 2 });
    expect(seen).toEqual(['dark']);
    first.disconnect();
    late.disconnect();
  });

  it('auth state is adopted: isAuthenticated + onAuthChange(true)', async () => {
    const first = await makeTab();
    MockWebSocket.last().open();
    first.authenticate('TOK');
    await vi.advanceTimersByTimeAsync(10);

    const late = openLate();
    const changes: boolean[] = [];
    late.onAuthChange((a) => changes.push(a));
    expect(late.isAuthenticated).toBe(false); // nothing yet — snapshot is async
    await vi.advanceTimersByTimeAsync(10);

    expect(late.isAuthenticated).toBe(true);
    expect(changes).toEqual([true]);
    first.disconnect();
    late.disconnect();
  });

  it('a late tab promoted to leader re-logins with the adopted token', async () => {
    const first = await makeTab();
    MockWebSocket.last().open();
    first.authenticate('TOK');
    await vi.advanceTimersByTimeAsync(10);

    const late = openLate();
    const cp = late.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    expect(late.tabRole).toBe('follower');

    first.disconnect(); // leader leaves → the late tab takes over
    await vi.advanceTimersByTimeAsync(300);
    const sock = MockWebSocket.last();
    sock.open();
    await vi.advanceTimersByTimeAsync(400);

    expect(late.tabRole).toBe('leader');
    expect(logins(sock)).toEqual([{ event: '$auth:login', data: { token: 'TOK' } }]);
    late.disconnect();
  });

  it('unauthenticated tabs share nothing about auth', async () => {
    const first = await makeTab();
    MockWebSocket.last().open();
    first.sync('k', 1);
    await vi.advanceTimersByTimeAsync(10);
    const late = openLate();
    await vi.advanceTimersByTimeAsync(10);
    expect(late.isAuthenticated).toBe(false);
    expect(late.getSync('k')).toBe(1);
    first.disconnect();
    late.disconnect();
  });

  it('a live auth event beats the snapshot (logout right after opening stays logged out)', async () => {
    const first = await makeTab();
    MockWebSocket.last().open();
    first.authenticate('TOK');
    await vi.advanceTimersByTimeAsync(10);

    const late = openLate();
    late.deauthenticate(); // happens before the snapshot reply is processed
    await vi.advanceTimersByTimeAsync(10);
    expect(late.isAuthenticated).toBe(false);
    first.disconnect();
    late.disconnect();
  });

  it('the first reply wins: several existing tabs do not apply the snapshot repeatedly', async () => {
    const a = await makeTab();
    MockWebSocket.last().open();
    const b = await makeTab();
    a.sync('k', 'v');
    await vi.advanceTimersByTimeAsync(10);

    const late = openLate();
    const seen: unknown[] = [];
    late.onSync('k', (v) => seen.push(v));
    await vi.advanceTimersByTimeAsync(300);
    expect(seen).toEqual(['v']);
    a.disconnect();
    b.disconnect();
    late.disconnect();
  });

  it('a lone first tab just times out quietly (no state, no errors)', async () => {
    const solo = openLate();
    await vi.advanceTimersByTimeAsync(500);
    expect(solo.getSync('anything')).toBeUndefined();
    expect(solo.isAuthenticated).toBe(false);
    solo.disconnect();
  });
});

describe('TabStateSync — live values beat the snapshot', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const log = { debug() {}, info() {}, warn() {}, error() {} };

  it('does not overwrite a key that arrived live after the request went out', async () => {
    const store = new Map<string, unknown>([['k', 'old']]);
    const responder = new TabStateSync({
      bus: new MessageBus('late-joiner-unit', 'responder'),
      syncEntries: () => [...store.entries()],
      applySync: () => {},
      exportAuth: () => undefined,
      applyAuth: () => {},
      exportConnection: () => undefined,
      applyConnection: () => {},
      log,
    });

    const joinerStore = new Map<string, unknown>();
    const joiner = new TabStateSync({
      bus: new MessageBus('late-joiner-unit', 'joiner'),
      syncEntries: () => [...joinerStore.entries()],
      applySync: (k, v) => { joinerStore.set(k, v); },
      exportAuth: () => undefined,
      applyAuth: () => {},
      exportConnection: () => undefined,
      applyConnection: () => {},
      log,
    });
    joiner.request();
    // A live broadcast lands before the (async) snapshot reply does:
    joiner.noteLiveSync('k');
    joinerStore.set('k', 'new');
    await vi.advanceTimersByTimeAsync(10);

    expect(joinerStore.get('k')).toBe('new');
    responder[Symbol.dispose]();
    joiner[Symbol.dispose]();
  });
});
