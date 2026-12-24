// Proxy support for the solver: validate/normalise caller proxies, build
// sticky-session usernames for the DataImpulse rotating residential pool, and
// run a solve inside a per-request browser context that routes through the
// proxy.
//
// Why a browser context and not `--proxy-server` at launch:
//   - The shared Chrome has no proxy flag; the data center exit is the default
//     path for unsolved requests. Chrome cannot carry proxy credentials in the
//     --proxy-server flag, and Default's proxy auth is a single global
//     callback, so two concurrent solves on different proxies would fight.
//   - `browser.createBrowserContext({ proxyServer })` sets the proxy per
//     context (CDP Target.createBrowserContext) and `page.authenticate` sets
//     that page's credentials before the first navigation; the context's
//     cookie jar is also isolated, so a clearance earned for one exit IP is
//     never reused for another.
//
// Why sticky sessions:
//   - Cloudflare binds cf_clearance to the visitor (exit IP, UA, TLS) and a
//     solve opens many connections over a few seconds. On DataImpulse's
//     rotating gateway (port 823) each new connection is a new exit IP unless
//     the username carries `sessid.<id>`; that id keeps one IP (up to the
//     `sessttl` minutes) across the whole solve and lets the clearance cache be
//     reused for the same id. A failed solve rotates to a fresh id.
//   - DataImpulse username format: LOGIN__key1.value;key2.value (e.g.
//     LOGIN__cr.us;sessid.abc;sessttl.15), with `__` only when parameters are
//     appended. We parse any existing parameters, replace/append sessid and
//     sessttl, and preserve the caller's own parameters.

import { createHash, randomBytes } from 'node:crypto';

export interface ProxyConfig {
    host: string;
    port: number;
    username?: string;
    password?: string;
    /** Proxy scheme; only http is supported (Chrome cannot authenticate SOCKS). */
    scheme?: 'http' | 'https';
    /** DataImpulse country code(s), e.g. "us" or "de,au" (sent as cr.<value>). */
    country?: string;
    /** DataImpulse anonymity flag (anon=1 asks for anonymous nodes). */
    anonymous?: boolean;
    /** Sticky session id; generated when absent and sticky is on. */
    session?: string;
    /** Sticky TTL in minutes; sent as sessttl. */
    sessionTtlMin?: number;
    /** Explicitly rotate: ignore any reused session and mint a fresh id. */
    rotate?: boolean;
}

export interface ProxySession {
    /** Normalised proxy without the session-affecting fields. */
    config: ProxyConfig;
    /** Session id used for this solve (undefined when no sticky session). */
    session?: string;
    /** Username to authenticate with (has DataImpulse parameters appended). */
    username: string;
    password: string;
    /** host:port for createBrowserContext proxyServer. */
    server: string;
}

export class ProxyError extends Error {
    readonly status: number;
    constructor(message: string, status = 400) {
        super(message);
        this.name = 'ProxyError';
        this.status = status;
    }
}

const HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/**
 * Validate and normalise a caller-supplied proxy object.
 *
 * DataImpulse customers often paste the gateway detail only (host/port plus
 * the login); country/anonymous/session are optional extras. Unknown fields
 * are ignored so a request carrying the provider's whole settings object does
 * not fail validation.
 */
export function parseProxy(raw: unknown): ProxyConfig | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ProxyError('proxy must be an object with host, port and optional username/password');
    }
    const p = raw as Record<string, unknown>;

    let host = typeof p.host === 'string' ? p.host.trim() : '';
    let port = Number(p.port);
    let scheme = typeof p.scheme === 'string' ? p.scheme.toLowerCase() : 'http';
    let username = p.username !== undefined ? String(p.username) : undefined;
    let password = p.password !== undefined ? String(p.password) : undefined;

    // Allow a URL string in `host`: "http://user:pass@host:port".
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
        try {
            const u = new URL(host);
            scheme = u.protocol.replace(/:$/, '').toLowerCase();
            host = u.hostname;
            if (u.port) port = Number(u.port);
            if (u.username) username = decodeURIComponent(u.username);
            if (u.password) password = decodeURIComponent(u.password);
        } catch {
            throw new ProxyError('proxy.host looks like a URL but is not a valid URL');
        }
    }

    if (!host) throw new ProxyError('proxy.host is required');
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new ProxyError('proxy.port must be a port number (1-65535)');
    }
    if (!HOST_RE.test(host)) throw new ProxyError('proxy.host is not a valid hostname or IP address');
    if (scheme === 'socks5' || scheme === 'socks5h' || scheme === 'socks4' || scheme === 'socks') {
        throw new ProxyError('SOCKS proxies are not supported: Chrome cannot send proxy credentials over SOCKS; use the provider\'s HTTP port (DataImpulse: 823)');
    }
    if (scheme !== 'http' && scheme !== 'https') {
        throw new ProxyError(`unsupported proxy scheme "${scheme}": use http or https`);
    }

    const country = typeof p.country === 'string' && p.country.trim() ? p.country.trim() : undefined;
    const session = typeof p.session === 'string' && p.session.trim() ? p.session.trim() : undefined;
    const anonymous = p.anonymous === true || p.anonymous === 1 || p.anonymous === '1' || p.anonymous === 'true';
    const ttl = Number(p.sessionTtlMin ?? p.ttl ?? p.ttlMin);
    const sessionTtlMin = Number.isFinite(ttl) && ttl > 0 ? Math.min(120, Math.round(ttl)) : undefined;
    const rotate = p.rotate === true || p.rotate === 1 || p.rotate === '1' || p.rotate === 'true';

    return {
        host,
        port,
        username,
        password,
        scheme: scheme as 'http' | 'https',
        country,
        anonymous: anonymous || undefined,
        session,
        sessionTtlMin,
        rotate: rotate || undefined,
    };
}

/** True when a proxy can authenticate (DataImpulse and most residential pools). */
export function hasAuth(p: ProxyConfig): boolean {
    return typeof p.username === 'string' && p.username.length > 0;
}

/**
 * Split a DataImpulse-style username into `base` and its trailing `__...`
 * parameters (a list of `key.value` items separated by `;`). A username with
 * no `__` is a bare login and gets no parameters yet.
 */
export function splitUsername(user: string): { base: string; params: Array<[string, string]> } {
    const i = user.indexOf('__');
    if (i < 0) return { base: user, params: [] };
    const base = user.slice(0, i);
    const rest = user.slice(i + 2);
    const params: Array<[string, string]> = [];
    for (const part of rest.split(';')) {
        const t = part.trim();
        if (!t) continue;
        const j = t.indexOf('.');
        if (j < 0) continue;
        params.push([t.slice(0, j).trim(), t.slice(j + 1).trim()]);
    }
    return { base, params };
}

/** Render `base__k1.v1;k2.v2` (or just `base` when params are empty). */
export function joinUsername(base: string, params: Array<[string, string]>): string {
    if (params.length === 0) return base;
    return `${base}__${params.map(([k, v]) => `${k}.${v}`).join(';')}`;
}

function setParam(params: Array<[string, string]>, key: string, value: string): void {
    const at = params.findIndex(([k]) => k.toLowerCase() === key.toLowerCase());
    if (at >= 0) params[at] = [key, value];
    else params.push([key, value]);
}

/** True when the username already pins a session (sessid) or the caller set one. */
export function hasSessionParam(p: ProxyConfig): boolean {
    if (p.session) return true;
    if (!p.username) return false;
    const { params } = splitUsername(p.username);
    return params.some(([k]) => k.toLowerCase() === 'sessid');
}

/** Short, stable, opaque session id: 16 hex chars from random bytes. */
export function newSessionId(): string {
    return 'b' + randomBytes(6).toString('hex');
}

/**
 * Deterministic sticky id for a host+proxy base: the same login and target
 * host reuse one exit IP for the cache TTL instead of rotating every solve.
 * Only used when the caller did not pin a session.
 */
export function hostSessionId(host: string, usernameBase: string, ttlMin: number): string {
    const digest = createHash('sha1').update(`${host}|${usernameBase}|${ttlMin}`).digest('hex');
    return 'h' + digest.slice(0, 11);
}

/**
 * Build the authentication identity for one solve.
 *
 * - If the caller's username already has `sessid` (or `proxy.session`), it is
 *   kept verbatim; this is how a caller pins one exit IP across solves.
 * - Otherwise, when `sticky` is on and a host is supplied, a deterministic
 *   host+login id is used so the same host keeps the same exit IP and the
 *   clearance cache can serve repeats. `rotate: true` mints a fresh id.
 * - `sessttl` is appended as `ttlMin` minutes (DataImpulse's unit).
 * - `country` / `anonymous` are added as `cr.<value>` / `anon.1` when set and
 *   not already present in the username.
 */
export function buildProxySession(
    proxy: ProxyConfig,
    opts: { host?: string; sticky?: boolean; ttlMin?: number; rotate?: boolean } = {},
): ProxySession {
    const p: ProxyConfig = { ...proxy };
    const server = p.scheme === 'https' ? `https://${p.host}:${p.port}` : `http://${p.host}:${p.port}`;

    if (!p.username) {
        return { config: p, username: '', password: p.password || '', server };
    }

    const { base, params } = splitUsername(p.username);
    const ttlMin = Math.max(1, Math.min(120, opts.ttlMin ?? p.sessionTtlMin ?? 15));
    const wantsSticky = opts.sticky !== false;
    const rotate = opts.rotate ?? p.rotate ?? false;

    let session: string | undefined;
    const existing = params.find(([k]) => k.toLowerCase() === 'sessid');
    if (p.session) {
        session = p.session;
    } else if (existing && !rotate) {
        session = existing[1];
    } else if (wantsSticky) {
        session = opts.host && !rotate ? hostSessionId(opts.host, base, ttlMin) : newSessionId();
    }

    // A caller who wants rotation without a session id: strip any sessid.
    if (session) setParam(params, 'sessid', session);
    else if (existing && rotate) {
        const at = params.findIndex(([k]) => k.toLowerCase() === 'sessid');
        if (at >= 0) params.splice(at, 1);
    }

    if (session) setParam(params, 'sessttl', String(ttlMin));
    if (p.country) setParam(params, 'cr', p.country);
    if (p.anonymous) setParam(params, 'anon', '1');

    return { config: p, session, username: joinUsername(base, params), password: p.password || '', server };
}

/**
 * Identity for the clearance cache: the host plus the exit-IP identity of the
 * solve (proxy host:port and session id, or the caller's pinned session in
 * their username). Different exit IPs never share a cached clearance.
 */
export function proxyCacheKey(host: string, p: ProxyConfig, session: string | undefined): string {
    const base = `${host}|${p.host}:${p.port}`;
    if (session) return `${base}|sid:${session}`;
    if (p.username) return `${base}|user:${createHash('sha1').update(p.username).digest('hex').slice(0, 12)}`;
    return `${base}|`;
}

/** Small helpers so /stats and tests do not need to know the DataImpulse grammar. */
export const _internals = { splitUsername, joinUsername, hostSessionId };

/**
 * Contexts are reused per (proxy server, login) so every solve through the
 * same proxy login shares one warm network context: the HTTP cache stays warm
 * (Cloudflare's turnstile bootstrap is ~350 KB-1.5 MB on a cold context), the
 * keep-alive tunnels to challenges.cloudflare.com are reused (no 407
 * round-trip per solve), and there is no fresh-context startup (a few Google
 * background CONNECTs per context — headed Chrome makes them even with
 * --disable-background-networking).
 *
 * Sharing across sessions of the same login is safe: the clearance/token the
 * API returns is read from the response, not from the jar; a stale
 * cf_clearance for a different exit IP is simply re-challenged by Cloudflare.
 * Different logins get their own context (credentials are per context in
 * Chromium). Closed contexts are dropped and re-created; the map is bounded
 * and idle entries are evicted.
 */
interface PooledContext {
    context: any;
    lastUsed: number;
}
const proxyContexts = new Map<string, PooledContext>();
const MAX_PROXY_CONTEXTS = 8;
let proxyContextsSweeper: ReturnType<typeof setInterval> | null = null;

function contextKey(session: ProxySession): string {
    // The login WITHOUT its sessid/sessttl/cr/anon parameters: one context per
    // server + login so sessions share the warm HTTP cache and tunnels.
    const base = session.config.username ? splitUsername(session.config.username).base : '';
    return `${session.server}|${base}`;
}

/** Close contexts idle for longer than `idleMs`, and keep the map bounded. */
export async function sweepProxyContexts(idleMs: number, keepKey?: string): Promise<void> {
    const now = Date.now();
    const victims: string[] = [];
    for (const [key, entry] of proxyContexts) {
        if (key === keepKey) continue;
        if (idleMs > 0 && now - entry.lastUsed > idleMs) victims.push(key);
    }
    while (proxyContexts.size - victims.length > MAX_PROXY_CONTEXTS) {
        // oldest first
        let oldestKey: string | null = null;
        let oldest = Infinity;
        for (const [key, entry] of proxyContexts) {
            if (key === keepKey || victims.includes(key)) continue;
            if (entry.lastUsed < oldest) { oldest = entry.lastUsed; oldestKey = key; }
        }
        if (!oldestKey) break;
        victims.push(oldestKey);
    }
    for (const key of victims) {
        const entry = proxyContexts.get(key);
        proxyContexts.delete(key);
        try { await entry?.context.close(); } catch { }
    }
}

/** Close every pooled proxy context (shutdown). */
export async function closeProxyContexts(): Promise<void> {
    if (proxyContextsSweeper) { clearInterval(proxyContextsSweeper); proxyContextsSweeper = null; }
    const entries = [...proxyContexts.values()];
    proxyContexts.clear();
    await Promise.all(entries.map((e) => e.context.close().catch(() => { })));
}

/** Test hook: forget pooled contexts without closing (caller closed the browser). */
export function _resetProxyContexts(): void {
    proxyContexts.clear();
}

/** How many proxy browser contexts are currently pooled (for /stats). */
export function proxyContextCount(): number {
    return proxyContexts.size;
}

/**
 * Run `fn(page)` inside a per-request/per-session browser context that routes
 * through the proxy, with proxy auth set up before the first navigation.
 *
 * `page.authenticate()` is what makes the context proxy work: Puppeteer turns
 * it into a CDP `Fetch.enable { handleAuthRequests: true }` plus
 * `continueWithAuth` for the `Fetch.authRequired` (source "Proxy") a 407
 * produces. Verified locally against an auth-requiring mock proxy: without it
 * the proxy sees CONNECT without Proxy-Authorization and the page fails with
 * ERR_INVALID_AUTH_CREDENTIALS. Do NOT add a second CDP Fetch handler:
 * Puppeteer already owns Fetch on the page's client; a duplicate racing its
 * own continueWithAuth fails with "Invalid state for continueInterceptedRequest".
 *
 * The page is closed after `fn`, the context is kept for the next solve of
 * this session (see `proxyContexts`). Cookie isolation still holds: one
 * context per (proxy, session) means one exit-IP identity per cookie jar.
 */
export async function withProxyContext<T>(
    browser: any,
    session: ProxySession,
    fn: (page: any) => Promise<T>,
    opts: { idleMs?: number; reuse?: boolean } = {},
): Promise<T> {
    if (typeof browser.createBrowserContext !== 'function') {
        const page = await browser.newPage();
        try {
            if (hasAuth(session.config)) {
                await page.authenticate({ username: session.username, password: session.password });
            }
            return await fn(page);
        } finally {
            try { await page.close(); } catch { }
        }
    }

    const reuse = opts.reuse !== false;
    const key = contextKey(session);
    let context: any = null;
    let reused = false;
    if (reuse) {
        const pooled = proxyContexts.get(key);
        if (pooled) {
            try {
                // A closed context throws here; drop it and create fresh.
                context = pooled.context;
                // `browserContexts()` includes it while alive.
                const alive = typeof browser.browserContexts === 'function'
                    ? browser.browserContexts().includes(context)
                    : true;
                if (alive) { reused = true; pooled.lastUsed = Date.now(); }
                else { proxyContexts.delete(key); context = null; }
            } catch {
                proxyContexts.delete(key);
                context = null;
            }
        }
    }
    if (!context) {
        context = await browser.createBrowserContext({ proxyServer: session.server });
        if (reuse) proxyContexts.set(key, { context, lastUsed: Date.now() });
    }

    const page = await context.newPage();
    try {
        if (hasAuth(session.config)) {
            // Before any navigation: a page that reaches the proxy first gets a
            // 407 with no credentials attached and fails as
            // ERR_TUNNEL_CONNECTION_FAILED. Cheap when reused (Puppeteer's
            // Fetch.enable is idempotent for the same credentials).
            await page.authenticate({ username: session.username, password: session.password });
            if (process.env.DEBUG_PROXY) {
                console.log(`[proxy] ${reused ? 'reused' : 'new'} context for ${session.server} ${session.username}`);
            }
        }
        return await fn(page);
    } finally {
        try { await page.close(); } catch { }
        const entry = proxyContexts.get(key);
        if (entry && entry.context === context) entry.lastUsed = Date.now();
        // Keep the map bounded + evict idle contexts on the next few runs.
        sweepProxyContexts(opts.idleMs ?? 120_000, reuse ? key : undefined).catch(() => { });
    }
}
