import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedSocket } from '../src/SharedSocket';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { WorkerSocket } from '../src/WorkerSocket';
import { MockWebSocket } from './mocks/websocket';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.payload.sig-_';
const sentFrames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

describe('authTransport — SharedSocket', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("'query' (default) puts the token in the URL and leaves subprotocols alone", async () => {
    const s = new SharedSocket('wss://x/ws', { authToken: TOKEN, protocols: ['chat'] });
    await s.connect();
    const sock = MockWebSocket.last();
    expect(sock.url).toBe(`wss://x/ws?token=${TOKEN}`);
    expect(sock.protocols).toEqual(['chat']);
    s[Symbol.dispose]();
  });

  it("'subprotocol' keeps the token out of the URL and appends bearer.<token>", async () => {
    const s = new SharedSocket('wss://x/ws', { authToken: TOKEN, authTransport: 'subprotocol', protocols: ['chat'] });
    await s.connect();
    const sock = MockWebSocket.last();
    expect(sock.url).toBe('wss://x/ws');
    expect(sock.protocols).toEqual(['chat', `bearer.${TOKEN}`]);
    s[Symbol.dispose]();
  });

  it("'subprotocol' honours a custom prefix", async () => {
    const s = new SharedSocket('wss://x/ws', { authToken: 'abc', authTransport: 'subprotocol', authSubprotocolPrefix: 'access_token.' });
    await s.connect();
    expect(MockWebSocket.last().protocols).toEqual(['access_token.abc']);
    s[Symbol.dispose]();
  });

  it("'subprotocol' with an unrepresentable token fails closed — no socket, error has no token", async () => {
    const bad = 'has space;and,comma';
    const errors: unknown[] = [];
    const s = new SharedSocket('wss://x/ws', { authToken: bad, authTransport: 'subprotocol', onAuthError: (e) => errors.push(e) });
    await s.connect();
    expect(s.state).toBe('failed');
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).not.toContain(bad);
    s[Symbol.dispose]();
  });

  it("'first-message' sends the auth frame first — before frames buffered while connecting", async () => {
    const s = new SharedSocket('wss://x/ws', {
      authToken: TOKEN,
      authTransport: 'first-message',
      buildAuthFrame: (t) => ({ event: '$auth:login', data: { token: t } }),
    });
    const p = s.connect();
    s.send({ event: 'early', data: 1 }); // buffered while 'connecting'
    await p;
    const sock = MockWebSocket.last();
    expect(sock.url).toBe('wss://x/ws'); // no token anywhere in the handshake
    expect(sock.protocols ?? []).toEqual([]);
    sock.open();
    expect(sentFrames(sock)).toEqual([
      { event: '$auth:login', data: { token: TOKEN } },
      { event: 'early', data: 1 },
    ]);
    s[Symbol.dispose]();
  });

  it("'first-message' re-resolves auth() and re-sends on every reconnect", async () => {
    let n = 0;
    const s = new SharedSocket('wss://x/ws', {
      auth: () => `tok${++n}`,
      authTransport: 'first-message',
      buildAuthFrame: (t) => ({ login: t }),
    });
    await s.connect();
    MockWebSocket.last().open();
    s.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    MockWebSocket.last().open();
    expect(sentFrames(MockWebSocket.instances[0])[0]).toEqual({ login: 'tok1' });
    expect(sentFrames(MockWebSocket.last())[0]).toEqual({ login: 'tok2' });
    s[Symbol.dispose]();
  });

  it("'first-message' fails closed when the auth frame is dropped by middleware", async () => {
    const s = new SharedSocket('wss://x/ws', { authToken: TOKEN, authTransport: 'first-message', buildAuthFrame: () => null });
    await s.connect();
    expect(s.state).toBe('failed');
    expect(MockWebSocket.instances).toHaveLength(0);
    s[Symbol.dispose]();
  });

  it('no token configured → no transport tweaks at all', async () => {
    for (const authTransport of ['query', 'subprotocol', 'first-message'] as const) {
      MockWebSocket.reset();
      const s = new SharedSocket('wss://x/ws', { authTransport });
      await s.connect();
      expect(MockWebSocket.last().url).toBe('wss://x/ws');
      expect(MockWebSocket.last().sent).toEqual([]);
      s[Symbol.dispose]();
    }
  });
});

describe('authTransport — through SharedWebSocket', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function connect(options: ConstructorParameters<typeof SharedWebSocket>[1]) {
    const ws = new SharedWebSocket('wss://x/ws', { electionTimeout: 50, ...options });
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    return ws;
  }

  it("'first-message' uses the app's frameBuilder + outgoing middleware for the auth frame", async () => {
    const ws = new SharedWebSocket('wss://x/ws', {
      electionTimeout: 50,
      authToken: TOKEN,
      authTransport: 'first-message',
      events: {
        frameBuilder: (kind, p) => (kind === 'auth-login' ? { type: 'auth', jwt: p.data } : undefined),
      } as never,
    });
    ws.use('outgoing', (m) => ({ ...(m as object), v: 2 })); // registered before connecting
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    const sock = MockWebSocket.last();
    sock.open();
    expect(sentFrames(sock)[0]).toEqual({ type: 'auth', jwt: TOKEN, v: 2 });
    ws.disconnect();
  });

  it("'first-message' default wire shape matches runtime authenticate()", async () => {
    const ws = await connect({ authToken: TOKEN, authTransport: 'first-message' });
    const sock = MockWebSocket.last();
    sock.open();
    expect(sock.url).toBe('wss://x/ws');
    expect(sentFrames(sock)[0]).toEqual({ event: '$auth:login', data: { token: TOKEN } });
    ws.disconnect();
  });

  it('default transport is unchanged (query)', async () => {
    const ws = await connect({ authToken: TOKEN });
    expect(MockWebSocket.last().url).toBe(`wss://x/ws?token=${TOKEN}`);
    ws.disconnect();
  });

  it('a failed transport is logged without the token', async () => {
    const bad = 'bad token!';
    const warn = vi.fn();
    const ws = await connect({ authToken: bad, authTransport: 'subprotocol', debug: true, logger: { debug() {}, info() {}, warn, error() {} } });
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(bad);
    ws.disconnect();
  });
});

describe('authTransport — WorkerSocket (main thread side)', () => {
  class FakeWorker {
    static instances: FakeWorker[] = [];
    onmessage: ((ev: MessageEvent) => void) | null = null;
    posted: Array<Record<string, unknown>> = [];
    constructor() { FakeWorker.instances.push(this); }
    postMessage(m: Record<string, unknown>) { this.posted.push(m); }
    terminate() {}
  }
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('subprotocol: token travels in protocols, not the URL', async () => {
    const s = new WorkerSocket('wss://x/ws', { authToken: TOKEN, authTransport: 'subprotocol', workerUrl: 'w.js', protocols: ['chat'] });
    await s.connect();
    const cmd = FakeWorker.instances[0].posted[0];
    expect(cmd.url).toBe('wss://x/ws');
    expect(cmd.protocols).toEqual(['chat', `bearer.${TOKEN}`]);
    s[Symbol.dispose]();
  });

  it('first-message: the auth frame is built on the main thread and handed to the worker', async () => {
    let n = 0;
    const s = new WorkerSocket('wss://x/ws', {
      auth: () => `tok${++n}`,
      authTransport: 'first-message',
      buildAuthFrame: (t) => ({ login: t }),
      workerUrl: 'w.js',
    });
    await s.connect();
    const w = FakeWorker.instances[0];
    expect(w.posted[0]).toMatchObject({ type: 'connect', url: 'wss://x/ws', firstMessage: { login: 'tok1' }, refreshUrl: true });

    // Automatic reconnect: the worker asks for fresh params → new token in the frame.
    w.onmessage!({ data: { type: 'url-request' } } as MessageEvent);
    await vi.advanceTimersByTimeAsync(5);
    expect(w.posted[1]).toMatchObject({ type: 'url', url: 'wss://x/ws', firstMessage: { login: 'tok2' } });

    // Manual reconnect likewise.
    s.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    expect(w.posted[2]).toMatchObject({ type: 'reconnect', firstMessage: { login: 'tok3' } });
    s[Symbol.dispose]();
  });

  it('an unrepresentable subprotocol token fails closed and reports no token', async () => {
    const errors: unknown[] = [];
    const s = new WorkerSocket('wss://x/ws', { authToken: 'no good', authTransport: 'subprotocol', workerUrl: 'w.js', onAuthError: (e) => errors.push(e) });
    await s.connect();
    expect(s.state).toBe('failed');
    expect(FakeWorker.instances).toHaveLength(0);
    expect(String((errors[0] as Error).message)).not.toContain('no good');
    s[Symbol.dispose]();
  });
  it('setGuest(true) pushes token-free params to the worker (static token, no auth callback)', async () => {
    const s = new WorkerSocket('wss://x/ws', { authToken: TOKEN, workerUrl: 'w.js' });
    await s.connect();
    const w = FakeWorker.instances[0];
    expect(w.posted[0].url).toContain(TOKEN);

    s.setGuest(true);
    await vi.advanceTimersByTimeAsync(5);
    expect(w.posted[1]).toMatchObject({ type: 'params', url: 'wss://x/ws' });
    expect(JSON.stringify(w.posted[1])).not.toContain(TOKEN);

    s.setGuest(false); // login again: the retired static token must NOT come back
    await vi.advanceTimersByTimeAsync(5);
    expect(w.posted).toHaveLength(2);
    s[Symbol.dispose]();
  });

  it('guest mode with an auth callback: the next url-request resolves token-free without calling auth()', async () => {
    const auth = vi.fn(() => TOKEN);
    const s = new WorkerSocket('wss://x/ws', { auth, authTransport: 'first-message', buildAuthFrame: (t) => ({ login: t }), workerUrl: 'w.js' });
    await s.connect();
    const w = FakeWorker.instances[0];
    expect(auth).toHaveBeenCalledTimes(1);

    s.setGuest(true);
    w.onmessage!({ data: { type: 'url-request' } } as MessageEvent);
    await vi.advanceTimersByTimeAsync(5);
    expect(auth).toHaveBeenCalledTimes(1); // not consulted while logged out
    expect(w.posted[1]).toMatchObject({ type: 'url', url: 'wss://x/ws' });
    expect(w.posted[1].firstMessage).toBeUndefined();

    s.setGuest(false); // next login: auth() is the source of truth again
    w.onmessage!({ data: { type: 'url-request' } } as MessageEvent);
    await vi.advanceTimersByTimeAsync(5);
    expect(auth).toHaveBeenCalledTimes(2);
    expect(w.posted[2]).toMatchObject({ firstMessage: { login: TOKEN } });
    s[Symbol.dispose]();
  });

  it('a socket created in guest mode never sends a token', async () => {
    const s = new WorkerSocket('wss://x/ws', { authToken: TOKEN, guest: true, workerUrl: 'w.js' });
    await s.connect();
    expect(JSON.stringify(FakeWorker.instances[0].posted[0])).not.toContain(TOKEN);
    s[Symbol.dispose]();
  });
});

describe('WorkerSocket — inline worker object URL', () => {
  class FakeWorker {
    static instances: FakeWorker[] = [];
    onmessage: ((ev: MessageEvent) => void) | null = null;
    constructor() { FakeWorker.instances.push(this); }
    postMessage() {}
    terminate() {}
  }
  let created: string[];
  let revoked: string[];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWorker.instances = [];
    created = [];
    revoked = [];
    vi.stubGlobal('Worker', FakeWorker);
    URL.createObjectURL = (() => { const u = `blob:inline-${created.length}`; created.push(u); return u; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((u: string) => { revoked.push(u); }) as typeof URL.revokeObjectURL;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  });

  it('is revoked once the worker has loaded (its first message)', async () => {
    const s = new WorkerSocket('wss://x/ws');
    await s.connect();
    expect(created).toHaveLength(1);
    expect(revoked).toEqual([]); // still needed until the script is fetched

    FakeWorker.instances[0].onmessage!({ data: { type: 'state', state: 'connecting' } } as MessageEvent);
    expect(revoked).toEqual([created[0]]);
    s[Symbol.dispose]();
    expect(revoked).toHaveLength(1); // not revoked twice
  });

  it('is revoked on disconnect if the worker never answered', async () => {
    const s = new WorkerSocket('wss://x/ws');
    await s.connect();
    s.disconnect();
    expect(revoked).toEqual([created[0]]);
  });

  it('a user-supplied workerUrl is never touched', async () => {
    const s = new WorkerSocket('wss://x/ws', { workerUrl: 'w.js' });
    await s.connect();
    FakeWorker.instances[0].onmessage!({ data: { type: 'state', state: 'connecting' } } as MessageEvent);
    s.disconnect();
    expect(created).toEqual([]);
    expect(revoked).toEqual([]);
  });
});
