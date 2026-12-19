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

const sentFor = (sock: MockWebSocket, event: string) => frames(sock).filter((f) => f.event === event);

describe('request() response matching', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends a requestId and resolves only on the frame echoing it', async () => {
    const { ws, sock } = await makeLeader();
    const a = ws.request('q.a', { n: 1 }, 1000);
    const b = ws.request('q.b', { n: 2 }, 1000);
    await vi.advanceTimersByTimeAsync(5);
    const idA = sentFor(sock, 'q.a')[0].requestId;
    const idB = sentFor(sock, 'q.b')[0].requestId;
    expect(idA).toBeTruthy();
    expect(idA).not.toBe(idB);

    // Responses arrive out of order and on unrelated event names.
    sock.emit(JSON.stringify({ event: 'resp', requestId: idB, data: 'for-b' }));
    sock.emit(JSON.stringify({ event: 'resp', requestId: idA, data: 'for-a' }));
    await expect(a).resolves.toBe('for-a');
    await expect(b).resolves.toBe('for-b');
    ws.disconnect();
  });

  it('ignores an unrelated frame that carries someone else\'s requestId', async () => {
    const { ws, sock } = await makeLeader();
    const p = ws.request('q.a', {}, 200);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(5);
    sock.emit(JSON.stringify({ event: 'q.a', requestId: 'not-mine', data: 'wrong' }));
    await vi.advanceTimersByTimeAsync(300);
    await expect(p).rejects.toThrow(/timeout/);
    ws.disconnect();
  });

  it('legacy echo (no requestId): each response resolves exactly one same-event request, oldest first', async () => {
    const { ws, sock } = await makeLeader();
    const first = ws.request('q', { n: 1 }, 1000);
    const second = ws.request('q', { n: 2 }, 1000);
    await vi.advanceTimersByTimeAsync(5);

    sock.emit(JSON.stringify({ event: 'q', data: 'r1' }));
    await expect(first).resolves.toBe('r1');
    let secondDone = false;
    second.then(() => { secondDone = true; }, () => {});
    await vi.advanceTimersByTimeAsync(5);
    expect(secondDone).toBe(false); // r1 must not also resolve the second request

    sock.emit(JSON.stringify({ event: 'q', data: 'r2' }));
    await expect(second).resolves.toBe('r2');
    ws.disconnect();
  });
});
