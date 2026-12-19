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
});
