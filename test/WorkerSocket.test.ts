import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WorkerSocket } from '../src/WorkerSocket';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((ev: MessageEvent) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  constructor() { FakeWorker.instances.push(this); }
  postMessage(m: unknown) { this.posted.push(m); }
  terminate() { this.terminated = true; }
}

describe('WorkerSocket — async auth() races', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x' }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("forwards the worker's 'expired' messages to onExpire and survives a throwing callback", async () => {
    const got: unknown[] = [];
    const reported: unknown[] = [];
    vi.stubGlobal('reportError', (e: unknown) => reported.push(e));
    const s = new WorkerSocket('wss://x', {
      workerUrl: 'w.js',
      onExpire: (f) => {
        got.push(f);
        throw new Error('cb');
      },
    });
    await s.connect();
    const w = FakeWorker.instances[0];
    w.onmessage!({ data: { type: 'expired', data: { n: 1 } } } as MessageEvent);
    w.onmessage!({ data: { type: 'expired', data: { n: 2 } } } as MessageEvent);
    expect(got).toEqual([{ n: 1 }, { n: 2 }]);
    expect(reported).toHaveLength(2);
    s[Symbol.dispose]();
  });

  it('does not spawn a worker if disposed while auth() is pending', async () => {
    let resolve!: (t: string) => void;
    const auth = () => new Promise<string>((r) => { resolve = r; });
    const s = new WorkerSocket('wss://x', { auth, workerUrl: 'w.js' });
    const p = s.connect();
    s[Symbol.dispose]();
    resolve('tok');
    await p;
    expect(FakeWorker.instances.length).toBe(0);
  });
  it('manual reconnect() sends a freshly resolved URL, not the original token', async () => {
    let n = 0;
    const s = new WorkerSocket('wss://x', { auth: () => `tok${++n}`, workerUrl: 'w.js' });
    await s.connect();
    const w = FakeWorker.instances[0];
    expect((w.posted[0] as { url: string }).url).toContain('token=tok1');
    expect((w.posted[0] as { refreshUrl: boolean }).refreshUrl).toBe(true);

    s.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    const msg = w.posted[1] as { type: string; url: string };
    expect(msg.type).toBe('reconnect');
    expect(msg.url).toContain('token=tok2');
    s[Symbol.dispose]();
  });

  it("answers the worker's url-request with a fresh URL (auto-reconnect path)", async () => {
    let n = 0;
    const s = new WorkerSocket('wss://x', { auth: () => `tok${++n}`, workerUrl: 'w.js' });
    await s.connect();
    const w = FakeWorker.instances[0];

    w.onmessage!({ data: { type: 'url-request' } } as MessageEvent);
    await vi.advanceTimersByTimeAsync(5);
    const reply = w.posted[1] as { type: string; url: string };
    expect(reply.type).toBe('url');
    expect(reply.url).toContain('token=tok2');
    s[Symbol.dispose]();
  });

  it('url-request with a failing auth() tells the worker to give up', async () => {
    let fail = false;
    const s = new WorkerSocket('wss://x', {
      auth: () => { if (fail) throw new Error('no creds'); return 'tok'; },
      workerUrl: 'w.js',
    });
    await s.connect();
    const w = FakeWorker.instances[0];
    fail = true;
    w.onmessage!({ data: { type: 'url-request' } } as MessageEvent);
    await vi.advanceTimersByTimeAsync(5);
    expect((w.posted[1] as { type: string }).type).toBe('url-failed');
    s[Symbol.dispose]();
  });

  it('reconnect() after a failed first auth() starts a worker instead of doing nothing', async () => {
    let fail = true;
    const s = new WorkerSocket('wss://x', {
      auth: () => { if (fail) throw new Error('no creds'); return 'tok'; },
      workerUrl: 'w.js',
    });
    await s.connect();
    expect(s.state).toBe('failed');
    expect(FakeWorker.instances.length).toBe(0);

    fail = false;
    s.reconnect();
    await vi.advanceTimersByTimeAsync(5);
    expect(FakeWorker.instances.length).toBe(1);
    s[Symbol.dispose]();
  });
});
