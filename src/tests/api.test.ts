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
    pages: new Set<any>(),
    closed: [] as any[],
};

const fakePage = (id: number) => ({
    id,
    isClosed: () => false,
    close: async () => { calls.closed.push(id); },
});

mock.module('../lib/browser/br', () => ({
    connect: async () => {
        const browser = {
            isConnected: () => true,
            on: () => {},
            newPage: async () => {
                const p = fakePage(calls.pages.size + 1);
                calls.pages.add(p);
                return p;
            },
            close: async () => {},
        };
        return { browser, page: fakePage(0), close: async () => {} };
    },
    closePage: async (p: any) => { if (p) { calls.closed.push(p.id); } },
    attachCursor: (p: any) => p,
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
