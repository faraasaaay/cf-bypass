// Endpoint tests with a stubbed browser/endpoints: exercises the HTTP layer
// (validation, auth, admission, deadline propagation, cleanup, cache) without
// launching Chrome.
//
// Run: bun test src/tests/api.test.ts
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

// --- stubs must be installed before index.ts is imported -------------------
const calls = {
    turnstile: [] as any[],
    iuam: [] as any[],
    turnstilePage: [] as any[],
    pages: new Set<any>(),
    closed: [] as any[],
    contexts: [] as any[],
    auth: [] as any[],
};

const fakePage = (id: number) => ({
    id,
    isClosed: () => false,
    close: async () => { calls.closed.push(id); },
    authenticate: async (creds: any) => { calls.auth.push({ id, creds }); },
});

mock.module('../lib/browser/br', () => ({
    connect: async () => {
        const live: any[] = [];
        const browser = {
            isConnected: () => true,
            on: () => {},
            newPage: async () => {
                const p = fakePage(calls.pages.size + 1);
                calls.pages.add(p);
                return p;
            },
            createBrowserContext: async (opts: any) => {
                const ctx: any = {
                    opts,
                    pages: [] as any[],
                    newPage: async () => {
                        const p = fakePage(calls.pages.size + 100);
                        calls.pages.add(p);
                        ctx.pages.push(p);
                        return p;
                    },
                    close: async () => {
                        const at = live.indexOf(ctx);
                        if (at >= 0) live.splice(at, 1);
                        calls.contexts.push({ closed: true, opts, pageCount: ctx.pages.length });
                    },
                };
                live.push(ctx);
                calls.contexts.push({ opened: true, opts });
                return ctx;
            },
            browserContexts: () => live.slice(),
            close: async () => {},
        };
        return { browser, page: fakePage(0), close: async () => {} };
    },
    closePage: async (p: any) => { if (p) { calls.closed.push(p.id); } },
    attachCursor: (p: any) => p,
}));

mock.module('../lib/ends/turnstile-page', () => ({
    default: async (data: any, page: any, opts: any) => {
        calls.turnstilePage.push({ data, pageId: page?.id, opts });
        return { token: 'TP.TOKEN', cf_clearance: null, user_agent: 'UA', cookies: [], elapsed: '0.1s' };
    },
}));

mock.module('../lib/ends/turnstile', () => ({
    default: async (data: any, page: any, opts: any) => {
        calls.turnstile.push({ data, pageId: page?.id, opts });
        if (data.siteKey === 'slow') {
            await new Promise((r) => setTimeout(r, 400));
        }
        return '0.TOKEN.' + data.siteKey;
    },
}));

mock.module('../lib/ends/iuam', () => ({
    default: async (data: any, page: any, opts: any) => {
        calls.iuam.push({ data, pageId: page?.id, opts });
        return {
            cf_clearance: 'CLEARANCE',
            user_agent: 'UA-TEST',
            cookies: [{ name: 'cf_clearance', value: 'CLEARANCE' }],
            elapsed: '0.01s',
        };
    },
}));

// Config is read at module load: set env before importing index.
process.env.BROWSER_LIMIT = '1';
process.env.MAX_QUEUE = '1';
process.env.TIMEOUT = '5000';
process.env.PAGE_POOL_SIZE = '0';
process.env.NODE_ENV = 'development'; // do not auto-start the browser on import
process.env.PORT = '0';

const { default: app, start } = await import('../index');

let base = '';
let close: () => Promise<void> = async () => {};

async function post(path: string, body: any, headers: Record<string, string> = {}) {
    const r = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
}

beforeAll(async () => {
    const s = await start();
    base = `http://127.0.0.1:${s.port}`;
    close = s.close;
});

afterAll(async () => {
    await close();
});

describe('admission / validation', () => {
    test('POST /cloudflare: missing mode -> 400; missing domain -> 400', async () => {
        expect((await post('/cloudflare', {})).status).toBe(400);
        expect((await post('/cloudflare', { mode: 'turnstile' })).status).toBe(400);
        expect((await post('/cloudflare', { mode: 'turnstile', domain: 'https://x' })).status).toBe(400);
        expect((await post('/cloudflare', { mode: 'nope', domain: 'https://x' })).status).toBe(400);
    });

    test('POST /solve: missing url -> 400 with the Cantarella shape', async () => {
        const r = await post('/solve', {});
        expect(r.status).toBe(400);
        expect(r.json.error).toBeTruthy();
        expect(r.json.token).toBeNull();
    });

    test('GET /health and /stats', async () => {
        const h = await (await fetch(base + '/health')).json();
        expect(h.ok).toBe(true);
        expect(h.capacity).toBe(1);
        const s = await (await fetch(base + '/stats')).json();
        expect(s.capacity).toBe(1);
        expect(typeof s.rss_mb).toBe('number');
    });
});

describe('solve flow', () => {
    test('turnstile via /cloudflare returns the token and closes the page', async () => {
        const before = calls.closed.length;
        const r = await post('/cloudflare', {
            mode: 'turnstile', domain: 'https://example.com', siteKey: 'SITE1',
        });
        expect(r.status).toBe(200);
        expect(r.json.token).toBe('0.TOKEN.SITE1');
        expect(calls.closed.length).toBe(before + 1);
        expect(calls.turnstile.at(-1).opts.deadline).toBeGreaterThan(Date.now() - 100);
    });

    test('iuam via /solve returns clearance', async () => {
        const r = await post('/solve', { url: 'https://example.com' });
        expect(r.status).toBe(200);
        expect(r.json.clearance).toBe('CLEARANCE');
        expect(r.json.cookies[0].name).toBe('cf_clearance');
    });

    test('iuam clearance is cached on repeat; turnstile is not cached', async () => {
        // 1st IUAM (from earlier test may already have cached it)
        const r1 = await post('/cloudflare', { mode: 'iuam', domain: 'https://cache.example' });
        expect(r1.status).toBe(200);
        expect(r1.json.cached).toBeUndefined();
        const r2 = await post('/cloudflare', { mode: 'iuam', domain: 'https://cache.example' });
        expect(r2.status).toBe(200);
        expect(r2.json.cached).toBe(true);
        expect(r2.json.cf_clearance).toBe('CLEARANCE');

        // different proxy -> different entry (not served from cache)
        const r3 = await post('/cloudflare', {
            mode: 'iuam', domain: 'https://cache.example', proxy: { host: 'p2', port: 1 },
        });
        expect(r3.status).toBe(200);
        expect(r3.json.cached).toBeUndefined();

        // a site-specific check second time (turnstile never cached)
        const t1 = await post('/cloudflare', { mode: 'turnstile', domain: 'https://example.com', siteKey: 'K' });
        expect(t1.json.token).toBe('0.TOKEN.K');
        const t2 = await post('/cloudflare', { mode: 'turnstile', domain: 'https://example.com', siteKey: 'K' });
        expect(t2.json.token).toBe('0.TOKEN.K'); // token still returned, not a cached flag
    });
});

describe('queue and deadline', () => {
    test('second concurrent request queues (not 429) and completes; third gets 429', async () => {
        const p1 = post('/cloudflare', { mode: 'turnstile', domain: 'https://example.com', siteKey: 'slow' });
        // let the first hold the single slot
        await new Promise((r) => setTimeout(r, 30));
        const p2 = post('/cloudflare', { mode: 'turnstile', domain: 'https://example.com', siteKey: 'slow' });
        await new Promise((r) => setTimeout(r, 30));
        const p3 = post('/cloudflare', { mode: 'turnstile', domain: 'https://example.com', siteKey: 'slow' });
        const r3 = await p3;
        expect(r3.status).toBe(429);
        const r1 = await p1;
        const r2 = await p2;
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
    });

    test('deadline passed to endpoint is the request deadline', async () => {
        const r = await post('/solve', { url: 'https://example.com', sitekey: 'X' });
        expect(r.status).toBe(200);
        const call = calls.turnstile.at(-1);
        expect(call.opts.deadline).toBeLessThanOrEqual(Date.now() + 5000 + 50);
        expect(call.opts.deadline).toBeGreaterThan(Date.now() - 5000);
    });
});

describe('proxy routing', () => {
    test('rejects a malformed proxy with 400', async () => {
        const r = await post('/cloudflare', { mode: 'turnstile', domain: 'https://example.com', siteKey: 'K', proxy: { host: '', port: 823 } });
        expect(r.status).toBe(400);
        expect(r.json.message).toContain('proxy');
        const r2 = await post('/solve', { url: 'https://example.com', sitekey: 'K', proxy: { host: 'gw.dataimpulse.com', port: 823, scheme: 'socks5' } });
        expect(r2.status).toBe(400);
        expect(r2.json.error).toContain('SOCKS');
    });

    test('a proxy solve runs in a browser context routed through the proxy with auth', async () => {
        const before = calls.contexts.length;
        const pagesBefore = calls.closed.length;
        // A host not used by other tests so this test starts from a fresh slot.
        const r = await post('/cloudflare', {
            mode: 'turnstile', domain: 'https://ctx.example', siteKey: 'K',
            proxy: { host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' },
        });
        expect(r.status).toBe(200);
        expect(r.json.token).toBe('0.TOKEN.K');

        const opened = calls.contexts.slice(before).filter((c) => c.opened);
        expect(opened.length).toBe(1);
        expect(opened[0].opts.proxyServer).toBe('http://gw.dataimpulse.com:823');
        // The page is closed after the solve (context stays pooled for reuse).
        expect(calls.closed.length).toBe(pagesBefore + 1);
        // page authenticated with the DataImpulse-style username (sessid + sessttl)
        const auth = calls.auth.at(-1);
        expect(auth.creds.username).toMatch(/^login__sessid\.[a-z0-9]+;sessttl\.30$/);
        expect(auth.creds.password).toBe('pw');
        // response echoes non-secret proxy identity
        expect(r.json.proxy.host).toBe('gw.dataimpulse.com');
        expect(r.json.proxy.session).toBeTruthy();
    });

    test('the same proxy login shares one warm browser context (even across sessions)', async () => {
        const body = {
            mode: 'turnstile', domain: 'https://ctx2.example', siteKey: 'K',
            proxy: { host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' },
        };
        const before = calls.contexts.filter((c) => c.opened).length;
        const a = await post('/cloudflare', body);
        const b = await post('/cloudflare', { ...body, rotate: true });
        // both solves share one context for this server+login (the HTTP cache
        // and tunnels stay warm; rotate only changes the session id)
        expect(calls.contexts.filter((c) => c.opened).length).toBe(before);
        expect(a.json.proxy.session).not.toBe(b.json.proxy.session);
        // every page still gets its own authenticate call with the session username
        expect(calls.auth.length).toBeGreaterThanOrEqual(2);
    });

    test('sticky: a second solve for the same host+proxy reuses the session; rotate gives a new one', async () => {
        const body = {
            mode: 'turnstile', domain: 'https://sticky.example', siteKey: 'K',
            proxy: { host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' },
        };
        const a = await post('/cloudflare', body);
        const b = await post('/cloudflare', body);
        expect(a.json.proxy.session).toBe(b.json.proxy.session);
        const c = await post('/cloudflare', { ...body, rotate: true });
        expect(c.json.proxy.session).not.toBe(a.json.proxy.session);
    });

    test('a working session is kept across many solves (no count-based rotation)', async () => {
        // PROXY_ROTATE_AFTER defaults to 0: a session is reused until it fails
        // or its sessttl window is nearly over, not dropped after N solves.
        const body = {
            mode: 'turnstile', domain: 'https://keep.example', siteKey: 'K',
            proxy: { host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' },
        };
        const sessions = new Set<string>();
        for (let i = 0; i < 8; i++) {
            const r = await post('/cloudflare', body);
            if (r.json.proxy?.session) sessions.add(r.json.proxy.session);
        }
        expect(sessions.size).toBe(1);
    });

    test('a caller-supplied session is used verbatim and never rotated', async () => {
        const body = {
            mode: 'turnstile', domain: 'https://pinned.example', siteKey: 'K',
            proxy: { host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' },
            session: 'my-session-1',
        };
        const a = await post('/cloudflare', body);
        expect(a.json.proxy.session).toBe('my-session-1');
        const auth = calls.auth.at(-1);
        expect(auth.creds.username).toContain('sessid.my-session-1');
        const b = await post('/cloudflare', { ...body, rotate: true });
        expect(b.json.proxy.session).toBe('my-session-1');
    });

    test('iuam clearance is cached per proxy session: same session hits, different session misses', async () => {
        const p = { host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' };
        const base = { mode: 'iuam', domain: 'https://iuam-proxy.example', proxy: p };
        const r1 = await post('/cloudflare', base);
        expect(r1.status).toBe(200);
        expect(r1.json.cached).toBeUndefined();
        const r2 = await post('/cloudflare', base);
        expect(r2.json.cached).toBe(true);
        // Different pinned session -> different exit -> must not be served from cache
        const r3 = await post('/cloudflare', { ...base, session: 'another-session' });
        expect(r3.json.cached).toBeUndefined();
    });

    test('turnstile-page through a proxy is routed and returns the token', async () => {
        const before = calls.turnstilePage.length;
        const r = await post('/solve', {
            url: 'https://lyrics.example/challenge',
            mode: 'turnstile-page',
            proxy: { host: 'gw.dataimpulse.com', port: 823, username: 'login', password: 'pw' },
        });
        expect(r.status).toBe(200);
        expect(r.json.token).toBe('TP.TOKEN');
        expect(calls.turnstilePage.length).toBe(before + 1);
        expect(r.json.proxy.host).toBe('gw.dataimpulse.com');
    });

    test('no proxy: solve uses the pooled page, no browser context and no auth', async () => {
        const ctxBefore = calls.contexts.length;
        const authBefore = calls.auth.length;
        const r = await post('/cloudflare', { mode: 'turnstile', domain: 'https://example.com', siteKey: 'K' });
        expect(r.status).toBe(200);
        expect(r.json.proxy).toBeUndefined();
        expect(calls.contexts.length).toBe(ctxBefore);
        expect(calls.auth.length).toBe(authBefore);
    });
});
