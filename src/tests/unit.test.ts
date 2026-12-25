// Offline unit tests for the solver's resource-control pieces.
// Run: bun test
import { describe, expect, test } from 'bun:test';
import { SolveLimiter } from '../lib/limiter';
import { TtlCache, iuamCacheKey, hostOf } from '../lib/cache';
import { loadConfig } from '../lib/config';
import { attachByteCounter } from '../lib/metrics';
import {
    parseProxy,
    splitUsername,
    joinUsername,
    buildProxySession,
    proxyCacheKey,
    hostSessionId,
    newSessionId,
    hasAuth,
    ProxyError,
} from '../lib/proxy';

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

    test('proxy defaults and overrides', () => {
        const c = loadConfig({} as any);
        expect(c.proxySessionTtlMin).toBe(30);
        expect(c.proxySticky).toBe(true);
        expect(c.proxyRotateAfter).toBe(0); // TTL/failure based; no count cap
        expect(c.proxyCooldownMin).toBe(15);

        const d = loadConfig({
            PROXY_SESSION_TTL_MIN: '5',
            PROXY_STICKY: '0',
            PROXY_ROTATE_AFTER: '3',
            PROXY_COOLDOWN_MIN: '2',
        } as any);
        expect(d.proxySessionTtlMin).toBe(5);
        expect(d.proxySticky).toBe(false);
        expect(d.proxyRotateAfter).toBe(3);
        expect(d.proxyCooldownMin).toBe(2);
    });
});

describe('parseProxy', () => {
    test('accepts a flat object and fills defaults', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login__cr.us', password: 'pw' });
        expect(p).toBeDefined();
        expect(p!.host).toBe('gw.dataimpulse.com');
        expect(p!.port).toBe(823);
        expect(p!.scheme).toBe('http');
        expect(hasAuth(p!)).toBe(true);
    });

    test('accepts a URL in host and splits credentials', () => {
        const p = parseProxy({ host: 'http://user:secret@gw.dataimpulse.com:823' });
        expect(p!.host).toBe('gw.dataimpulse.com');
        expect(p!.port).toBe(823);
        expect(p!.username).toBe('user');
        expect(p!.password).toBe('secret');
    });

    test('accepts an object with trailing slash / extra fields', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: '823', username: 'u', password: 'p', protocol: 'http', extra: 1 } as any);
        expect(p!.port).toBe(823);
        expect(p!.host).toBe('gw.dataimpulse.com');
    });

    test('rejects missing/invalid host or port', () => {
        expect(() => parseProxy({})).toThrow(ProxyError);
        expect(() => parseProxy({ host: 'x', port: 0 })).toThrow(ProxyError);
        expect(() => parseProxy({ host: 'x', port: 70000 })).toThrow(ProxyError);
        expect(() => parseProxy({ host: 'x', port: 823, scheme: 'socks5' })).toThrow(/SOCKS/);
        expect(() => parseProxy({ host: 'bad host!', port: 823 })).toThrow(ProxyError);
    });

    test('reads DataImpulse country/anonymous/session/ttl fields', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'u', password: 'p', country: 'us', anonymous: true, session: 'abc', sessionTtlMin: 30 });
        expect(p!.country).toBe('us');
        expect(p!.anonymous).toBe(true);
        expect(p!.session).toBe('abc');
        expect(p!.sessionTtlMin).toBe(30);
    });
});

describe('DataImpulse username building', () => {
    test('splits a bare login and one with parameters', () => {
        expect(splitUsername('login')).toEqual({ base: 'login', params: [] });
        const { base, params } = splitUsername('login__cr.us;sessid.abc;sessttl.15');
        expect(base).toBe('login');
        expect(params).toEqual([['cr', 'us'], ['sessid', 'abc'], ['sessttl', '15']]);
    });

    test('joins back round-trip', () => {
        const s = 'login__cr.us;sessid.abc';
        const { base, params } = splitUsername(s);
        expect(joinUsername(base, params)).toBe(s);
        expect(joinUsername('login', [])).toBe('login');
    });

    test('adds sessid + sessttl to a bare login', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' })!;
        const s = buildProxySession(p, { host: 'example.com', sticky: true, ttlMin: 15 });
        expect(s.server).toBe('http://gw.dataimpulse.com:823');
        expect(s.session).toBeDefined();
        expect(s.username).toMatch(/^login__sessid\.[a-z0-9]+;sessttl\.15$/);
        expect(s.password).toBe('pw');
    });

    test('keeps the caller parameters and adds sessid/sessttl', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login__cr.us', password: 'pw' })!;
        const s = buildProxySession(p, { host: 'example.com', sticky: true, ttlMin: 10 });
        expect(s.username).toMatch(/^login__cr\.us;sessid\.[a-z0-9]+;sessttl\.10$/);
    });

    test('explicit session is kept verbatim; rotate changes a reused one', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw', session: 'pinned' })!;
        const s = buildProxySession(p, { host: 'example.com', sticky: true, ttlMin: 15 });
        expect(s.session).toBe('pinned');
        expect(s.username).toMatch(/sessid\.pinned/);

        // A sessid already embedded in the username is kept when not rotating...
        const embedded = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login__sessid.mine', password: 'pw' })!;
        expect(buildProxySession(embedded, { host: 'example.com', sticky: true, ttlMin: 15 }).session).toBe('mine');
        // ...and replaced when rotating.
        const rotated = buildProxySession({ ...embedded, rotate: true }, { host: 'example.com', sticky: true, ttlMin: 15, rotate: true });
        expect(rotated.session).not.toBe('mine');
    });

    test('no sticky: no sessid is added', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' })!;
        const s = buildProxySession(p, { host: 'example.com', sticky: false });
        expect(s.session).toBeUndefined();
        expect(s.username).toBe('login');
    });

    test('country/anonymous are appended as cr/anon', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw', country: 'de', anonymous: true })!;
        const s = buildProxySession(p, { sticky: true, ttlMin: 15 });
        expect(s.username).toMatch(/cr\.de/);
        expect(s.username).toMatch(/anon\.1/);
    });

    test('hostSessionId is deterministic per host+login and differs by host', () => {
        const a = hostSessionId('example.com', 'login', 15);
        const b = hostSessionId('example.com', 'login', 15);
        const c = hostSessionId('other.com', 'login', 15);
        expect(a).toBe(b);
        expect(a).not.toBe(c);
        expect(newSessionId()).not.toBe(newSessionId());
    });
});

describe('proxyCacheKey', () => {
    test('separates hosts, proxies and sessions; includes the session id', () => {
        const p = parseProxy({ host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' })!;
        const k1 = proxyCacheKey('example.com', p, 'sid1');
        const k2 = proxyCacheKey('example.com', p, 'sid2');
        expect(k1).not.toBe(k2);
        expect(k1).toContain('sid:sid1');
        expect(proxyCacheKey('other.com', p, 'sid1')).not.toContain('example.com');
        // No session, user hash path
        const k3 = proxyCacheKey('example.com', p, undefined);
        const k4 = proxyCacheKey('example.com', { ...p, username: 'other' }, undefined);
        expect(k3).not.toBe(k4);
    });
});

describe('hostOf', () => {
    test('normalises urls and bare hosts', () => {
        expect(hostOf('https://Example.com/x')).toBe('example.com');
        expect(hostOf('example.com')).toBe('example.com');
        expect(hostOf('https://example.com')).toBe('example.com');
    });
});

describe('attachByteCounter', () => {
    test('sums encodedDataLength per host and attributes requests', () => {
        const handlers: Record<string, Array<(ev: any) => void>> = {};
        const client = {
            on: (ev: string, fn: (e: any) => void) => { (handlers[ev] ||= []).push(fn); },
            off: (ev: string, fn: (e: any) => void) => { handlers[ev] = (handlers[ev] || []).filter((f) => f !== fn); },
        };
        const page = { _client: () => client };
        const counter = attachByteCounter(page);

        const emit = (ev: string, data: any) => (handlers[ev] || []).forEach((f) => f(data));
        emit('Network.requestWillBeSent', { requestId: 'r1', request: { url: 'https://challenges.cloudflare.com/turnstile/v0/api.js' } });
        emit('Network.requestWillBeSent', { requestId: 'r2', request: { url: 'https://example.com/challenge' } });
        emit('Network.requestWillBeSent', { requestId: 'r3', request: { url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x' } });
        emit('Network.loadingFinished', { requestId: 'r1', encodedDataLength: 1000 });
        emit('Network.loadingFinished', { requestId: 'r2', encodedDataLength: 250 });
        emit('Network.loadingFinished', { requestId: 'r3', encodedDataLength: 500 });
        emit('Network.loadingFinished', { requestId: 'unknown', encodedDataLength: 7 }); // no requestWillBeSent -> unknown

        const s = counter.snapshot();
        expect(s.total).toBe(1757);
        expect(s.byHost['challenges.cloudflare.com']).toEqual({ bytes: 1500, requests: 2 });
        expect(s.byHost['example.com']).toEqual({ bytes: 250, requests: 1 });
        expect(s.byHost['unknown']).toEqual({ bytes: 7, requests: 1 });

        counter.stop();
        emit('Network.loadingFinished', { requestId: 'r1', encodedDataLength: 9999 });
        expect(counter.snapshot().total).toBe(1757);
    });

    test('no CDP client -> empty counts, no throw', () => {
        const counter = attachByteCounter({});
        expect(counter.snapshot()).toEqual({ total: 0, byHost: {} });
        counter.stop();
    });
});
