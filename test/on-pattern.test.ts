import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

async function makeLeader() {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  sock.open();
  await vi.advanceTimersByTimeAsync(5);
  return { ws, sock };
}
const emit = async (s: MockWebSocket, event: string, data: unknown) => {
  s.emit(JSON.stringify({ event, data }));
  await vi.advanceTimersByTimeAsync(5);
};

describe('onPattern()', () => {
  let reported: unknown[];
  beforeEach(() => {
    vi.useFakeTimers();
    reported = [];
    vi.stubGlobal('reportError', (e: unknown) => reported.push(e));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('matches a glob and passes the concrete event name', async () => {
    const { ws, sock } = await makeLeader();
    const seen: Array<[unknown, string]> = [];
    ws.onPattern('order.*', (d, e) => seen.push([d, e]));
    await emit(sock, 'order.created', 1);
    await emit(sock, 'order.paid.late', 2);
    await emit(sock, 'orders', 3);
    await emit(sock, 'xorder.created', 4);
    expect(seen).toEqual([[1, 'order.created'], [2, 'order.paid.late']]);
    ws.disconnect();
  });

  it('treats regex metacharacters literally and "*" as match-all', async () => {
    const { ws, sock } = await makeLeader();
    const dots: string[] = [];
    const all: string[] = [];
    ws.onPattern('a.b', (_d, e) => dots.push(e));
    ws.onPattern('*', (_d, e) => all.push(e));
    await emit(sock, 'a.b', 1);
    await emit(sock, 'axb', 2);
    expect(dots).toEqual(['a.b']);
    expect(all).toEqual(['a.b', 'axb']);
    ws.disconnect();
  });

  it('unsubscribe stops delivery; one throwing handler does not block others', async () => {
    const { ws, sock } = await makeLeader();
    const seen: number[] = [];
    const off = ws.onPattern('x.*', (d) => seen.push(d as number));
    ws.onPattern('x.*', () => {
      throw new Error('boom');
    });
    await emit(sock, 'x.a', 1);
    off();
    await emit(sock, 'x.b', 2);
    expect(seen).toEqual([1]);
    expect(reported).toHaveLength(2); // throwing handler ran for x.a and x.b and was reported, not swallowed
    ws.disconnect();
  });

  it('exact-name handlers still fire alongside patterns', async () => {
    const { ws, sock } = await makeLeader();
    const order: string[] = [];
    ws.onPattern('ping*', () => order.push('pattern'));
    ws.on('ping', () => order.push('exact'));
    await emit(sock, 'ping', 1);
    expect(order).toEqual(['exact', 'pattern']);
    ws.disconnect();
  });
});
