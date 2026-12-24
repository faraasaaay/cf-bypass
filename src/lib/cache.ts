// Bounded TTL/LRU cache.
//
// The old `memoryCache` was a plain object keyed by `JSON.stringify(data)`:
// unbounded (stale keys were never removed, only shadowed) and keyed by the raw
// request, so two calls that differed by an irrelevant field (ttl, casing of a
// proxy property) missed. Its value was the whole `/cloudflare` result.
//
// This cache is:
//   - bounded to `maxEntries` with LRU eviction (Map insertion order)
//   - expiry checked lazily on read AND enforced at insert/write time so a
//     sweep can reclaim memory without waiting for a read
//   - keyed by a caller-supplied string: for IUAM that is
//     `domain|proxyHost:proxyPort|userAgent` (cf_clearance is bound to both the
//     exit IP and the User-Agent; caching under a different proxy/UA would
//     hand out a cookie that will be rejected)
//   - only ever stores `cf_clearance` results, never Turnstile tokens (those
//     are single-use and hostname-bound; see index.ts)

interface Entry<V> {
    value: V;
    expireAt: number;
}

export class TtlCache<V> {
    private readonly maxEntries: number;
    private readonly ttlMs: number;
    private readonly map = new Map<string, Entry<V>>();

    constructor(maxEntries: number, ttlMs: number) {
        this.maxEntries = Math.max(1, maxEntries);
        this.ttlMs = Math.max(0, ttlMs);
    }

    get size(): number {
        return this.map.size;
    }

    get(key: string): V | null {
        if (this.ttlMs <= 0) return null;
        const entry = this.map.get(key);
        if (!entry) return null;
        if (entry.expireAt <= Date.now()) {
            this.map.delete(key);
            return null;
        }
        // LRU touch: move to the most-recent end.
        this.map.delete(key);
        this.map.set(key, entry);
        return entry.value;
    }

    set(key: string, value: V, ttlMs: number = this.ttlMs): void {
        const ttl = Math.min(this.ttlMs, Math.max(0, ttlMs));
        if (ttl <= 0) return;
        if (this.map.has(key)) this.map.delete(key);
        this.map.set(key, { value, expireAt: Date.now() + ttl });
        this.evict();
    }

    /** Remove expired entries and trim to the size cap. */
    evict(): void {
        const now = Date.now();
        for (const [key, entry] of this.map) {
            if (entry.expireAt <= now) this.map.delete(key);
        }
        while (this.map.size > this.maxEntries) {
            const oldest = this.map.keys().next();
            if (oldest.done) break;
            this.map.delete(oldest.value);
        }
    }

    clear(): void {
        this.map.clear();
    }

    keys(): string[] {
        return [...this.map.keys()];
    }
}

/**
 * Stable cache key for an IUAM clearance: the domain (host) and the proxy
 * identity (host:port, credentials omitted — the permission is per address, and
 * two credentials for one host:port share the IP). The browser's User-Agent is
 * invariant for one server, so it is not part of the key; a caller that changes
 * the browser UA must clear the cache (it is also restart-scoped).
 */
export function iuamCacheKey(domain: string, proxy: unknown): string | null {
    let host: string;
    try {
        host = new URL(/^https?:/i.test(domain) ? domain : `https://${domain}`).hostname.toLowerCase();
    } catch {
        return null;
    }
    let proxyId = '';
    if (proxy && typeof proxy === 'object') {
        const p = proxy as Record<string, unknown>;
        const h = String(p.host ?? p.ip ?? '').toLowerCase();
        const port = String(p.port ?? '');
        if (h) proxyId = `${h}:${port}`;
    }
    return `${host}|${proxyId}`;
}

/** Hostname normalised the same way as `iuamCacheKey`. */
export function hostOf(domain: string): string | null {
    try {
        return new URL(/^https?:/i.test(domain) ? domain : `https://${domain}`).hostname.toLowerCase();
    } catch {
        return null;
    }
}
