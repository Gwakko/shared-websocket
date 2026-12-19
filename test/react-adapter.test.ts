// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SharedWebSocket } from '../src/SharedWebSocket';
import {
  SharedWebSocketProvider,
  useSharedWebSocket,
  useSocketPattern,
  useSocketStats,
  useSocketStatus,
} from '../src/adapters/react';
import { MockWebSocket } from './mocks/websocket';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Probe {
  status?: ReturnType<typeof useSocketStatus>;
  stats?: ReturnType<typeof useSocketStats>;
  seen: Array<[unknown, string]>;
  ws?: SharedWebSocket | null;
}

function Probe({ probe }: { probe: Probe }) {
  probe.ws = useSharedWebSocket();
  probe.status = useSocketStatus();
  probe.stats = useSocketStats(500);
  useSocketPattern<unknown>('order.*', (d, e) => probe.seen.push([d, e]));
  return null;
}

describe('react adapter', () => {
  let root: Root;
  let probe: Probe;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    probe = { seen: [] };
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(
        createElement(
          SharedWebSocketProvider,
          { url: 'wss://x', options: { electionTimeout: 50 }, children: createElement(Probe, { probe }) },
        ),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100); // election → leader, socket created
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  it('useSocketStatus follows connect/disconnect events, not just the 1s poll', async () => {
    expect(probe.status?.connected).toBe(false);
    await act(async () => {
      MockWebSocket.last().open();
      await vi.advanceTimersByTimeAsync(10); // << 1000ms
    });
    expect(probe.status?.connected).toBe(true);
    expect(probe.status?.state).toBe('connected');
    expect(probe.status?.tabRole).toBe('leader');

    await act(async () => {
      MockWebSocket.last().serverClose(1006);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(probe.status?.connected).toBe(false);
    expect(probe.status?.state).toBe('reconnecting');
  });

  it('useSocketPattern delivers matching events with their names', async () => {
    const sock = MockWebSocket.last();
    await act(async () => {
      sock.open();
      sock.emit(JSON.stringify({ event: 'order.created', data: 1 }));
      sock.emit(JSON.stringify({ event: 'chat.msg', data: 2 }));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(probe.seen).toEqual([[1, 'order.created']]);
  });

  it('useSocketStats refreshes on its interval', async () => {
    const sock = MockWebSocket.last();
    await act(async () => {
      sock.open();
      sock.emit(JSON.stringify({ event: 'x', data: 1 }));
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(probe.stats?.framesReceived).toBe(1);
  });
});
