// In-Memory-Adapter mit KV-Semantik für lokale Tests und den Node-Testserver.
// Produktion nutzt die offizielle Cloudflare-KV-Bindung OAUTH_KV.
export function createMemoryKv({ now = () => Date.now() } = {}) {
  const store = new Map();

  function alive(entry) {
    if (!entry) return false;
    if (entry.expiresAt !== undefined && entry.expiresAt <= now()) {
      store.delete(entry.key);
      return false;
    }
    return true;
  }

  return {
    async get(key, options = {}) {
      const entry = store.get(key);
      if (!alive(entry)) return null;
      const type = typeof options === "string" ? options : options?.type || "text";
      if (type === "json") {
        try {
          return JSON.parse(entry.value);
        } catch {
          return null;
        }
      }
      if (type === "arrayBuffer") return new TextEncoder().encode(entry.value).buffer;
      return entry.value;
    },
    async getWithMetadata(key, options = {}) {
      const entry = store.get(key);
      if (!alive(entry)) return { value: null, metadata: null, cacheStatus: null };
      const type = typeof options === "string" ? options : options?.type || "text";
      let value = entry.value;
      if (type === "json") {
        try {
          value = JSON.parse(entry.value);
        } catch {
          value = null;
        }
      }
      return { value, metadata: entry.metadata ?? null, cacheStatus: null };
    },
    async put(key, value, options = {}) {
      const text = typeof value === "string" ? value : new TextDecoder().decode(value);
      let expiresAt;
      if (options.expirationTtl !== undefined) expiresAt = now() + Number(options.expirationTtl) * 1000;
      else if (options.expiration !== undefined) expiresAt = Number(options.expiration) * 1000;
      store.set(key, { key, value: text, metadata: options.metadata ?? null, expiresAt, updatedAt: now() });
    },
    async delete(key) {
      store.delete(key);
    },
    async list(options = {}) {
      const prefix = String(options.prefix ?? "");
      const limit = Math.max(1, Math.min(1000, Number(options.limit) || 1000));
      const start = Number(options.cursor || 0) || 0;
      const keys = [];
      for (const entry of store.values()) {
        if (!alive(entry)) continue;
        if (!entry.key.startsWith(prefix)) continue;
        keys.push(entry.key);
      }
      keys.sort();
      const page = keys.slice(start, start + limit);
      const next = start + page.length;
      return {
        keys: page.map((name) => ({ name, metadata: store.get(name)?.metadata ?? null })),
        list_complete: next >= keys.length,
        cursor: next >= keys.length ? undefined : String(next),
        cacheStatus: null,
      };
    },
    // Nur für Tests/Diagnose.
    snapshotKeys() {
      return [...store.keys()].filter((key) => alive(store.get(key))).sort();
    },
    rawGet(key) {
      const entry = store.get(key);
      return alive(entry) ? structuredClone(entry) : null;
    },
    rawPut(key, entry) {
      store.set(key, { key, ...entry });
    },
  };
}
