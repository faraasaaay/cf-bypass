// Runtime configuration, read once at startup so tests can pass overrides.
// Every value has an environment override so a deploy can tune without a rebuild.

export interface Config {
    port: number;
    authToken: string | null;
    /** Maximum simultaneous solves (pages in flight). */
    browserLimit: number;
    /** How many solves may wait in the queue before we answer 429. */
    maxQueue: number;
    /** Whole-request deadline in ms: queue wait + load + solve + teardown. */
    timeOut: number;
    /** Idle pages kept in the page pool per browser. */
    pagePoolSize: number;
    /** Concurrency cap on the page pool's background refill. */
    refillConcurrency: number;
    /** When process RSS exceeds this, refuse new solves with 429. 0 disables. */
    maxRssMb: number;
    /** IUAM clearance cache TTL in ms (default 30 min). Turnstile tokens are never cached. */
    cacheTtlMs: number;
    /** Maximum entries kept in the IUAM clearance cache. */
    cacheMaxEntries: number;
    /** Directory for chrome-launcher profiles; keeps temp usage on a controlled path. */
    userDataDirBase: string | null;
    /** Headless mode: "false" keeps headed-under-Xvfb; "true" for tests/CI without a display. */
    headless: boolean;
    /** Set to 1 to skip Xvfb (e.g. tests on a machine with a display or in CI). */
    disableXvfb: boolean;
    /** Durable Time-to-Live for a proxy session id in minutes (sent as sessttl). */
    proxySessionTtlMin: number;
    /** Reuse the same session id for one host (clearance cache) instead of a new one per solve. */
    proxySticky: boolean;
    /** Maximum solves per request that use a proxy before rotating to a fresh session. */
    proxyRotateAfter: number;
    /** Cooldown (minutes) before a failed session id is reused for a host. */
    proxyCooldownMin: number;
    /** Close a pooled proxy browser context after this long idle (ms). */
    proxyContextIdleMs: number;
    /** Reuse the browser context for a sticky session across solves. */
    proxyReuseContext: boolean;
}

function intEnv(env: NodeJS.ProcessEnv, names: string[], fallback: number): number {
    for (const name of names) {
        const raw = env[name];
        if (raw !== undefined && raw !== '' && Number.isFinite(Number(raw))) return Number(raw);
    }
    return fallback;
}

function boolEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    return {
        port: intEnv(env, ['PORT'], 8742),
        authToken: env.AUTH_TOKEN || env.authToken || null,
        browserLimit: Math.max(1, intEnv(env, ['BROWSER_LIMIT', 'browserLimit'], 4)),
        maxQueue: Math.max(0, intEnv(env, ['MAX_QUEUE'], 8)),
        timeOut: Math.max(1000, intEnv(env, ['TIMEOUT', 'timeOut'], 30000)),
        pagePoolSize: Math.max(0, intEnv(env, ['PAGE_POOL_SIZE'], 1)),
        refillConcurrency: Math.max(0, intEnv(env, ['PAGE_POOL_REFILL_CONCURRENCY'], 1)),
        maxRssMb: Math.max(0, intEnv(env, ['MAX_RSS_MB'], 0)),
        cacheTtlMs: Math.max(0, intEnv(env, ['CACHE_TTL_MS'], 30 * 60 * 1000)),
        cacheMaxEntries: Math.max(1, intEnv(env, ['CACHE_MAX_ENTRIES'], 500)),
        userDataDirBase: env.CHROME_DATA_DIR || null,
        headless: boolEnv(env, 'HEADLESS', false),
        disableXvfb: boolEnv(env, 'DISABLE_XVFB', false),
        proxySessionTtlMin: Math.max(1, Math.min(120, intEnv(env, ['PROXY_SESSION_TTL_MIN'], 30))),
        proxySticky: boolEnv(env, 'PROXY_STICKY', true),
        // A fresh session means a fresh browser context: the Turnstile bundle is
        // re-downloaded (~1.5 MB on the real challenge page) and each host pays
        // a 407 round-trip. Keep a working exit for several solves instead.
        proxyRotateAfter: Math.max(1, Math.min(10, intEnv(env, ['PROXY_ROTATE_AFTER'], 6))),
        proxyCooldownMin: Math.max(1, intEnv(env, ['PROXY_COOLDOWN_MIN'], 15)),
        proxyContextIdleMs: Math.max(0, intEnv(env, ['PROXY_CONTEXT_IDLE_MS'], 120000)),
        proxyReuseContext: boolEnv(env, 'PROXY_REUSE_CONTEXT', true),
    };
}

/** Current process RSS in MiB (0 when unavailable). */
export function rssMb(): number {
    try {
        return Math.round(process.memoryUsage().rss / (1024 * 1024));
    } catch {
        return 0;
    }
}
