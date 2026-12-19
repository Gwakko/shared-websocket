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
  return { ws, sock };
}

describe('server frames cannot fire internal handlers by event name', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a wire event named like a sync key does not trigger onSync', async () => {
    const { ws, sock } = await makeLeader();
    const seen: unknown[] = [];
    ws.onSync('theme', (v) => seen.push(v));

    sock.emit(JSON.stringify({ event: 'sync:theme', data: 'evil' }));
    await vi.advanceTimersByTimeAsync(5);
    expect(seen).toEqual([]);

    ws.sync('theme', 'dark'); // the real path still works
    expect(seen).toEqual(['dark']);
    ws.disconnect();
  });

  it('a wire event named like a lifecycle key does not trigger lifecycle handlers', async () => {
    const { ws, sock } = await makeLeader();
    const auth: unknown[] = [];
    const errors: unknown[] = [];
    ws.onAuthChange((a) => auth.push(a));
    ws.onError((e) => errors.push(e));

    for (const name of ['$lifecycle:auth', '\u001e$lifecycle:auth', '\u001e$lifecycle:error']) {
      sock.emit(JSON.stringify({ event: name, data: 'x' }));
    }
    await vi.advanceTimersByTimeAsync(5);
    expect(auth).toEqual([]);
    expect(errors).toEqual([]);
    ws.disconnect();
  });
});
