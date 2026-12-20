// Offline unit tests for the solver's resource-control pieces.
// Run: bun test
import { describe, expect, test } from 'bun:test';
import { SolveLimiter } from '../lib/limiter';
import { TtlCache, iuamCacheKey } from '../lib/cache';
import { loadConfig } from '../lib/config';

describe('SolveLimiter', () => {
    test('admits up to max, then queues; release hands the permit on', async () => {
        const lim = new SolveLimiter(2, 5);
        const far = Date.now() + 10_000;
        expect(await lim.acquire(far)).toBe('acquired');
        expect(await lim.acquire(far)).toBe('acquired');
        expect(lim.activeCount).toBe(2);

        // third waits
        let third: Promise<string> | null = null;
        third = lim.acquire(far);
        await new Promise((r) => setTimeout(r, 10));
        expect(lim.queuedCount).toBe(1);
        expect(lim.activeCount).toBe(2);

        lim.release();
        expect(await third).toBe('acquired');
        expect(lim.activeCount).toBe(2);
        expect(lim.queuedCount).toBe(0);
    });

    test('queue cap: a burst beyond maxQueue resolves timeout, never overshoots', async () => {
        const lim = new SolveLimiter(1, 2);
        const far = Date.now() + 10_000;
        expect(await lim.acquire(far)).toBe('acquired');
        const w1 = lim.acquire(far);
        const w2 = lim.acquire(far);
        const w3 = lim.acquire(far); // beyond cap -> immediate timeout
        expect(await w3).toBe('timeout');
        expect(lim.queuedCount).toBe(2);
        lim.release();
        expect(await w1).toBe('acquired');
        lim.release();
        expect(await w2).toBe('acquired');
        lim.release();
        expect(lim.activeCount).toBe(0);
    });

    test('a waiter past its deadline resolves timeout and frees its queue slot', async () => {
        const lim = new SolveLimiter(1, 5);
        await lim.acquire(Date.now() + 10_000);
        const t0 = Date.now();
        const got = await lim.acquire(Date.now() + 40);
        expect(got).toBe('timeout');
        expect(Date.now() - t0).toBeGreaterThanOrEqual(35);
        expect(lim.queuedCount).toBe(0);
    });

    test('double release throws', () => {
        const lim = new SolveLimiter(1, 0);
        expect(lim.release).toThrow();
    });

    test('FIFO order', async () => {
        const lim = new SolveLimiter(1, 4);
        const far = Date.now() + 10_000;
        await lim.acquire(far);
        const order: number[] = [];
        const waits = [1, 2, 3].map((i) =>
            lim.acquire(far).then((r) => { if (r === 'acquired') order.push(i); }),
        );
        await new Promise((r) => setTimeout(r, 5));
        lim.release();
        await new Promise((r) => setTimeout(r, 5));
        lim.release();
        await new Promise((r) => setTimeout(r, 5));
        lim.release();
        await Promise.all(waits);
        expect(order).toEqual([1, 2, 3]);
    });
});

describe('TtlCache', () => {
    test('get/set/expiry and LRU eviction', () => {
        const cache = new TtlCache<number>(2, 60_000);
        cache.set('a', 1);
        cache.set('b', 2);
        expect(cache.get('a')).toBe(1);
        cache.set('c', 3); // evicts 'b' (LRU: 'a' was just touched)
        expect(cache.get('b')).toBeNull();
        expect(cache.get('a')).toBe(1);
        expect(cache.get('c')).toBe(3);
        expect(cache.size).toBeLessThanOrEqual(2);
    });

    test('expired entries vanish on read and on evict()', async () => {
        const cache = new TtlCache<string>(10, 60_000);
        cache.set('x', 'v', 20);
        expect(cache.get('x')).toBe('v');
        await new Promise((r) => setTimeout(r, 40));
        expect(cache.get('x')).toBeNull();
        cache.set('y', 'v', 20);
        cache.set('z', 'v', 60_000);
        await new Promise((r) => setTimeout(r, 40));
        cache.evict();
        expect(cache.get('y')).toBeNull();
        expect(cache.get('z')).toBe('v');
        expect(cache.size).toBe(1);
    });

    test('zero ttl disables caching', () => {
        const cache = new TtlCache<string>(10, 0);
        cache.set('x', 'v');
        expect(cache.get('x')).toBeNull();
    });
});

describe('iuamCacheKey', () => {
    test('normalises domain and proxy identity', () => {
        const k1 = iuamCacheKey('https://Example.com/path', { host: 'Proxy.Example', port: 8080, username: 'u', password: 'p' });
        const k2 = iuamCacheKey('https://example.com/other', { ip: 'proxy.example', port: 8080, username: 'other', password: 'x' });
        expect(k1).toBe('example.com|proxy.example:8080');
        expect(k2).toBe(k1);
        // different proxy -> different key
        expect(iuamCacheKey('https://example.com', { host: 'other', port: 1 })).not.toBe(k1);
        // no proxy -> empty proxy id
        expect(iuamCacheKey('https://example.com', null)).toBe('example.com|');
    });
});

describe('loadConfig', () => {
    test('reads env with defaults and clamps to sane minimums', () => {
        const c = loadConfig({} as any);
        expect(c.port).toBe(8742);
        expect(c.browserLimit).toBe(4);
        expect(c.timeOut).toBe(30000);
        expect(c.maxQueue).toBe(8);
        expect(c.pagePoolSize).toBe(1);
        expect(c.maxRssMb).toBe(0);
        expect(c.headless).toBe(false);

        const d = loadConfig({ PORT: '99', BROWSER_LIMIT: '0', TIMEOUT: '1', PAGE_POOL_SIZE: '0', HEADLESS: '1', MAX_QUEUE: '0', DISABLE_XVFB: '1' } as any);
        expect(d.port).toBe(99);
        expect(d.browserLimit).toBe(1); // >= 1
        expect(d.timeOut).toBe(1000);   // >= 1000 ms
        expect(d.pagePoolSize).toBe(0);
        expect(d.maxQueue).toBe(0);
        expect(d.headless).toBe(true);
        expect(d.disableXvfb).toBe(true);
    });
});
