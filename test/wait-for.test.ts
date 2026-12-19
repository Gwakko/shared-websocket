import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

async function makeLeader() {
  const ws = new SharedWebSocket<{ done: { id: number } }>('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  await vi.advanceTimersByTimeAsync(5);
  return { ws, sock };
}
const emit = (s: MockWebSocket, id: number) => s.emit(JSON.stringify({ event: 'done', data: { id } }));

describe('waitFor()', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves with the next event payload and removes its listener', async () => {
    const { ws, sock } = await makeLeader();
    const p = ws.waitFor('done');
    emit(sock, 1);
    await expect(p).resolves.toEqual({ id: 1 });
    // a second event must not re-resolve or throw
    emit(sock, 2);
    await vi.advanceTimersByTimeAsync(5);
    ws.disconnect();
  });

  it('skips events the filter rejects', async () => {
    const { ws, sock } = await makeLeader();
    const p = ws.waitFor('done', { filter: (d) => d.id === 7 });
    emit(sock, 1);
    emit(sock, 7);
    await expect(p).resolves.toEqual({ id: 7 });
    ws.disconnect();
  });

  it('rejects on timeout', async () => {
    const { ws } = await makeLeader();
    const p = ws.waitFor('done', { timeout: 100 });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(150);
    await expect(p).rejects.toThrow(/timeout/);
    ws.disconnect();
  });

  it('rejects on abort, and immediately for an already-aborted signal', async () => {
    const { ws, sock } = await makeLeader();
    const ac = new AbortController();
    const p = ws.waitFor('done', { signal: ac.signal });
    p.catch(() => {});
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    emit(sock, 1); // listener is gone
    await vi.advanceTimersByTimeAsync(5);

    const done = new AbortController();
    done.abort();
    await expect(ws.waitFor('done', { signal: done.signal })).rejects.toMatchObject({ name: 'AbortError' });
    ws.disconnect();
  });

  it('a throwing filter rejects the promise', async () => {
    const { ws, sock } = await makeLeader();
    const p = ws.waitFor('done', {
      filter: () => {
        throw new Error('bad filter');
      },
    });
    p.catch(() => {});
    emit(sock, 1);
    await expect(p).rejects.toThrow('bad filter');
    ws.disconnect();
  });
});
