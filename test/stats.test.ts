import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { MockWebSocket } from './mocks/websocket';

describe('ws.stats', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function makeLeader() {
    const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    const sock = MockWebSocket.last();
    sock.open();
    return { ws, sock };
  }

  it('starts at zero', () => {
    const ws = new SharedWebSocket('wss://x');
    expect(ws.stats).toMatchObject({
      framesSent: 0,
      framesReceived: 0,
      outgoingDropped: 0,
      incomingDropped: 0,
      reconnects: 0,
      pendingOutbox: 0,
      lastMessageAt: null,
    });
    ws.disconnect();
  });

  it('counts sent, received and dropped frames on the leader', async () => {
    const { ws, sock } = await makeLeader();
    const base = ws.stats.framesSent;
    ws.send('a', 1);
    ws.send('b', 2);
    expect(ws.stats.framesSent).toBe(base + 2);

    ws.use('outgoing', (m) => ((m as { event?: string }).event === 'nope' ? null : m));
    ws.send('nope', 1);
    expect(ws.stats.outgoingDropped).toBe(1);

    ws.use('incoming', (m) => ((m as { event?: string }).event === 'skip' ? null : m));
    sock.emit(JSON.stringify({ event: 'x', data: 1 }));
    sock.emit(JSON.stringify({ event: 'skip', data: 1 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(ws.stats.framesReceived).toBe(1);
    expect(ws.stats.incomingDropped).toBe(1);
    expect(ws.stats.lastMessageAt).not.toBeNull();
    expect(ws.stats.role).toBe('leader');
    ws.disconnect();
  });

  it('counts reconnects', async () => {
    const { ws, sock } = await makeLeader();
    sock.serverClose(1006);
    await vi.advanceTimersByTimeAsync(10);
    expect(ws.stats.reconnects).toBe(1);
    ws.disconnect();
  });
});
