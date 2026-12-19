import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { SharedWebSocketKey, useSocketPattern, useSocketStats, useSocketStatus } from '../src/adapters/vue';
import { MockWebSocket } from './mocks/websocket';

/** Run composables inside a real component setup() (SSR render: no DOM needed). */
async function mountHooks<T>(ws: SharedWebSocket, setup: () => T): Promise<T> {
  let result!: T;
  const Comp = defineComponent({
    setup() {
      result = setup();
      return () => h('div');
    },
  });
  const app = createSSRApp(Comp);
  app.provide(SharedWebSocketKey, ws);
  await renderToString(app);
  return result;
}

async function makeLeader() {
  const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
  const cp = ws.connect();
  await vi.advanceTimersByTimeAsync(80);
  await cp;
  const sock = MockWebSocket.last();
  return { ws, sock };
}

describe('vue adapter', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it('useSocketStatus updates from socket events, well before the 1s safety interval', async () => {
    const { ws, sock } = await makeLeader();
    const status = await mountHooks(ws, () => useSocketStatus());
    expect(status.connected.value).toBe(false);

    sock.open();
    await vi.advanceTimersByTimeAsync(10); // << 1000ms
    expect(status.connected.value).toBe(true);
    expect(status.state.value).toBe('connected');
    expect(status.tabRole.value).toBe('leader');

    sock.serverClose(1006);
    await vi.advanceTimersByTimeAsync(10);
    expect(status.connected.value).toBe(false);
    expect(status.state.value).toBe('reconnecting');
    ws.disconnect();
  });

  it('useSocketPattern delivers matching events with their names', async () => {
    const { ws, sock } = await makeLeader();
    sock.open();
    const seen: Array<[unknown, string]> = [];
    await mountHooks(ws, () => useSocketPattern('order.*', (d, e) => seen.push([d, e])));
    sock.emit(JSON.stringify({ event: 'order.created', data: 1 }));
    sock.emit(JSON.stringify({ event: 'chat.msg', data: 2 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(seen).toEqual([[1, 'order.created']]);
    ws.disconnect();
  });

  it('useSocketStats reflects counters and refreshes on its interval', async () => {
    const { ws, sock } = await makeLeader();
    sock.open();
    const stats = await mountHooks(ws, () => useSocketStats(500));
    expect(stats.value.framesReceived).toBe(0);
    sock.emit(JSON.stringify({ event: 'x', data: 1 }));
    await vi.advanceTimersByTimeAsync(600);
    expect(stats.value.framesReceived).toBe(1);
    ws.disconnect();
  });
});
