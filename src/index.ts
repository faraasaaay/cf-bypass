import "./bootstrap";
import express, { Request, Response } from "express";
import turnstile from "./lib/ends/turnstile";
import turnstilePage from "./lib/ends/turnstile-page";
import iuam from "./lib/ends/iuam";
import { connect, closePage, type ConnectResult } from "./lib/browser/br";
import { loadConfig, rssMb, type Config } from "./lib/config";
import { SolveLimiter } from "./lib/limiter";
import { TtlCache, iuamCacheKey, hostOf } from "./lib/cache";
import {
  parseProxy,
  buildProxySession,
  withProxyContext,
  proxyCacheKey,
  splitUsername,
  newSessionId,
  closeProxyContexts,
  proxyContextCount,
  _resetProxyContexts,
  ProxyError,
  type ProxyConfig,
  type ProxySession,
} from "./lib/proxy";

const config = loadConfig();
const app = express();

app.use(express.json({ limit: "64kb" }));
app.use(express.urlencoded({ extended: true, limit: "64kb" }));

// Legacy globals the two endpoints read for their own timeout budget.
(global as any).timeOut = config.timeOut;

const limiter = new SolveLimiter(config.browserLimit, config.maxQueue);
const clearanceCache = new TtlCache<{
  clearance: string;
  user_agent: string;
  cookies: unknown[];
}>(config.cacheMaxEntries, config.cacheTtlMs);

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

      browser.on("disconnected", () => {
        browser = null;
        browserClose = null;
        pagePool.length = 0;
        // Pooled contexts died with the browser; forget them so the next
        // proxied solve creates fresh ones instead of holding dead handles.
        _resetProxyContexts();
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
  if (!browser) throw new Error("Browser not available");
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
    } catch {}
  }

  if (!page) page = await createFreshPage();

  // Refill in the background, at most one refill loop at a time: the old
  // `fillPool().catch()` per request could start several loops that each
  // created pages until the pool hit its size, overshooting POOL_SIZE by N.
  if (
    !refilling &&
    pagePool.length < config.pagePoolSize &&
    limiter.activeCount < limiter.capacity
  ) {
    refilling = true;
    (async () => {
      try {
        while (pagePool.length < config.pagePoolSize && !shuttingDown) {
          // Do not create pages nobody will use while the server is
          // saturated; idle pages are RAM.
          if (limiter.activeCount >= limiter.capacity) break;
          let fresh: any = null;
          try {
            fresh = await createFreshPage();
          } catch {
            break;
          }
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

/**
 * Parse the caller's proxy for one request. Returns `undefined` when no proxy
 * was supplied; throws ProxyError (400) on a malformed one.
 */
function readProxy(body: any): { proxy: ProxyConfig | undefined; rotate: boolean; session?: string } {
  const raw = body?.proxy;
  let proxy: ProxyConfig | undefined;
  if (raw !== undefined && raw !== null && raw !== "") {
    proxy = parseProxy(raw);
  }
  const rotate = body?.rotate === true || body?.rotate === 1 || body?.rotate === "1" || body?.rotate === "true";
  const session = typeof body?.session === "string" && body.session.trim() ? body.session.trim() : undefined;
  return { proxy, rotate, session };
}



let totalSolves = 0;
let successSolves = 0;
let failedSolves = 0;
let cacheHits = 0;
let proxiedSolves = 0;
let rotations = 0;
const startedAt = Date.now();

// Last solve's wire bytes / timing (for /stats) and a running average.
let lastSolve: {
  bytes_total?: number;
  bytes_by_host?: Record<string, { bytes: number; requests: number }>;
  timing?: { goto_ms: number; token_ms: number };
  elapsed_ms?: number;
} = {};

function recordSolveMetrics(result: any): void {
  lastSolve = {
    bytes_total: result?.bytes?.total,
    bytes_by_host: result?.bytes?.byHost,
    timing: result?.timing,
    elapsed_ms: result?.timing ? result.timing.goto_ms + result.timing.token_ms : undefined,
  };
}

// Per host + proxy-base session state for rotating residential proxies.
// One entry keeps the session id that currently owns the host's exit IP, how
// many solves it has done, when it was created (its sessttl window), and when
// a failed session can be used again.
interface StickyState {
  session: string;
  solves: number;
  createdAt: number;
  cooldownUntil: number;
}
const stickyByHost = new Map<string, StickyState>();
const STICKY_MAX = 500;

/** host identity for sticky selection: hostname + proxy host:port. */
function hostProxyBase(domain: string, p: ProxyConfig): string {
  let host = '';
  try {
    host = new URL(/^https?:/i.test(domain) ? domain : `https://${domain}`).hostname.toLowerCase();
  } catch {
    host = domain.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  }
  return `${host}|${p.host}:${p.port}`;
}

/**
 * Decide the session id for this request and update the rotation bookkeeping.
 * Called once per request, before the cache lookup and the solve.
 *
 *  - `session` (body) or a `sessid` already embedded in the proxy username is
 *    the caller's own pin; use it verbatim and never rotate it.
 *  - `rotate: true` forces a fresh id immediately (and starts a new slot).
 *  - Otherwise, with sticky on, reuse the host+proxy slot until it has done
 *    `rotateAfter` solves or was cooled down after a failure; then mint a
 *    fresh id so the next solve leaves from a new exit IP.
 *  - `PROXY_STICKY=0` disables reuse: every solve gets a fresh id.
 */
function resolveSession(
  domain: string,
  p: ProxyConfig,
  sessionOpt: string | undefined,
  rotate: boolean,
): { session: string | undefined; pinned: boolean } {
  // A caller-pinned session is never rotated or cooled down by us.
  if (sessionOpt) return { session: sessionOpt, pinned: true };
  if (p.username) {
    const { params } = splitUsername(p.username);
    const existing = params.find(([k]) => k.toLowerCase() === "sessid");
    if (existing && !rotate) return { session: existing[1], pinned: true };
  }

  const key = hostProxyBase(domain, p);
  const now = Date.now();
  if (config.proxySticky && !rotate) {
    const live = stickyByHost.get(key);
    if (live && live.cooldownUntil <= now) {
      const ttlMin = p.sessionTtlMin ?? config.proxySessionTtlMin;
      // The exit's own TTL is `sessttl`; rotate a little before it expires so
      // the solve is not racing the provider's IP change. `rotateAfter` > 0
      // caps solves per session; 0 keeps a working session until it fails
      // (cool-down) or expires.
      const expired = now - live.createdAt > ttlMin * 60_000 - 60_000;
      const countCap = config.proxyRotateAfter > 0 && live.solves >= config.proxyRotateAfter;
      if (!expired && !countCap) {
        live.solves++;
        return { session: live.session, pinned: false };
      }
    }
  }

  // Mint a fresh slot. Keep the map bounded: drop the oldest key when full.
  const session = newSessionId();
  if (stickyByHost.size >= STICKY_MAX && !stickyByHost.has(key)) {
    const first = stickyByHost.keys().next().value;
    if (first !== undefined) stickyByHost.delete(first);
  }
  stickyByHost.set(key, { session, solves: 1, createdAt: now, cooldownUntil: 0 });
  if (rotate && !sessionOpt) rotations++;
  return { session, pinned: false };
}

/** Remember that a session failed (timeout/600010/bad exit) and cool it down. */
function coolDownSession(domain: string, p: ProxyConfig, session: string | undefined): void {
  if (!session) return;
  const key = hostProxyBase(domain, p);
  const cur = stickyByHost.get(key);
  if (cur && cur.session === session) {
    if (cur.cooldownUntil <= Date.now()) rotations++;
    cur.cooldownUntil = Date.now() + config.proxyCooldownMin * 60_000;
  }
}

/**
 * Run one solve. Without a proxy: a page from the shared pool (the data center
 * exit). With a proxy: a fresh browser context routed through that proxy and
 * authenticated with the session username, closed in `finally`.
 *
 * `fn(page)` runs the endpoint's solve body. For proxied solves a failure that
 * looks like a burned exit (timeout / 600010 / proxy error) cools the session
 * down and, when the caller did not pin it and there is budget left, the
 * solve is tried once more on a fresh session.
 */
async function runSolve<T>(
  domain: string,
  proxy: ProxyConfig | undefined,
  resolved: { session: string | undefined; pinned: boolean },
  deadline: number,
  fn: (page: any, attemptDeadline: number) => Promise<T>,
): Promise<{ result: T; proxy?: ProxySession; retried: boolean }> {
  if (!proxy) {
    const page = await getPage();
    try {
      return { result: await fn(page, deadline), retried: false };
    } finally {
      await closePage(page);
    }
  }

  proxiedSolves++;
  const ttlMin = proxy.sessionTtlMin ?? config.proxySessionTtlMin;
  /**
   * Run one attempt with the given session id, bounded by `attemptDeadline`.
   * The endpoint maps the passed `deadline` to an absolute cut-off; to give a
   * failed exit a real retry within one request, the first attempt gets a
   * shorter deadline and the retry the rest (see below).
   */
  const attempt = async (sessionId: string | undefined, attemptDeadline: number) => {
    // The builder renders the chosen id into the username (sessid/sessttl),
    // preserving any targeting parameters the caller already put there.
    const session = buildProxySession(
      { ...proxy, session: sessionId },
      { host: domain, sticky: config.proxySticky, ttlMin, rotate: false },
    );
    const browser = await initBrowser();
    try {
      const result = await withProxyContext(
        browser,
        session,
        (page) => fn(page, attemptDeadline),
        { idleMs: config.proxyContextIdleMs, reuse: config.proxyReuseContext },
      );
      return { result, session };
    } catch (err) {
      coolDownSession(domain, proxy, sessionId);
      throw err;
    }
  };

  // Split the request budget so a retry has room: the first attempt may use
  // all but ~5 s of the deadline (a working exit that takes 16.7 s of a 25 s
  // request must not be cut off), and a bad exit that fails fast (600010) or
  // times out leaves the remainder for one retry on a fresh exit.
  const total = Math.max(1, deadline - Date.now());
  const retryReserve = Math.min(5000, Math.max(2000, Math.round(total * 0.2)));
  const firstDeadline = deadline - retryReserve;

  try {
    const first = await attempt(resolved.session, firstDeadline);
    return { result: first.result, proxy: first.session, retried: false };
  } catch (err: any) {
    const message = String(err?.message || "");
    // One retry on a fresh exit when the failure is plausibly the exit IP and
    // there is still budget for another solve. A caller-pinned session is
    // never retried on a different exit.
    const remaining = deadline - Date.now();
    if (resolved.pinned || !isProxyWorthyError(message) || remaining < 2000) throw err;
    const fresh = newSessionId();
    const key = hostProxyBase(domain, proxy);
    stickyByHost.set(key, { session: fresh, solves: 1, createdAt: Date.now(), cooldownUntil: 0 });
    rotations++;
    const second = await attempt(fresh, deadline);
    return { result: second.result, proxy: second.session, retried: true };
  }
}

/** True when a solve error means the exit IP / session is at fault. */
function isProxyWorthyError(message: string): boolean {
  const m = (message || "").toLowerCase();
  return (
    m.includes("timeout") ||
    m.includes("600010") ||
    m.includes("err_tunnel") ||
    m.includes("err_proxy") ||
    m.includes("407") ||
    m.includes("403") ||
    m.includes("challenge")
  );
}

/** Safe proxy echo for responses (never includes credentials). */
function proxyInfo(p: ProxySession): { host: string; port: number; session?: string } {
  return { host: p.config.host, port: p.config.port, ...(p.session ? { session: p.session } : {}) };
}



app.get("/", (_req: Request, res: Response) => {
  res.json({
    status: "running",
    version: "2.0",
    endpoints: {
      solve: "POST /solve",
      cloudflare: "POST /cloudflare",
      health: "GET /health",
      stats: "GET /stats",
    },
  });
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    ok: true,
    active: limiter.activeCount,
    queued: limiter.queuedCount,
    capacity: limiter.capacity,
    rss_mb: rssMb(),
    solver: !!browser && browser.isConnected(),
  });
});

app.get("/stats", (_req: Request, res: Response) => {
  clearanceCache.evict();
  res.json({
    total: totalSolves,
    success: successSolves,
    failed: failedSolves,
    cached: cacheHits,
    proxied: proxiedSolves,
    rotations,
    active: limiter.activeCount,
    queued: limiter.queuedCount,
    capacity: limiter.capacity,
    queue_capacity: limiter.queueCapacity,
    cache_entries: clearanceCache.size,
    sticky_slots: stickyByHost.size,
    proxy_contexts: proxyContextCount(),
    last_solve: lastSolve,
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
    const provided =
      data.authToken || req.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (provided !== config.authToken)
      return {
        ok: false,
        status: 401,
        body: { code: 401, message: "Unauthorized" },
      };
  }

  if (config.maxRssMb > 0 && rssMb() > config.maxRssMb) {
    return {
      ok: false,
      status: 429,
      body: {
        code: 429,
        message: `Too Many Requests: process RSS above ${config.maxRssMb} MiB`,
        retry: true,
      },
    };
  }

  const got = await limiter.acquire(deadline);
  if (got === "timeout") {
    return {
      ok: false,
      status: 429,
      body: {
        code: 429,
        message: "Too Many Requests: solve budget expired while queued",
        retry: true,
      },
    };
  }
  if (got === "closed") {
    return {
      ok: false,
      status: 503,
      body: { code: 503, message: "Server shutting down" },
    };
  }
  totalSolves++;
  return { ok: true, deadline, release: () => limiter.release() };
}

// ---- /solve: the Cantarella-compatible shape -------------------------------

const FAIL_SOLVE = {
  token: null,
  clearance: null,
  clearance_cookie_name: null,
  cookies: null,
  user_agent: null,
  solve_time_ms: 0,
  error: "",
};

app.post("/solve", async (req: Request, res: Response): Promise<any> => {
  const startTime = Date.now();
  const body = req.body || {};
  const url = body.url;
  const sitekey = body.sitekey || body.siteKey;
  const action = body.action;
  const cdata = body.cdata;
  const solveMode = body.mode;

  if (!url) {
    return res.status(400).json({ ...FAIL_SOLVE, error: "missing url parameter" });
  }

  let rp: { proxy: ProxyConfig | undefined; rotate: boolean; session?: string };
  try {
    rp = readProxy(body);
  } catch (err: any) {
    const status = err instanceof ProxyError ? err.status : 400;
    return res.status(status).json({ ...FAIL_SOLVE, error: err.message || "invalid proxy" });
  }
  const { proxy, rotate, session: sessionOpt } = rp;

  const admitted = await admit(req, startTime);
  if (!admitted.ok) return res.status(admitted.status).json(admitted.body);

  try {
    // Session for this request (sticky slot or caller pin) is decided once,
    // before the cache lookup; both the lookup key and the solve use it.
    const resolved = proxy
      ? resolveSession(url, proxy, sessionOpt, rotate)
      : { session: undefined, pinned: false };

    if (solveMode === "turnstile-page") {
      // Challenge-page Turnstile: load the real page and read the token the
      // page's own widget produces (+ cf_clearance if it clears). Proxy, when
      // supplied, routes the whole solve through one sticky exit.
      const out = await runSolve(url, proxy, resolved, admitted.deadline, (page, attemptDeadline) =>
        turnstilePage({ domain: url } as any, page, { deadline: attemptDeadline }),
      );
      const result = out.result;
      recordSolveMetrics(result);
      successSolves++;
      return res.json({
        token: result.token,
        clearance: result.cf_clearance,
        clearance_cookie_name: result.cf_clearance ? "cf_clearance" : null,
        cookies: result.cookies,
        user_agent: result.user_agent,
        solve_time_ms: Date.now() - startTime,
        error: null,
        ...(out.proxy ? { proxy: proxyInfo(out.proxy) } : {}),
        ...(result.timing ? { timing: result.timing } : {}),
        ...(result.bytes ? { bytes: { total: result.bytes.total, by_host: result.bytes.byHost } } : {}),
      });
    } else if (sitekey) {
      // Synthetic-widget solve: the widget calls challenges.cloudflare.com and
      // the fake document is served by request interception. No proxy is used
      // unless the caller supplied one; the default path is the data center IP.
      const out = await runSolve(url, proxy, resolved, admitted.deadline, (page, attemptDeadline) =>
        turnstile({ domain: url, siteKey: sitekey, action, cdata } as any, page, {
          deadline: attemptDeadline,
        }),
      );
      successSolves++;
      return res.json({
        token: out.result,
        clearance: null,
        clearance_cookie_name: null,
        cookies: null,
        user_agent: null,
        solve_time_ms: Date.now() - startTime,
        error: null,
        ...(out.proxy ? { proxy: proxyInfo(out.proxy) } : {}),
      });
    } else {
      // IUAM: clearance cache keyed by host + exit-IP identity (proxy session).
      const host = hostOf(url) || url;
      const cacheKey = proxy
        ? proxyCacheKey(host, proxy, resolved.session)
        : iuamCacheKey(url, undefined);
      const hit = cacheKey ? clearanceCache.get(cacheKey) : null;
      if (hit) {
        cacheHits++;
        successSolves++;
        return res.json({
          token: null,
          clearance: hit.clearance,
          clearance_cookie_name: "cf_clearance",
          cookies: hit.cookies,
          user_agent: hit.user_agent,
          solve_time_ms: Date.now() - startTime,
          error: null,
          cached: true,
        });
      }
      const out = await runSolve(url, proxy, resolved, admitted.deadline, (page, attemptDeadline) =>
        iuam({ domain: url } as any, page, { deadline: attemptDeadline }),
      );
      const result = out.result;
      const cookies = (result.cookies || []).map((c: any) => ({
        name: c.name,
        value: c.value,
      }));
      const clearanceCookie = cookies.find((c: any) => c.name === "cf_clearance");
      const clearance =
        result.cf_clearance || (clearanceCookie ? clearanceCookie.value : null);
      if (clearance) {
        // Key by the session that actually earned it (a retry may have moved
        // to a fresh exit, which is recorded on `out.proxy`); without a proxy
        // the key is the plain host key.
        const key = proxy
          ? proxyCacheKey(host, proxy, out.proxy?.session)
          : iuamCacheKey(url, undefined);
        if (key) {
          clearanceCache.set(key, {
            clearance,
            user_agent: result.user_agent,
            cookies,
          });
        }
      }
      successSolves++;
      return res.json({
        token: null,
        clearance,
        clearance_cookie_name: "cf_clearance",
        cookies,
        user_agent: result.user_agent,
        solve_time_ms: Date.now() - startTime,
        error: null,
        ...(out.proxy ? { proxy: proxyInfo(out.proxy) } : {}),
      });
    }
  } catch (err: any) {
    failedSolves++;
    return res.status(502).json({
      ...FAIL_SOLVE,
      solve_time_ms: Date.now() - startTime,
      error: err.message || "solve failed",
    });
  } finally {
    admitted.release();
  }
});

// ---- /cloudflare: the original shape, kept compatible ----------------------

app.post("/cloudflare", async (req: Request, res: Response): Promise<any> => {
  const startTime = Date.now();
  const data = normalizePayload(req.body);

  if (!data || typeof data.mode !== "string") {
    return res.status(400).json({
      code: 400,
      message:
        'Bad Request: missing or invalid "mode" (use "turnstile", "turnstile-page" or "iuam")',
    });
  }
  if (!data.domain) {
    return res
      .status(400)
      .json({ code: 400, message: 'Bad Request: missing "url" or "domain"' });
  }
  if (data.mode === "turnstile" && !data.siteKey) {
    return res.status(400).json({
      code: 400,
      message: 'Bad Request: missing "sitekey" for turnstile mode',
    });
  }
  if (!["turnstile", "turnstile-page", "iuam"].includes(data.mode)) {
    return res.status(400).json({
      code: 400,
      message: `Invalid mode "${data.mode}". Use "turnstile", "turnstile-page" or "iuam".`,
    });
  }

  let rp: { proxy: ProxyConfig | undefined; rotate: boolean; session?: string };
  try {
    rp = readProxy(req.body);
  } catch (err: any) {
    const status = err instanceof ProxyError ? err.status : 400;
    return res.status(status).json({
      code: status,
      message: err.message || "invalid proxy",
      url: "https://cantarellasolver.me",
    });
  }
  const { proxy, rotate, session: sessionOpt } = rp;

  const admitted = await admit(req, startTime);
  if (!admitted.ok)
    return res
      .status(admitted.status)
      .json({ ...admitted.body, url: "https://cantarellasolver.me" });

  let result: any;
  try {
    const host = hostOf(data.domain) || data.domain;
    const resolved = proxy
      ? resolveSession(data.domain, proxy, sessionOpt, rotate)
      : { session: undefined, pinned: false };

    if (data.mode === "iuam") {
      // Clearance cache keyed by the exit-IP identity of the solve (proxy +
      // session), not just the gateway address: a rotating gateway hands out a
      // different exit per session, and a cookie earned on one exit is not
      // valid on another. Tokens are NOT cached (single use, hostname bound).
      const cacheKey = proxy
        ? proxyCacheKey(host, proxy, resolved.session)
        : iuamCacheKey(data.domain, undefined);
      const hit = cacheKey ? clearanceCache.get(cacheKey) : null;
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
        result.elapsed = ((Date.now() - startTime) / 1000).toFixed(2) + "s";
        return res.status(200).json({ ...result, url: "https://cantarellasolver.me" });
      }
      const out = await runSolve(data.domain, proxy, resolved, admitted.deadline, (page, attemptDeadline) =>
        iuam({ domain: data.domain } as any, page, { deadline: attemptDeadline }),
      );
      const r = out.result;
      if (r.cf_clearance) {
        // Key by the session that actually earned it; without a proxy the key
        // is the plain host key.
        const key = proxy
          ? proxyCacheKey(host, proxy, out.proxy?.session)
          : iuamCacheKey(data.domain, undefined);
        if (key) {
          clearanceCache.set(key, {
            clearance: r.cf_clearance,
            user_agent: r.user_agent,
            cookies: r.cookies,
          });
        }
      }
      result = { code: 200, ...r, url: "https://cantarellasolver.me" };
      if (out.proxy) result.proxy = proxyInfo(out.proxy);
    } else if (data.mode === "turnstile") {
      const out = await runSolve(data.domain, proxy, resolved, admitted.deadline, (page, attemptDeadline) =>
        turnstile(
          { domain: data.domain, siteKey: data.siteKey, action: data.action, cdata: data.cdata } as any,
          page,
          { deadline: attemptDeadline },
        ),
      );
      result = { code: 200, token: out.result, url: "https://cantarellasolver.me" };
      if (out.proxy) result.proxy = proxyInfo(out.proxy);
    } else {
      // turnstile-page
      const out = await runSolve(data.domain, proxy, resolved, admitted.deadline, (page, attemptDeadline) =>
        turnstilePage({ domain: data.domain } as any, page, { deadline: attemptDeadline }),
      );
      const r = out.result;
      recordSolveMetrics(r);
      result = {
        code: 200,
        token: r.token,
        cf_clearance: r.cf_clearance,
        user_agent: r.user_agent,
        cookies: r.cookies,
        elapsed: r.elapsed,
        url: "https://cantarellasolver.me",
      };
      if (out.proxy) result.proxy = proxyInfo(out.proxy);
      if (r.timing) result.timing = r.timing;
      if (r.bytes) result.bytes = { total: r.bytes.total, by_host: r.bytes.byHost };
    }
    if (result.code === 200) successSolves++;
    else failedSolves++;
  } catch (err: any) {
    failedSolves++;
    result = {
      code: 500,
      message: err.message,
      url: "https://cantarellasolver.me",
    };
  } finally {
    admitted.release();
  }

  if (!result.elapsed) {
    result.elapsed = ((Date.now() - startTime) / 1000).toFixed(2) + "s";
  }
  res.status(result.code ?? 200).json(result);
});

app.use((_req: Request, res: Response) => {
  res.status(404).json({
    code: 404,
    message: "Not Found. Use POST /cloudflare",
    url: "https://cantarellasolver.me",
  });
});

let server: any = null;

export async function start(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    server = app.listen(config.port, () => {
      const addr = server.address();
      const actualPort =
        typeof addr === "object" && addr ? addr.port : config.port;
      console.log(
        `CANTARELLA Solver running on http://localhost:${actualPort}`,
      );
      resolve({
        port: actualPort,
        close: async () => {
          shuttingDown = true;
          limiter.close();
          try {
            server.close();
          } catch {}
          await drainPool();
          try {
            await closeProxyContexts();
          } catch {}
          if (browserClose) {
            try {
              await browserClose();
            } catch {}
          }
        },
      });
    });
  });
}

if (process.env.NODE_ENV !== "development") {
  start().then(async () => {
    try {
      await initBrowser();
      console.log("Browser initialized");
      // Warm one page so the first request does not pay the about:blank
      // page cost; the refill loop in getPage() maintains the rest.
      if (config.pagePoolSize > 0) {
        const first = await createFreshPage();
        pagePool.push(first);
        console.log(`Page pool warmed (${pagePool.length} page(s) ready)`);
      }
    } catch (err) {
      console.error(
        "Initial browser launch failed (will retry on first request):",
        err,
      );
    }
  });
}

export default app;
