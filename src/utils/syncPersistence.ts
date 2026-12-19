import type { SyncPersistOptions } from '../types';

const DEFAULT_KEY = 'shared-ws:sync';

/** Persists `sync()` values as one JSON object in a Storage. Never throws. */
export class SyncPersistence {
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  private readonly storageKey: string;
  private readonly keys: Set<string> | null;

  constructor(options: SyncPersistOptions) {
    this.storageKey = options.storageKey ?? DEFAULT_KEY;
    this.keys = options.keys ? new Set(options.keys) : null;
    let storage = options.storage ?? null;
    if (!storage) {
      try {
        storage = typeof localStorage !== 'undefined' ? localStorage : null;
      } catch {
        storage = null; // access can throw when storage is blocked
      }
    }
    this.storage = storage;
  }

  private read(): Record<string, unknown> {
    try {
      const raw = this.storage?.getItem(this.storageKey);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  private write(all: Record<string, unknown>): void {
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(all));
    } catch {
      // quota exceeded / blocked storage: persistence is best effort
    }
  }

  private wants(key: string): boolean {
    return this.keys === null || this.keys.has(key);
  }

  load(): Array<[string, unknown]> {
    return Object.entries(this.read()).filter(([k]) => this.wants(k));
  }

  set(key: string, value: unknown): void {
    if (!this.wants(key)) return;
    this.write({ ...this.read(), [key]: value });
  }

  delete(key: string): void {
    if (!this.wants(key)) return;
    const all = this.read();
    if (!(key in all)) return;
    delete all[key];
    this.write(all);
  }
}
