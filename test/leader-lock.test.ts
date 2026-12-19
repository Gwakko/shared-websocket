import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MessageBus } from '../src/MessageBus';
import { TabCoordinator, type LockManagerLike } from '../src/TabCoordinator';

/** Minimal in-memory exclusive Web Locks implementation (shared by all "tabs"). */
function makeLocks(): LockManagerLike & { held: boolean } {
  let held = false;
  const queue: Array<() => void> = [];
  const grant = async (cb: (l: unknown) => unknown, done: () => void) => {
    held = true;
    try {
      await cb({});
    } finally {
      held = false;
      done();
      queue.shift()?.();
    }
  };
  const mgr = {
    get held() {
      return held;
    },
    request(_name: string, opts: { signal?: AbortSignal; ifAvailable?: boolean }, cb: (l: unknown) => unknown) {
      return new Promise((resolve, reject) => {
        const run = () => void grant(cb, () => resolve(undefined));
        if (!held) return run();
        if (opts.ifAvailable) {
          void Promise.resolve(cb(null)).then(resolve);
          return;
        }
        const entry = () => {
          if (opts.signal?.aborted) return queue.shift()?.(); // skipped
          run();
        };
        queue.push(entry);
        opts.signal?.addEventListener('abort', () => {
          const i = queue.indexOf(entry);
          if (i !== -1) queue.splice(i, 1);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    },
  };
  return mgr;
}

const OPTS = { electionTimeout: 50, leaderTimeout: 60_000, leaderPingTimeout: 100, heartbeatInterval: 200 };

function makeTab(id: string, locks: LockManagerLike) {
  const bus = new MessageBus('lock-chan', id);
  const coord = new TabCoordinator(bus, id, { ...OPTS, locks });
  return { id, coord, dispose: () => { coord[Symbol.dispose](); bus[Symbol.dispose](); } };
}

async function elect(t: ReturnType<typeof makeTab>) {
  const p = t.coord.elect();
  await vi.advanceTimersByTimeAsync(60);
  await p;
}

describe('leader lock (Web Locks accelerator)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('the leader holds the lock and a follower takes over right after it leaves, long before leaderTimeout', async () => {
    const locks = makeLocks();
    const a = makeTab('a', locks);
    const b = makeTab('b', locks);
    await elect(a);
    await elect(b);
    expect(a.coord.isLeader).toBe(true);
    expect(b.coord.isLeader).toBe(false);
    expect(locks.held).toBe(true);

    // leaderTimeout is 60s; with the lock the takeover must happen within ~1s.
    // Simulate a crash: lock is released without any abdicate message.
    (a.coord as unknown as { releaseLock: () => void }).releaseLock();
    (a.coord as unknown as { _isLeader: boolean })._isLeader = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(b.coord.isLeader).toBe(true);
    a.dispose();
    b.dispose();
  });

  it('a live leader that holds no lock rejects the election; the follower backs off, no spin', async () => {
    const locks = makeLocks();
    const legacy = makeTab('a', { request: () => new Promise(() => {}) } as LockManagerLike); // never gets the lock
    const b = makeTab('b', locks);
    await elect(legacy);
    await elect(b);
    expect(legacy.coord.isLeader).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.coord.isLeader).toBe(false);
    expect(legacy.coord.isLeader).toBe(true);
    legacy.dispose();
    b.dispose();
  });

  it('releases the lock on dispose so the next tab can lead', async () => {
    const locks = makeLocks();
    const a = makeTab('a', locks);
    const b = makeTab('b', locks);
    await elect(a);
    await elect(b);
    a.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(b.coord.isLeader).toBe(true);
    b.dispose();
  });

  it('without a lock manager behaviour is unchanged', async () => {
    const bus = new MessageBus('plain', 'a');
    const c = new TabCoordinator(bus, 'a', OPTS);
    await elect({ coord: c } as ReturnType<typeof makeTab>);
    expect(c.isLeader).toBe(true);
    c[Symbol.dispose]();
    bus[Symbol.dispose]();
  });
});
