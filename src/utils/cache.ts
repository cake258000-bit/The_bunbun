const DB_NAME = 'bunny_cammy_cache_v1';
const STORE_NAME = 'kv';

interface CacheEnvelope<T> {
  value: T;
  savedAt: number;
}

const MAX_MEM_CACHE_ENTRIES = 12;
const MAX_MEM_ITEM_CHARS = 350000;
const memoryCache = new Map<string, CacheEnvelope<unknown>>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

function setMemCacheBounded<T>(key: string, env: CacheEnvelope<T>): void {
  try {
    const roughLen = JSON.stringify(env.value)?.length ?? 0;
    if (roughLen > MAX_MEM_ITEM_CHARS) {
      memoryCache.delete(key);
      return;
    }
  } catch {
    return;
  }
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  }
  memoryCache.set(key, env);
  while (memoryCache.size > MAX_MEM_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryCache.delete(oldestKey);
  }
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function getCachedValue<T>(
  key: string,
  ttlMs: number,
): Promise<T | null> {
  const now = Date.now();
  const mem = memoryCache.get(key) as CacheEnvelope<T> | undefined;
  if (mem && now - mem.savedAt <= ttlMs) {
    return mem.value;
  }

  const db = await openCacheDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const env = req.result as CacheEnvelope<T> | undefined;
        if (env && now - env.savedAt <= ttlMs) {
          setMemCacheBounded(key, env);
          resolve(env.value);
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

export async function getStaleCachedValue<T>(key: string): Promise<T | null> {
  const mem = memoryCache.get(key) as CacheEnvelope<T> | undefined;
  if (mem) {
    return mem.value;
  }

  const db = await openCacheDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const env = req.result as CacheEnvelope<T> | undefined;
        if (env && env.value !== undefined) {
          setMemCacheBounded(key, env);
          resolve(env.value);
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

export async function setCachedValue<T>(key: string, value: T): Promise<void> {
  const env: CacheEnvelope<T> = { value, savedAt: Date.now() };
  setMemCacheBounded(key, env);

  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(env, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function invalidateCachedValue(key: string): Promise<void> {
  memoryCache.delete(key);
  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
