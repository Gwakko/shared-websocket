import { describe, it, expect } from 'vitest';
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
});
