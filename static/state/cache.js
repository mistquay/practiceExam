// 会话级内存缓存（SWR + 并发请求去重）：登出或切换账号时清空。
const store = new Map(); // key -> { value, at }
const inflight = new Map(); // key -> Promise

export function peekCache(key, maxAgeMs = 30000) {
  const hit = store.get(key);
  if (!hit) return null;
  if (maxAgeMs > 0 && Date.now() - hit.at > maxAgeMs) return null;
  return hit.value;
}

export function setCache(key, value) {
  store.set(key, { value, at: Date.now() });
  return value;
}

export async function getCached(key, fetcher, { ttlMs = 15000, force = false } = {}) {
  if (!force) {
    const hit = peekCache(key, ttlMs);
    if (hit !== null) return hit;
  }
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve()
    .then(fetcher)
    .then((val) => {
      setCache(key, val);
      return val;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, p);
  return p;
}

export function invalidateCache(prefix) {
  if (!prefix) {
    store.clear();
    return;
  }
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

export function clearCache() {
  store.clear();
  inflight.clear();
}
