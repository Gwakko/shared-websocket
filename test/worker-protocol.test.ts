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
];

interface Scope {
  posted: Array<Record<string, unknown>>;
  send(cmd: Record<string, unknown>): void;
  states(): string[];
  urlRequests(): number;
}

function load(path: string): Scope {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const { outputText: code } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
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
    const w = load(path);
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
    const w = load(path);
    connect(w);
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.urlRequests()).toBe(0);
    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.last().url).toBe('wss://x/?token=old');
  });

  it('url-failed gives up (state failed) instead of reconnecting', async () => {
    const w = load(path);
    connect(w, { refreshUrl: true });
    MockWebSocket.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(2000);
    w.send({ type: 'url-failed' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.states().at(-1)).toBe('failed');
    expect(MockWebSocket.instances.length).toBe(1);
  });

  it('reconnect with a url swaps to it immediately', () => {
    const w = load(path);
    connect(w, { refreshUrl: true });
    w.send({ type: 'reconnect', url: 'wss://x/?token=fresh' });
    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.last().url).toBe('wss://x/?token=fresh');
  });

  it('a stale url reply after a manual reconnect is ignored', async () => {
    const w = load(path);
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
    const w = load(path);
    connect(w, { authFailureCloseCodes: [1008] });
    MockWebSocket.last().serverClose(1008);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.states().at(-1)).toBe('failed');
    expect(MockWebSocket.instances.length).toBe(1);
  });

  it('honours pingPayload on heartbeat', async () => {
    const w = load(path);
    connect(w, { heartbeatInterval: 1000, pingPayload: { type: 'hello' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.last().sent.map((s) => JSON.parse(s as string))).toContainEqual({ type: 'hello' });
  });
});
