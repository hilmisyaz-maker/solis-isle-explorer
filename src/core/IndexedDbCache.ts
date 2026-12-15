import { WORLD_CONFIG } from '../config/WorldConfig';

export interface CachedChunkRecord {
  key: string;
  seed: number;
  cx: number;
  cz: number;
  lodSegments: number;
  heights: Float32Array;
  naturalColors: Float32Array;
  zoningColors: Float32Array;
  zoneIds: Uint8Array;
  occupancyUniform: number | null;
  occupancyData: Uint8Array | null;
  scatterTransforms: Float32Array;
  scatterKinds: Uint8Array;
  buildingSpecs: Float32Array;
  lastAccessMs: number;
}

export interface CachedWorldRecord<T = unknown> {
  key: string;
  version: string;
  updatedAtMs: number;
  data: T;
}

/**
 * Deterministic IndexedDB chunk + world cache with version key invalidation and memory fallback.
 */
export class IndexedDbChunkCache {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memoryFallback = new Map<string, CachedChunkRecord>();
  private worldMemoryFallback = new Map<string, CachedWorldRecord>();
  private maxEntries: number;
  private available = typeof indexedDB !== 'undefined';
  private cachedVersion: string = WORLD_CONFIG.CACHE_VERSION;

  constructor(maxEntries = 550) {
    this.maxEntries = maxEntries;
  }

  setMaxEntries(maxEntries: number): void {
    this.maxEntries = Math.max(64, maxEntries);
  }

  makeKey(seed: number, cx: number, cz: number, lodSegments: number): string {
    return `${seed}:${WORLD_CONFIG.CHUNK_SIZE_METERS}:${cx}:${cz}:${lodSegments}:${WORLD_CONFIG.CACHE_VERSION}`;
  }

  makeWorldKey(seed: number, worldSizeMeters: number): string {
    return `world:${seed}:${worldSizeMeters}:${WORLD_CONFIG.CACHE_VERSION}`;
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (!this.available) return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(WORLD_CONFIG.CACHE_DB_NAME, 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(WORLD_CONFIG.CACHE_STORE_NAME)) {
            const store = db.createObjectStore(WORLD_CONFIG.CACHE_STORE_NAME, { keyPath: 'key' });
            store.createIndex('lastAccessMs', 'lastAccessMs', { unique: false });
          }
          if (!db.objectStoreNames.contains(WORLD_CONFIG.CACHE_WORLD_STORE_NAME)) {
            db.createObjectStore(WORLD_CONFIG.CACHE_WORLD_STORE_NAME, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(WORLD_CONFIG.CACHE_META_STORE_NAME)) {
            db.createObjectStore(WORLD_CONFIG.CACHE_META_STORE_NAME, { keyPath: 'key' });
          }
        };
        req.onsuccess = async () => {
          const db = req.result;
          await this.ensureCacheVersionMatches(db);
          resolve(db);
        };
        req.onerror = () => {
          this.available = false;
          resolve(null);
        };
      } catch {
        this.available = false;
        resolve(null);
      }
    });

    return this.dbPromise;
  }

  private async ensureCacheVersionMatches(db: IDBDatabase): Promise<void> {
    try {
      const storedVersion = await new Promise<string | null>((resolve) => {
        try {
          const tx = db.transaction(WORLD_CONFIG.CACHE_META_STORE_NAME, 'readonly');
          const req = tx.objectStore(WORLD_CONFIG.CACHE_META_STORE_NAME).get('cache_version');
          req.onsuccess = () => resolve((req.result as { value?: string } | undefined)?.value ?? null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });

      if (storedVersion !== WORLD_CONFIG.CACHE_VERSION) {
        this.memoryFallback.clear();
        this.worldMemoryFallback.clear();
        await new Promise<void>((resolve) => {
          try {
            const tx = db.transaction(
              [WORLD_CONFIG.CACHE_STORE_NAME, WORLD_CONFIG.CACHE_WORLD_STORE_NAME, WORLD_CONFIG.CACHE_META_STORE_NAME],
              'readwrite'
            );
            tx.objectStore(WORLD_CONFIG.CACHE_STORE_NAME).clear();
            tx.objectStore(WORLD_CONFIG.CACHE_WORLD_STORE_NAME).clear();
            tx.objectStore(WORLD_CONFIG.CACHE_META_STORE_NAME).put({
              key: 'cache_version',
              value: WORLD_CONFIG.CACHE_VERSION,
              updatedAtMs: Date.now(),
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
          } catch {
            resolve();
          }
        });
      }
    } catch {
      // Ignore metadata failures
    }
  }

  /**
   * Synchronous/in-memory version check helper used for unit testing and cache clearing.
   */
  verifyVersionOrClear(expectedVersion: string = WORLD_CONFIG.CACHE_VERSION): boolean {
    if (this.cachedVersion === expectedVersion) return true;
    this.cachedVersion = expectedVersion;
    this.memoryFallback.clear();
    this.worldMemoryFallback.clear();
    void this.clearAll();
    return false;
  }

  async clearAll(): Promise<void> {
    this.memoryFallback.clear();
    this.worldMemoryFallback.clear();
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(
          [WORLD_CONFIG.CACHE_STORE_NAME, WORLD_CONFIG.CACHE_WORLD_STORE_NAME],
          'readwrite'
        );
        tx.objectStore(WORLD_CONFIG.CACHE_STORE_NAME).clear();
        tx.objectStore(WORLD_CONFIG.CACHE_WORLD_STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async getWorldData<T>(key: string): Promise<T | null> {
    const mem = this.worldMemoryFallback.get(key);
    if (mem) {
      if (mem.version !== WORLD_CONFIG.CACHE_VERSION) {
        this.verifyVersionOrClear(WORLD_CONFIG.CACHE_VERSION);
        this.worldMemoryFallback.clear();
        return null;
      }
      return mem.data as T;
    }

    const db = await this.openDb();
    if (!db) return null;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(WORLD_CONFIG.CACHE_WORLD_STORE_NAME, 'readonly');
        const req = tx.objectStore(WORLD_CONFIG.CACHE_WORLD_STORE_NAME).get(key);
        req.onsuccess = () => {
          const rec = req.result as CachedWorldRecord<T> | undefined;
          if (!rec || rec.version !== WORLD_CONFIG.CACHE_VERSION) {
            if (rec && rec.version !== WORLD_CONFIG.CACHE_VERSION) {
              void this.clearAll();
            }
            resolve(null);
            return;
          }
          this.worldMemoryFallback.set(key, rec);
          resolve(rec.data);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async putWorldData<T>(key: string, data: T): Promise<void> {
    const rec: CachedWorldRecord<T> = {
      key,
      version: WORLD_CONFIG.CACHE_VERSION,
      updatedAtMs: Date.now(),
      data,
    };
    this.worldMemoryFallback.set(key, rec);
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(WORLD_CONFIG.CACHE_WORLD_STORE_NAME, 'readwrite');
        tx.objectStore(WORLD_CONFIG.CACHE_WORLD_STORE_NAME).put(rec);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async get(seed: number, cx: number, cz: number, lodSegments: number): Promise<CachedChunkRecord | null> {
    const key = this.makeKey(seed, cx, cz, lodSegments);
    const mem = this.memoryFallback.get(key);
    if (mem) {
      mem.lastAccessMs = Date.now();
      return mem;
    }

    const db = await this.openDb();
    if (!db) return null;

    return new Promise((resolve) => {
      try {
        const tx = db.transaction(WORLD_CONFIG.CACHE_STORE_NAME, 'readonly');
        const store = tx.objectStore(WORLD_CONFIG.CACHE_STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => {
          const res = req.result as CachedChunkRecord | undefined;
          if (res) {
            res.lastAccessMs = Date.now();
            resolve(res);
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async put(record: CachedChunkRecord): Promise<void> {
    record.lastAccessMs = Date.now();

    // Keep bounded in-memory mirror small
    if (this.memoryFallback.size > 120) {
      const oldestKey = this.memoryFallback.keys().next().value;
      if (oldestKey) this.memoryFallback.delete(oldestKey);
    }
    this.memoryFallback.set(record.key, record);

    const db = await this.openDb();
    if (!db) return;

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(WORLD_CONFIG.CACHE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(WORLD_CONFIG.CACHE_STORE_NAME);
        store.put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });

    void this.pruneIfNeeded(db);
  }

  private async pruneIfNeeded(db: IDBDatabase): Promise<void> {
    try {
      const tx = db.transaction(WORLD_CONFIG.CACHE_STORE_NAME, 'readwrite');
      const store = tx.objectStore(WORLD_CONFIG.CACHE_STORE_NAME);
      const countReq = store.count();
      countReq.onsuccess = () => {
        const count = countReq.result;
        if (count <= this.maxEntries) return;
        const toDelete = count - this.maxEntries;
        const idx = store.index('lastAccessMs');
        let removed = 0;
        const cursorReq = idx.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor && removed < toDelete) {
            cursor.delete();
            removed++;
            cursor.continue();
          }
        };
      };
    } catch {
      // Ignore prune failures on locked/closing tabs
    }
  }
}
