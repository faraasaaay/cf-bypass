import express, { Request, Response } from 'express';
import turnstile from './lib/ends/turnstile';
import turnstilePage from './lib/ends/turnstile-page';
import iuam from './lib/ends/iuam';
import { connect, closePage, type ConnectResult } from './lib/browser/br';
import { loadConfig, rssMb, type Config } from './lib/config';
import { SolveLimiter } from './lib/limiter';
import { TtlCache, iuamCacheKey } from './lib/cache';

const config = loadConfig();
const app = express();

app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: true, limit: '64kb' }));

// Legacy globals the two endpoints read for their own timeout budget.
(global as any).timeOut = config.timeOut;

const limiter = new SolveLimiter(config.browserLimit, config.maxQueue);
const clearanceCache = new TtlCache<{ clearance: string; user_agent: string; cookies: unknown[] }>(
    config.cacheMaxEntries,
    config.cacheTtlMs,
);

let browser: any = null;
let browserClose: (() => Promise<void>) | null = null;
let browserInit: Promise<any> | null = null;
const pagePool: any[] = [];
let refilling = false;
let shuttingDown = false;

async function initBrowser() {
    if (browser && browser.isConnected()) return browser;
    if (browserInit) return browserInit;
    browserInit = (async () => {
        try {
            const conn: ConnectResult = await connect({
                headless: config.headless,
                connectOption: { defaultViewport: null },
                disableXvfb: config.disableXvfb,
            });
            browser = conn.browser;
            browserClose = conn.close;
            pagePool.length = 0;

            browser.on('disconnected', () => {
                browser = null;
                browserClose = null;
                pagePool.length = 0;
            });
            return browser;
        } finally {
            browserInit = null;
        }
    })();
    return browserInit;
}

async function createFreshPage() {
    if (!browser || !browser.isConnected()) {
        browser = null;
        pagePool.length = 0;
        await initBrowser();
    }
    if (!browser) throw new Error('Browser not available');
    return await browser.newPage();
}

async function getPage() {
    let page: any = null;
    while (pagePool.length > 0) {
        const candidate = pagePool.shift();
        try {
            if (!candidate.isClosed()) {
                page = candidate;
                break;
            }
            await closePage(candidate);
        } catch { }
    }

    if (!page) page = await createFreshPage();

    // Refill in the background, at most one refill loop at a time: the old
    // `fillPool().catch()` per request could start several loops that each
    // created pages until the pool hit its size, overshooting POOL_SIZE by N.
    if (!refilling && pagePool.length < config.pagePoolSize && limiter.activeCount < limiter.capacity) {
        refilling = true;
        (async () => {
            try {
                while (pagePool.length < config.pagePoolSize && !shuttingDown) {
                    // Do not create pages nobody will use while the server is
                    // saturated; idle pages are RAM.
                    if (limiter.activeCount >= limiter.capacity) break;
                    let fresh: any = null;
                    try { fresh = await createFreshPage(); } catch { break; }
                    if (!fresh) break;
                    pagePool.push(fresh);
                }
            } finally {
                refilling = false;
            }
        })();
    }

    return page;
}

/** Close every pooled page (used on shutdown and when the browser dies). */
async function drainPool(): Promise<void> {
    const pages = pagePool.splice(0);
    await Promise.all(pages.map((p) => closePage(p)));
}

function normalizePayload(data: any) {
    return {
        ...data,
        domain: data.domain || data.url,
        siteKey: data.siteKey || data.sitekey,
    };
}

function normalizeProxy(proxy: any): { username?: string; password?: string } | undefined {
    if (!proxy || typeof proxy !== 'object') return undefined;
    return {
        username: proxy.username,
        password: proxy.password,
    };
}

let totalSolves = 0;
let successSolves = 0;
let failedSolves = 0;
let cacheHits = 0;
const startedAt = Date.now();

app.get('/', (_req: Request, res: Response) => {
    res.json({
        status: 'running',
        version: '2.0',
        endpoints: {
            solve: 'POST /solve',
            cloudflare: 'POST /cloudflare',
            health: 'GET /health',
            stats: 'GET /stats',
        },
    });
});

app.get('/health', (_req: Request, res: Response) => {
    res.json({
        status: 'ok',
        ok: true,
        active: limiter.activeCount,
        queued: limiter.queuedCount,
        capacity: limiter.capacity,
        rss_mb: rssMb(),
        solver: !!browser && browser.isConnected(),
    });
});

app.get('/stats', (_req: Request, res: Response) => {
    clearanceCache.evict();
    res.json({
        total: totalSolves,
        success: successSolves,
        failed: failedSolves,
        cached: cacheHits,
        active: limiter.activeCount,
        queued: limiter.queuedCount,
        capacity: limiter.capacity,
        queue_capacity: limiter.queueCapacity,
        cache_entries: clearanceCache.size,
        rss_mb: rssMb(),
        uptime_ms: Date.now() - startedAt,
    });
});

// ---- the two public endpoints share the same admission path ----------------
//
// Admission: authenticate (where configured), RSS guard, then limiter.
// `deadline` is the whole budget for the request: queue wait + solve. It is
// passed to the endpoint so a page.goto / waitForFunction cannot outlive it.

interface Admit {
    ok: true;
    deadline: number;
    release: () => void;
}
interface Deny {
    ok: false;
    status: number;
    body: any;
}

async function admit(req: Request, startTime: number): Promise<Admit | Deny> {
    const deadline = startTime + config.timeOut;

    if (config.authToken) {
        const data = req.body || {};
        const provided = data.authToken || req.headers.authorization?.replace(/^Bearer\s+/i, '');
        if (provided !== config.authToken) return { ok: false, status: 401, body: { code: 401, message: 'Unauthorized' } };
    }

    if (config.maxRssMb > 0 && rssMb() > config.maxRssMb) {
        return {
            ok: false,
            status: 429,
            body: { code: 429, message: `Too Many Requests: process RSS above ${config.maxRssMb} MiB`, retry: true },
        };
    }

    const got = await limiter.acquire(deadline);
    if (got === 'timeout') {
        return {
            ok: false,
            status: 429,
            body: { code: 429, message: 'Too Many Requests: solve budget expired while queued', retry: true },
        };
    }
    if (got === 'closed') {
        return { ok: false, status: 503, body: { code: 503, message: 'Server shutting down' } };
    }
    totalSolves++;
    return { ok: true, deadline, release: () => limiter.release() };
}

// ---- /solve: the Cantarella-compatible shape -------------------------------

app.post('/solve', async (req: Request, res: Response): Promise<any> => {
    const startTime = Date.now();
    const body = req.body || {};
    const url = body.url;
    const sitekey = body.sitekey || body.siteKey;
    const action = body.action;
    const cdata = body.cdata;
    const solveMode = body.mode;

    if (!url) {
        return res.status(400).json({
            token: null, clearance: null, clearance_cookie_name: null,
            cookies: null, user_agent: null, solve_time_ms: 0,
            error: 'missing url parameter',
        });
    }

    const admitted = await admit(req, startTime);
    if (!admitted.ok) return res.status(admitted.status).json(admitted.body);

    let page: any = null;
    try {
        if (solveMode === 'turnstile-page') {
            // Challenge-page Turnstile: load the real page and read the token
            // the page's own widget produces (+ cf_clearance if it clears).
            page = await getPage();
            const result = await turnstilePage({ domain: url } as any, page, { deadline: admitted.deadline });
            successSolves++;
            return res.json({
                token: result.token,
                clearance: result.cf_clearance,
                clearance_cookie_name: result.cf_clearance ? 'cf_clearance' : null,
                cookies: result.cookies,
                user_agent: result.user_agent,
                solve_time_ms: Date.now() - startTime,
                error: null,
            });
        } else if (sitekey) {
            page = await getPage();
            const token = await turnstile(
                { domain: url, siteKey: sitekey, action, cdata } as any,
                page,
                { deadline: admitted.deadline },
            );
            successSolves++;
            return res.json({
                token,
                clearance: null,
                clearance_cookie_name: null,
                cookies: null,
                user_agent: null,
                solve_time_ms: Date.now() - startTime,
                error: null,
            });
        } else {
            // IUAM: same clearance cache as /cloudflare, keyed by host + proxy.
            const cacheKey = iuamCacheKey(url, (req.body || {}).proxy);
            const hit = cacheKey ? clearanceCache.get(cacheKey) : null;
            if (hit) {
                cacheHits++;
                successSolves++;
                return res.json({
                    token: null,
                    clearance: hit.clearance,
                    clearance_cookie_name: 'cf_clearance',
                    cookies: hit.cookies,
                    user_agent: hit.user_agent,
                    solve_time_ms: Date.now() - startTime,
                    error: null,
                    cached: true,
                });
            }
            page = await getPage();
            const result = await iuam({ domain: url } as any, page, { deadline: admitted.deadline });
            const cookies = (result.cookies || []).map((c: any) => ({ name: c.name, value: c.value }));
            const clearanceCookie = cookies.find((c: any) => c.name === 'cf_clearance');
            const clearance = result.cf_clearance || (clearanceCookie ? clearanceCookie.value : null);
            if (cacheKey && clearance) {
                clearanceCache.set(cacheKey, {
                    clearance,
                    user_agent: result.user_agent,
                    cookies,
                });
            }
            successSolves++;
            return res.json({
                token: null,
                clearance,
                clearance_cookie_name: 'cf_clearance',
                cookies,
                user_agent: result.user_agent,
                solve_time_ms: Date.now() - startTime,
                error: null,
            });
        }
    } catch (err: any) {
        failedSolves++;
        return res.status(502).json({
            token: null,
            clearance: null,
            clearance_cookie_name: null,
            cookies: null,
            user_agent: null,
            solve_time_ms: Date.now() - startTime,
            error: err.message || 'solve failed',
        });
    } finally {
        await closePage(page);
        admitted.release();
    }
});

// ---- /cloudflare: the original shape, kept compatible ----------------------

app.post('/cloudflare', async (req: Request, res: Response): Promise<any> => {
    const startTime = Date.now();
    const data = normalizePayload(req.body);

    if (!data || typeof data.mode !== 'string') {
        return res.status(400).json({ code: 400, message: 'Bad Request: missing or invalid "mode" (use "turnstile", "turnstile-page" or "iuam")' });
    }
    if (!data.domain) {
        return res.status(400).json({ code: 400, message: 'Bad Request: missing "url" or "domain"' });
    }
    if (data.mode === 'turnstile' && !data.siteKey) {
        return res.status(400).json({ code: 400, message: 'Bad Request: missing "sitekey" for turnstile mode' });
    }
    if (!['turnstile', 'turnstile-page', 'iuam'].includes(data.mode)) {
        return res.status(400).json({ code: 400, message: `Invalid mode "${data.mode}". Use "turnstile", "turnstile-page" or "iuam".` });
    }

    const admitted = await admit(req, startTime);
    if (!admitted.ok) return res.status(admitted.status).json({ ...admitted.body, url: 'https://cantarellasolver.me' });

    let page: any = null;
    let result: any;
    try {
        if (data.mode === 'iuam') {
            // Clearance cache: cf_clearance is bound to the exit IP (proxy) and
            // User-Agent. The browser's UA comes from the shared browser; the
            // key uses the proxy identity and domain, so a repeat request for
            // the same site+proxy is served without a browser. Tokens are NOT
            // cached: they are single use and hostname/action bound.
            const cacheKey = iuamCacheKey(data.domain, data.proxy);
            if (cacheKey) {
                const hit = clearanceCache.get(cacheKey);
                if (hit) {
                    cacheHits++;
                    successSolves++;
                    result = {
                        code: 200,
                        cf_clearance: hit.clearance,
                        user_agent: hit.user_agent,
                        cookies: hit.cookies,
                        cached: true,
                    };
                    result.elapsed = ((Date.now() - startTime) / 1000).toFixed(2) + 's';
                    return res.status(200).json({ ...result, url: 'https://cantarellasolver.me' });
                }
            }
        }

        page = await getPage();
        switch (data.mode) {
            case 'turnstile':
                result = await turnstile(
                    { ...data, proxy: normalizeProxy(data.proxy) } as any,
                    page,
                    { deadline: admitted.deadline },
                ).then((token) => ({ code: 200, token, url: 'https://cantarellasolver.me' }))
                 .catch((err) => ({ code: 500, message: err.message, url: 'https://cantarellasolver.me' }));
                break;
            case 'turnstile-page':
                result = await turnstilePage(
                    { ...data, proxy: normalizeProxy(data.proxy) } as any,
                    page,
                    { deadline: admitted.deadline },
                ).then((r) => ({
                    code: 200,
                    token: r.token,
                    cf_clearance: r.cf_clearance,
                    user_agent: r.user_agent,
                    cookies: r.cookies,
                    elapsed: r.elapsed,
                    url: 'https://cantarellasolver.me',
                })).catch((err) => ({ code: 500, message: err.message, url: 'https://cantarellasolver.me' }));
                break;
            case 'iuam':
                result = await iuam({ ...data, proxy: normalizeProxy(data.proxy) } as any, page, {
                    deadline: admitted.deadline,
                }).then((r) => {
                    const cacheKey = iuamCacheKey(data.domain, data.proxy);
                    if (cacheKey && r.cf_clearance) {
                        clearanceCache.set(cacheKey, {
                            clearance: r.cf_clearance,
                            user_agent: r.user_agent,
                            cookies: r.cookies,
                        });
                    }
                    return { code: 200, ...r, url: 'https://cantarellasolver.me' };
                }).catch((err) => ({ code: 500, message: err.message, url: 'https://cantarellasolver.me' }));
                break;
            default:
                result = { code: 400, message: `Invalid mode "${data.mode}". Use "turnstile", "turnstile-page" or "iuam".`, url: 'https://cantarellasolver.me' };
        }
        if (result.code === 200) successSolves++;
        else failedSolves++;
    } catch (err: any) {
        failedSolves++;
        result = { code: 500, message: err.message, url: 'https://cantarellasolver.me' };
    } finally {
        await closePage(page);
        admitted.release();
    }

    if (!result.elapsed) {
        result.elapsed = ((Date.now() - startTime) / 1000).toFixed(2) + 's';
    }
    res.status(result.code ?? 200).json(result);
});

app.use((_req: Request, res: Response) => {
    res.status(404).json({ code: 404, message: 'Not Found. Use POST /cloudflare', url: 'https://cantarellasolver.me' });
});

let server: any = null;

export async function start(): Promise<{ port: number; close: () => Promise<void> }> {
    return new Promise((resolve) => {
        server = app.listen(config.port, () => {
            const addr = server.address();
            const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
            console.log(`CANTARELLA Solver running on http://localhost:${actualPort}`);
            resolve({
                port: actualPort,
                close: async () => {
                    shuttingDown = true;
                    limiter.close();
                    try { server.close(); } catch { }
                    await drainPool();
                    if (browserClose) { try { await browserClose(); } catch { } }
                },
            });
        });
    });
}

if (process.env.NODE_ENV !== 'development') {
    start().then(async () => {
        try {
            await initBrowser();
            console.log('Browser initialized');
            // Warm one page so the first request does not pay the about:blank
            // page cost; the refill loop in getPage() maintains the rest.
            if (config.pagePoolSize > 0) {
                const first = await createFreshPage();
                pagePool.push(first);
                console.log(`Page pool warmed (${pagePool.length} page(s) ready)`);
            }
        } catch (err) {
            console.error('Initial browser launch failed (will retry on first request):', err);
        }
    });
}

export default app;
