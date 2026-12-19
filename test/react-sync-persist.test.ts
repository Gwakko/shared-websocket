// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SharedWebSocketProvider, useSocketSync } from '../src/adapters/react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('react useSocketSync + syncPersist', () => {
  afterEach(() => vi.useRealTimers());

  it('shows the restored value, not initialValue, when the socket appears after the first render', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };

    // Seed storage as an earlier session would have.
    const { SharedWebSocket } = await import('../src/SharedWebSocket');
    const seed = new SharedWebSocket('wss://x', { electionTimeout: 50, syncPersist: { storage } });
    const cp = seed.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;
    seed.sync('theme', 'dark');
    await vi.advanceTimersByTimeAsync(10);
    seed.disconnect();

    let seen = '';
    function Probe() {
      const [v] = useSocketSync<string>('theme', 'light');
      seen = v;
      return null;
    }
    const root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(
        createElement(SharedWebSocketProvider, {
          url: 'wss://x',
          options: { electionTimeout: 50, syncPersist: { storage } },
          children: createElement(Probe),
        }),
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(seen).toBe('dark');
    await act(async () => root.unmount());
  });
});
