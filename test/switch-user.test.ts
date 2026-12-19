import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

/** Switching users on ONE instance: logout (A) → login (B), handlers and channels kept. */
describe('switching users without recreating the instance', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('A logs out, B logs in: no leak of A\'s token, B is used for the live frame and for reconnects', async () => {
    let stored: string | null = 'TOKEN_A';
    const ws = new SharedWebSocket('wss://x/ws', { electionTimeout: 50, auth: () => stored! });
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    const first = MockWebSocket.last();
    first.open();
    await vi.advanceTimersByTimeAsync(5);
    expect(first.url).toContain('TOKEN_A');

    // An app handler registered once, before any user switch.
    const seen: unknown[] = [];
    ws.on('notice', (d) => seen.push(d));

    // User A logs out; the app clears its stored credentials.
    ws.deauthenticate();
    stored = null;
    await vi.advanceTimersByTimeAsync(5);
    expect(frames(first).some((f) => f.event === '$auth:logout')).toBe(true);

    // The connection drops and comes back as a GUEST (no token anywhere).
    first.serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    const guestSock = MockWebSocket.last();
    guestSock.open();
    await vi.advanceTimersByTimeAsync(400);
    expect(guestSock.url).toBe('wss://x/ws');
    expect(guestSock.url).not.toContain('TOKEN_A');

    // User B logs in on the same instance.
    stored = 'TOKEN_B';
    ws.authenticate('TOKEN_B');
    await vi.advanceTimersByTimeAsync(5);
    const login = frames(guestSock).filter((f) => f.event === '$auth:login');
    expect(login.at(-1)?.data).toEqual({ token: 'TOKEN_B' });

    // Later reconnects carry B, never A.
    guestSock.serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    const bSock = MockWebSocket.last();
    expect(bSock.url).toContain('TOKEN_B');
    expect(bSock.url).not.toContain('TOKEN_A');
    bSock.open();
    await vi.advanceTimersByTimeAsync(400);

    // The same handler still receives events: nothing had to be re-registered.
    bSock.emit(JSON.stringify({ event: 'notice', data: 'hello B' }));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual(['hello B']);
    expect(ws.isAuthenticated).toBe(true);
    ws.disconnect();
  });
});
