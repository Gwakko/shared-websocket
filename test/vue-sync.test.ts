// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick } from 'vue';
import { SharedWebSocket } from '../src/SharedWebSocket';
import { SharedWebSocketKey, useSocketSync } from '../src/adapters/vue';

describe('vue useSocketSync with unsync()', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }));
  afterEach(() => vi.useRealTimers());

  it('a removal resets to the initial value and is NOT synced back (the key stays deleted)', async () => {
    const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
    const cp = ws.connect();
    await vi.advanceTimersByTimeAsync(80);
    await cp;

    let theme!: ReturnType<typeof useSocketSync<string>>;
    const Comp = defineComponent({
      setup() {
        theme = useSocketSync<string>('theme', 'light');
        return () => h('div');
      },
    });
    const app = createApp(Comp);
    app.provide(SharedWebSocketKey, ws);
    app.mount(document.createElement('div'));

    ws.sync('theme', 'dark');
    await vi.advanceTimersByTimeAsync(10);
    await nextTick();
    expect(theme.value).toBe('dark');

    ws.unsync('theme');
    await vi.advanceTimersByTimeAsync(10);
    await nextTick();
    await vi.advanceTimersByTimeAsync(10);
    expect(theme.value).toBe('light');
    expect(ws.getSync('theme')).toBeUndefined(); // not resurrected by the watcher

    theme.value = 'blue'; // normal local edits still sync
    await nextTick();
    expect(ws.getSync('theme')).toBe('blue');

    app.unmount();
    ws.disconnect();
  });
});
