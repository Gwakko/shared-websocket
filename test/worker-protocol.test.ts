import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { MockWebSocket } from './mocks/websocket';

/**
 * Runs the real worker sources inside a fake worker scope and drives them over
 * the postMessage protocol. Both the built-in worker and the copy-paste template
 * go through the SAME tests, so the template can't silently drift from the
 * protocol again (url-request / url / url-failed / reconnect …).
 */
const SOURCES: Array<[string, string]> = [
  ['built-in socket.worker.ts', 'src/worker/socket.worker.ts'],
  ['socket.worker.template.txt', 'src/worker/socket.worker.template.txt'],
  // The worker WorkerSocket inlines as a Blob when no workerUrl is given.
  ['inline blob worker (WorkerSocket)', 'blob:inline'],
];

/** Capture the JS that WorkerSocket would hand to `new Worker(blobUrl)`. */
async function inlineBlobSource(): Promise<string> {
  let blob: Blob | undefined;
  const FakeWorker = class { onmessage = null; postMessage() {} terminate() {} };
  vi.stubGlobal('Worker', FakeWorker);
  const orig = URL.createObjectURL;
  URL.createObjectURL = ((b: Blob) => { blob = b; return 'blob:fake'; }) as typeof URL.createObjectURL;
  try {
    const { WorkerSocket } = await import('../src/WorkerSocket');
    await new WorkerSocket('wss://x').connect();
  } finally {
    URL.createObjectURL = orig;
    vi.unstubAllGlobals();
  }
  return blob!.text();
}

interface Scope {
  posted: Array<Record<string, unknown>>;
  send(cmd: Record<string, unknown>): void;
  states(): string[];
  urlRequests(): number;
}

async function load(path: string): Promise<Scope> {
  const code = path === 'blob:inline'
    ? await inlineBlobSource()
    : ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
  const posted: Array<Record<string, unknown>> = [];
  const self: { postMessage(m: Record<string, unknown>): void; onmessage: ((ev: { data: unknown }) => void) | null } = {
    postMessage: (m) => { posted.push(m); },
    onmessage: null,
  };
  new Function('self', 'WebSocket', code)(self, MockWebSocket);
  return {
    posted,
    send: (cmd) => self.onmessage!({ data: cmd }),
    states: () => posted.filter((m) => m.type === 'state').map((m) => m.state as string),
    urlRequests: () => posted.filter((m) => m.type === 'url-request').length,
  };
}

describe.each(SOURCES)('worker protocol — %s', (_name, path) => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.reset();
  });
  afterEach(() => vi.useRealTimers());

  const connect = (w: Scope, extra: Record<string, unknown> = {}) => {
    w.send({ type: 'connect', url: 'wss://x/?token=old', protocols: [], ...extra });
    MockWebSocket.last().open();
  };

  it('with refreshUrl: asks for a fresh URL before reconnecting and uses the reply', async () => {
    const w = await load(path);
    connect(w, { refreshUrl: true });
    const before = MockWebSocket.instances.length;

    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.urlRequests()).toBe(1);
    expect(MockWebSocket.instances.length).toBe(before); // waiting for the reply

    w.send({ type: 'url', url: 'wss://x/?token=new' });
    expect(MockWebSocket.instances.length).toBe(before + 1);
    expect(MockWebSocket.last().url).toBe('wss://x/?token=new');
  });

  it('without refreshUrl: reconnects directly with the original URL (no url-request)', async () => {
    const w = await load(path);
    connect(w);
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.urlRequests()).toBe(0);
    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.last().url).toBe('wss://x/?token=old');
  });

  it('url-failed gives up (state failed) instead of reconnecting', async () => {
    const w = await load(path);
    connect(w, { refreshUrl: true });
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    w.send({ type: 'url-failed' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.states().at(-1)).toBe('failed');
    expect(MockWebSocket.instances.length).toBe(1);
  });

  it('reconnect with a url swaps to it immediately', async () => {
    const w = await load(path);
    connect(w, { refreshUrl: true });
    w.send({ type: 'reconnect', url: 'wss://x/?token=fresh' });
    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.last().url).toBe('wss://x/?token=fresh');
  });

  it('a stale url reply after a manual reconnect is ignored', async () => {
    const w = await load(path);
    connect(w, { refreshUrl: true });
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000); // url-request outstanding
    w.send({ type: 'reconnect', url: 'wss://x/?token=manual' });
    const count = MockWebSocket.instances.length;
    w.send({ type: 'url', url: 'wss://x/?token=stale' });
    expect(MockWebSocket.instances.length).toBe(count);
    expect(MockWebSocket.last().url).toBe('wss://x/?token=manual');
  });

  it('an auth-failure close code stops reconnecting (state failed)', async () => {
    const w = await load(path);
    connect(w, { authFailureCloseCodes: [1008] });
    MockWebSocket.last().serverClose(1008);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.states().at(-1)).toBe('failed');
    expect(MockWebSocket.instances.length).toBe(1);
  });

  it('heartbeat watchdog reconnect asks for a fresh URL instead of reusing the stale one', async () => {
    const w = await load(path);
    connect(w, { refreshUrl: true, heartbeatInterval: 500, heartbeatTimeout: 1000 });
    const before = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(4000); // silence → watchdog fires
    expect(w.urlRequests()).toBeGreaterThanOrEqual(1);
    expect(MockWebSocket.instances.length).toBe(before); // never reconnected with the old URL
    w.send({ type: 'url', url: 'wss://x/?token=new' });
    expect(MockWebSocket.last().url).toBe('wss://x/?token=new');
  });

  it('connectTimeout: abandons an attempt that never opens and retries', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/', protocols: [], connectTimeout: 500, reconnectMaxDelay: 1000 });
    const first = MockWebSocket.last();
    await vi.advanceTimersByTimeAsync(499);
    expect(MockWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(first.readyState).toBe(MockWebSocket.CLOSED);
    await vi.advanceTimersByTimeAsync(3000); // backoff, then a fresh attempt
    expect(MockWebSocket.instances.length).toBeGreaterThan(1);
  });

  it('connectTimeout: an attempt that opens in time is left alone', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/', protocols: [], connectTimeout: 500 });
    const sock = MockWebSocket.last();
    await vi.advanceTimersByTimeAsync(300);
    sock.open();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sock.readyState).toBe(MockWebSocket.OPEN);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('messageTtl: frames buffered offline for longer than the ttl are dropped on flush', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/', protocols: [], messageTtl: 1000 });
    const sock = MockWebSocket.last(); // still connecting: sends are buffered
    w.send({ type: 'send', data: { n: 'old' } });
    await vi.advanceTimersByTimeAsync(1500);
    w.send({ type: 'send', data: { n: 'fresh' } });
    sock.open();
    const sent = sock.sent.map((x) => JSON.parse(x as string));
    expect(sent).toContainEqual({ n: 'fresh' });
    expect(sent).not.toContainEqual({ n: 'old' });
    expect(w.posted.filter((m) => m.type === 'expired').map((m) => m.data)).toEqual([{ n: 'old' }]);
  });

  it('messageTtl off (default): old buffered frames are still delivered', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/', protocols: [] });
    const sock = MockWebSocket.last();
    w.send({ type: 'send', data: { n: 'old' } });
    await vi.advanceTimersByTimeAsync(60_000);
    sock.open();
    expect(sock.sent.map((x) => JSON.parse(x as string))).toContainEqual({ n: 'old' });
  });

  it('honours pingPayload on heartbeat', async () => {
    const w = await load(path);
    connect(w, { heartbeatInterval: 1000, pingPayload: { type: 'hello' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.last().sent.map((s) => JSON.parse(s as string))).toContainEqual({ type: 'hello' });
  });
  it('first-message: the auth frame is the first thing sent on open, before buffered frames', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/', protocols: [], firstMessage: { login: 'tok1' } });
    w.send({ type: 'send', data: { early: true } }); // buffered while connecting
    MockWebSocket.last().open();
    expect(MockWebSocket.last().sent.map((x) => JSON.parse(x as string))).toEqual([{ login: 'tok1' }, { early: true }]);
  });

  it('first-message: url reply refreshes the auth frame; a plain reconnect with a url clears it', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/', protocols: [], firstMessage: { login: 'tok1' }, refreshUrl: true });
    MockWebSocket.last().open();
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    w.send({ type: 'url', url: 'wss://x/', protocols: [], firstMessage: { login: 'tok2' } });
    MockWebSocket.last().open();
    expect(MockWebSocket.last().sent.map((x) => JSON.parse(x as string))[0]).toEqual({ login: 'tok2' });

    // Manual reconnect to a token-less config must not resend a stale frame.
    w.send({ type: 'reconnect', url: 'wss://x/', protocols: [] });
    MockWebSocket.last().open();
    expect(MockWebSocket.last().sent).toEqual([]);
  });

  it('subprotocol: protocols from url / reconnect replies are used for the next socket', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/', protocols: ['chat', 'bearer.old'], refreshUrl: true });
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    w.send({ type: 'url', url: 'wss://x/', protocols: ['chat', 'bearer.new'] });
    expect(MockWebSocket.last().protocols).toEqual(['chat', 'bearer.new']);
    w.send({ type: 'reconnect', url: 'wss://x/', protocols: ['chat', 'bearer.newer'] });
    expect(MockWebSocket.last().protocols).toEqual(['chat', 'bearer.newer']);
  });
  it('params updates URL/protocols/auth frame for the NEXT reconnect without touching the live socket', async () => {
    const w = await load(path);
    w.send({ type: 'connect', url: 'wss://x/?token=old', protocols: ['chat'], firstMessage: { login: 'old' } });
    const live = MockWebSocket.last();
    live.open();

    w.send({ type: 'params', url: 'wss://x/', protocols: ['chat'] }); // logout: token-free params
    expect(MockWebSocket.instances).toHaveLength(1); // still the same live socket
    expect(live.readyState).toBe(MockWebSocket.OPEN);

    live.serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000); // automatic reconnect (no refreshUrl in this config)
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.last().url).toBe('wss://x/');
    MockWebSocket.last().open();
    expect(MockWebSocket.last().sent).toEqual([]); // stale first-message auth frame is gone
  });
});
