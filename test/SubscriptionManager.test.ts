import { describe, it, expect, vi } from 'vitest';
import { SubscriptionManager } from '../src/SubscriptionManager';

describe('SubscriptionManager', () => {
  it('stream() with an already-aborted signal ends immediately instead of hanging', async () => {
    const subs = new SubscriptionManager();
    const ac = new AbortController();
    ac.abort();
    const got: unknown[] = [];
    const done = (async () => { for await (const v of subs.stream('e', ac.signal)) got.push(v); })();
    const result = await Promise.race([done.then(() => 'done'), new Promise((r) => setTimeout(() => r('hung'), 100))]);
    expect(result).toBe('done');
    expect(got).toEqual([]);
  });

  it('stream() still ends when aborted later', async () => {
    const subs = new SubscriptionManager();
    const ac = new AbortController();
    const got: unknown[] = [];
    const done = (async () => { for await (const v of subs.stream('e', ac.signal)) got.push(v); })();
    subs.emit('e', 1);
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    await done;
    expect(got).toEqual([1]);
  });

  it('lastMessages is bounded (high-cardinality event names do not leak)', () => {
    const subs = new SubscriptionManager();
    for (let i = 0; i < 5000; i++) subs.emit(`evt:${i}`, { i });
    const size = (subs as unknown as { lastMessages: Map<string, unknown> }).lastMessages.size;
    expect(size).toBeLessThanOrEqual(1000);
    expect(subs.getLastMessage('evt:4999')).toEqual({ i: 4999 });
    expect(subs.getLastMessage('evt:0')).toBeUndefined();
  });
  describe('stream() maxQueue', () => {
    /** Start consuming, let the generator subscribe, then emit while the consumer is parked. */
    async function collect(subs: SubscriptionManager, options: Parameters<SubscriptionManager['stream']>[2], emit: number[]) {
      const ac = new AbortController();
      const it = subs.stream('e', ac.signal, options);
      const first = it.next(); // subscribes; parks waiting for data
      await Promise.resolve();
      // Emit a burst synchronously: the consumer cannot run in between.
      for (const n of emit) subs.emit('e', n);
      const got: unknown[] = [(await first).value];
      for (let i = 1; i < Math.min(emit.length, (options?.maxQueue ?? Infinity)) + 0; i++) got.push((await it.next()).value);
      ac.abort();
      await it.return(undefined);
      return got;
    }

    it('drop-oldest (default) keeps the freshest events', async () => {
      const subs = new SubscriptionManager();
      // First emit wakes the parked consumer but it hasn't run yet, so the queue
      // holds [1..5] capped at 3 → [3,4,5].
      expect(await collect(subs, { maxQueue: 3 }, [1, 2, 3, 4, 5])).toEqual([3, 4, 5]);
    });

    it('drop-newest keeps the earliest events', async () => {
      const subs = new SubscriptionManager();
      expect(await collect(subs, { maxQueue: 3, overflow: 'drop-newest' }, [1, 2, 3, 4, 5])).toEqual([1, 2, 3]);
    });

    it('unbounded by default: nothing is dropped', async () => {
      const subs = new SubscriptionManager();
      const burst = Array.from({ length: 50 }, (_, i) => i);
      const ac = new AbortController();
      const it = subs.stream('e', ac.signal);
      const first = it.next();
      await Promise.resolve();
      for (const n of burst) subs.emit('e', n);
      const got = [(await first).value];
      for (let i = 1; i < burst.length; i++) got.push((await it.next()).value);
      ac.abort();
      expect(got).toEqual(burst);
    });

    it('onOverflow receives each dropped event (drop-oldest: evicted head)', async () => {
      const subs = new SubscriptionManager();
      const dropped: unknown[] = [];
      await collect(subs, { maxQueue: 3, onOverflow: (d) => dropped.push(d) }, [1, 2, 3, 4, 5]);
      expect(dropped).toEqual([1, 2]);
    });

    it('onOverflow receives each dropped event (drop-newest: the incoming one)', async () => {
      const subs = new SubscriptionManager();
      const dropped: unknown[] = [];
      await collect(subs, { maxQueue: 3, overflow: 'drop-newest', onOverflow: (d) => dropped.push(d) }, [1, 2, 3, 4, 5]);
      expect(dropped).toEqual([4, 5]);
    });

    it('onOverflow is not called when nothing is dropped', async () => {
      const subs = new SubscriptionManager();
      const dropped: unknown[] = [];
      await collect(subs, { maxQueue: 10, onOverflow: (d) => dropped.push(d) }, [1, 2, 3]);
      expect(dropped).toEqual([]);
    });

    it('a throwing onOverflow is reported and does not break the stream', async () => {
      const reported: unknown[] = [];
      vi.stubGlobal('reportError', (e: unknown) => reported.push(e));
      try {
        const subs = new SubscriptionManager();
        const got = await collect(subs, { maxQueue: 2, onOverflow: () => { throw new Error('boom'); } }, [1, 2, 3, 4]);
        expect(got).toEqual([3, 4]);
        expect(reported).toHaveLength(2);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('rejects a non-function onOverflow eagerly', () => {
      const subs = new SubscriptionManager();
      // @ts-expect-error not a function
      expect(() => subs.stream('e', undefined, { maxQueue: 1, onOverflow: 'x' })).toThrow(TypeError);
    });

    it('rejects invalid options eagerly (at call time)', () => {
      const subs = new SubscriptionManager();
      for (const maxQueue of [0, -1, 1.5, NaN]) {
        expect(() => subs.stream('e', undefined, { maxQueue })).toThrow(RangeError);
      }
      // @ts-expect-error invalid overflow value
      expect(() => subs.stream('e', undefined, { maxQueue: 1, overflow: 'nope' })).toThrow(RangeError);
    });

    it('is reachable through SharedWebSocket.stream and Channel.stream', async () => {
      const { SharedWebSocket } = await import('../src/SharedWebSocket');
      const ws = new SharedWebSocket('wss://x', { electionTimeout: 50 });
      expect(() => ws.stream('e', undefined, { maxQueue: 0 })).toThrow(RangeError);
      expect(() => ws.channel('c').stream('e', undefined, { maxQueue: 0 })).toThrow(RangeError);
      ws.disconnect();
    });
  });
});

describe('SubscriptionManager.off', () => {
  it('off(event, handler) also removes a handler registered with once()', () => {
    const subs = new SubscriptionManager();
    const seen: unknown[] = [];
    const handler = (d: unknown) => seen.push(d);
    subs.once('e', handler);
    subs.off('e', handler);
    subs.emit('e', 1);
    expect(seen).toEqual([]);
  });

  it('off(event, handler) removes both on() and once() registrations of that handler, and only that handler', () => {
    const subs = new SubscriptionManager();
    const a: unknown[] = [];
    const b: unknown[] = [];
    const ha = (d: unknown) => a.push(d);
    const hb = (d: unknown) => b.push(d);
    subs.on('e', ha);
    subs.once('e', ha);
    subs.once('e', hb);
    subs.off('e', ha);
    subs.emit('e', 1);
    expect(a).toEqual([]);
    expect(b).toEqual([1]);
  });

  it('a fired once() handler is gone and off() afterwards is harmless', () => {
    const subs = new SubscriptionManager();
    const seen: unknown[] = [];
    const h = (d: unknown) => seen.push(d);
    subs.once('e', h);
    subs.emit('e', 1);
    subs.emit('e', 2);
    expect(() => subs.off('e', h)).not.toThrow();
    expect(seen).toEqual([1]);
  });
});
