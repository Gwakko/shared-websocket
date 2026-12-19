import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

const frames = (s: MockWebSocket) => s.sent.map((x) => JSON.parse(x as string));

async function makeLeader() {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  return { ws, sock };
}

describe('request() AbortSignal', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rejects immediately and sends nothing when the signal is already aborted', async () => {
    const { ws, sock } = await makeLeader();
    const before = sock.sent.length;
    const ac = new AbortController();
    ac.abort();
    await expect(ws.request('q', {}, { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(sock.sent.length).toBe(before);
    ws.disconnect();
  });

  it('rejects with signal.reason when aborted while pending (leader)', async () => {
    const { ws, sock } = await makeLeader();
    const ac = new AbortController();
    const p = ws.request('q', {}, { signal: ac.signal, timeout: 5000 });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(5);
    const id = frames(sock).find((f) => f.event === 'q').requestId;
    const reason = new Error('user cancelled');
    ac.abort(reason);
    await expect(p).rejects.toBe(reason);
    // late response is a harmless no-op
    sock.emit(JSON.stringify({ event: 'r', requestId: id, data: 1 }));
    await vi.advanceTimersByTimeAsync(10);
    ws.disconnect();
  });

  it('abort after the response is a no-op', async () => {
    const { ws, sock } = await makeLeader();
    const ac = new AbortController();
    const p = ws.request('q', {}, { signal: ac.signal });
    await vi.advanceTimersByTimeAsync(5);
    const id = frames(sock).find((f) => f.event === 'q').requestId;
    sock.emit(JSON.stringify({ event: 'r', requestId: id, data: 'ok' }));
    await expect(p).resolves.toBe('ok');
    ac.abort();
    ws.disconnect();
  });

  it('numeric timeout still works', async () => {
    const { ws } = await makeLeader();
    const p = ws.request('q', {}, 100);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(150);
    await expect(p).rejects.toThrow(/timeout/);
    ws.disconnect();
  });

  it('aborts a follower request', async () => {
    const leader = await makeLeader();
    const follower = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const fp = follower.connect();
    await vi.advanceTimersByTimeAsync(80);
    await fp;
    const ac = new AbortController();
    const p = follower.request('q', {}, { signal: ac.signal, timeout: 5000 });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(5);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    // no timer left to fire a second rejection
    await vi.advanceTimersByTimeAsync(6000);
    follower.disconnect();
    leader.ws.disconnect();
  });
});

describe('request() typed pairs', () => {
  it('infers response type from the request map', () => {
    type Reqs = { 'user.get': { data: { id: number }; response: { name: string } } };
    const ws = new SharedWebSocket<Record<string, unknown>, Reqs>('wss://x');
    const typed = async () => {
      const r = await ws.request('user.get', { id: 1 });
      const name: string = r.name;
      // @ts-expect-error wrong payload
      void ws.request('user.get', { id: 'x' });
      return name;
    };
    void typed;
    expect(true).toBe(true);
  });
});
