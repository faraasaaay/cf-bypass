// Turnstile challenge-page solve (`mode: "turnstile-page"`).
//
// Some sites (e.g. a Cloudflare "challenge page" served as the page itself,
// like https://example/challenge) render the Turnstile widget on THEIR page,
// in a Cloudflare challenge context. For those, the synthetic page used by
// `mode: "turnstile"` is rejected by the widget with error 600010: the
// sitekey is bound to that page's challenge context (jsd bootstrap,
// challenge-platform state), so the widget cannot mint a token there.
//
// This mode loads the REAL page (like IUAM does) and captures the token the
// page's own widget produces:
//   - input[name="cf-turnstile-response"].value (the widget fills it), and
//   - the `{type: "turnstile-token", token}` message the page posts to its
//     parent (window.parent.postMessage — on a challenge page that is the
//     same window).
// It also watches for a cf_clearance cookie, which challenge pages set when
// they clear, and returns it alongside the token.
//
// Important: Turnstile on these pages fails with 600010 under headless Chrome
// too (observed with plain puppeteer too), so this mode needs a HEADED browser
// (the production default under Xvfb). In headless/test environments it will
// time out; that is the target's anti-automation behaviour, not a bug here.
//
// Listeners are named and removed in `finally`; the timeout honours the
// caller's whole-request deadline. Images/stylesheets/fonts/media and foreign
// hosts are aborted (as in IUAM): the widget does not need them and the page
// behind the gate can be heavy.

import { attachByteCounter } from '../metrics';

export interface TurnstilePageData {
    domain: string;
    siteKey?: string;
    proxy?: {
        username?: string;
        password?: string;
    };
}

export interface SolveOptions {
    /** Absolute ms (Date.now()) at which the caller's whole budget ends. */
    deadline?: number;
}

export interface TurnstilePageResult {
    token: string;
    cf_clearance: string | null;
    user_agent: string;
    cookies: unknown[];
    elapsed: string;
    /** Wire bytes seen by this solve (CDP encodedDataLength), by host. */
    bytes?: import('../metrics').ByteCounts;
    /** Timing breakdown in ms: goto, then token wait. */
    timing?: { goto_ms: number; token_ms: number };
}

async function turnstilePage(data: TurnstilePageData, page: any, opts: SolveOptions = {}): Promise<TurnstilePageResult> {
    if (!data.domain) throw new Error('Missing domain/url parameter');

    const startTime = Date.now();
    const timing = { goto_ms: 0, token_ms: 0 };
    const budgetMs = (global as any).timeOut || 60000;
    const remaining = opts.deadline !== undefined ? opts.deadline - Date.now() : budgetMs;
    const timeout = Math.max(1, Math.min(budgetMs, remaining));

    let targetHost = '';
    try {
        targetHost = new URL(/^https?:/i.test(data.domain) ? data.domain : `https://${data.domain}`).hostname;
    } catch {
        targetHost = data.domain.replace(/^https?:\/\//i, '').split('/')[0];
    }

    let onRequest: ((request: any) => Promise<void>) | null = null;
    let onResponse: ((response: any) => void) | null = null;
    let initScriptId: string | null = null;
    let bytes: ReturnType<typeof attachByteCounter> | null = null;

    let clearance: string | null = null;
    let userAgent = '';

    try {
        // Capture hook, installed before the page's own scripts run. It only
        // listens for the page's own `turnstile-token` message and stores it
        // on `window`. Nothing polls the DOM from inside the page: an in-page
        // setInterval reading the widget's input distracted the widget and
        // the token never arrived (observed on this target).
        //
        // `__ptTokReady` is a plain flag so the Node side can wait with
        // `waitForFunction` (100 ms polling inside the renderer) and return the
        // instant the token lands, instead of an external evaluate every 2 s
        // that adds up to that much latency to every solve.
        //
        // The returned script id is removed in `finally`: a pooled page must
        // not accumulate one init script per past solve (each new navigation
        // would run all of them again).
        initScriptId = await page.evaluateOnNewDocument(() => {
            const w = window as any;
            w.__ptTokMsg = '';
            w.__ptTokReady = false;
            w.__ptTokErr = '';
            window.addEventListener('message', (e: any) => {
                try {
                    if (!e.data) return;
                    if (e.data.type === 'turnstile-token' && typeof e.data.token === 'string' && e.data.token) {
                        w.__ptTokMsg = e.data.token;
                        w.__ptTokReady = true;
                    } else if (e.data.type === 'turnstile-error' && e.data.error !== undefined) {
                        // The page's own error callback: the widget reported a
                        // failure code (e.g. 600010 = bot/risk rejected on this
                        // exit). Record it so the wait can fail fast instead of
                        // spinning until the deadline on a dead exit.
                        w.__ptTokErr = String(e.data.error);
                    }
                } catch { }
            }, true);
        });

        onResponse = (response: any) => {
            try {
                const url = response.url();
                if (!url.includes('/cdn-cgi/challenge-platform/')) return;
                const headers = response.headers();
                const setCookie = headers['set-cookie'] || '';
                const match = setCookie.match(/cf_clearance=([^;]+)/);
                if (match) clearance = match[1];
                const reqHeaders = response.request().headers();
                if (reqHeaders['user-agent']) userAgent = reqHeaders['user-agent'];
            } catch { }
        };

        onRequest = async (request: any) => {
            try {
                const reqUrl: string = request.url();
                const type: string = request.resourceType();
                let host = '';
                try { host = new URL(reqUrl).hostname; } catch { }

                if (type === 'image' || type === 'stylesheet' || type === 'font' || type === 'media') {
                    await request.abort();
                } else if (host === 'brunhild.challenges.cloudflare.com') {
                    // Alternate CF challenge edge. Observed on the real target:
                    // attempts to it cost a proxy tunnel and return 0 bytes /
                    // NO_HOST_CONNECTION — the widget completes without it.
                    await request.abort();
                } else if (
                    host === targetHost ||
                    host.endsWith(`.${targetHost}`) ||
                    host === 'challenges.cloudflare.com' ||
                    reqUrl.includes('/cdn-cgi/challenge-platform/')
                ) {
                    await request.continue();
                } else {
                    await request.abort();
                }
            } catch { }
        };

        page.on('response', onResponse);
        await page.setRequestInterception(true);
        page.on('request', onRequest);
        // Block the static heavy/irrelevant resource classes in Chrome's network
        // stack (before any proxy tunnel opens) instead of pausing each one
        // through the CDP interception handler above: fewer round-trips, and
        // nothing of these types is needed by the challenge page.
        try {
            // Use the page's own CDP connection (the one Puppeteer uses for
            // interception), so the blocklist applies to this target.
            const cdp = typeof page._client === 'function' ? page._client() : await page.createCDPSession();
            await cdp.send('Network.enable');
            await cdp.send('Network.setBlockedURLs', {
                urls: [
                    '*.png', '*.png?*', '*.jpg', '*.jpg?*', '*.jpeg', '*.jpeg?*', '*.gif', '*.gif?*',
                    '*.webp', '*.webp?*', '*.avif', '*.avif?*', '*.svg', '*.svg?*', '*.ico',
                    '*.woff', '*.woff?*', '*.woff2', '*.woff2?*', '*.ttf', '*.otf',
                    '*.mp4', '*.webm', '*.m3u8',
                    '*brunhild.challenges.cloudflare.com*',
                ],
            });
        } catch { }
        bytes = attachByteCounter(page);
        const gotoStart = Date.now();
        await page.goto(data.domain, { waitUntil: 'domcontentloaded', timeout });
        timing.goto_ms = Date.now() - gotoStart;

        // Wait for the widget's token. Two capture points: the page's own
        // `turnstile-token` message (stored by the init hook) and the hidden
        // `cf-turnstile-response` input the widget fills.
        //
        // `waitForFunction` polls inside the renderer (100 ms) and resolves the
        // moment either shows up — no CDP round-trip per poll and no up-to-2s
        // dead time at the end of a solve. Each wait is bounded to ~1 s and
        // falls back to a single `evaluate`, so a page that navigates itself
        // after load (observed: a Next.js page reloads once) destroys one wait
        // but the next iteration just re-arms on the new document. The read is
        // passive (it never touches the widget), so the short poll is safe.
        const deadline = startTime + timeout;
        const tokenStart = Date.now();
        // 600010 and the 300* family are Cloudflare's "bot behavior detected"
        // codes: the exit is rejected for this challenge. Wait for a new exit
        // instead of spending the rest of the budget on it.
        const fatalError = (code: string): boolean => {
            const c = String(code || '').trim();
            return c === '600010' || /^300/.test(c);
        };
        const readToken = () => {
            const w = window as any;
            const i = document.querySelector('input[name="cf-turnstile-response"]') as HTMLInputElement | null;
            const v = (i && i.value) || w.__ptTokMsg || '';
            return v && v.length >= 10 ? v : null;
        };
        const readError = () => {
            const w = window as any;
            return w.__ptTokErr ? String(w.__ptTokErr) : '';
        };
        let token = '';
        let widgetError = '';
        while (Date.now() < deadline && !token) {
            try {
                const handle = await page.waitForFunction(readToken, {
                    timeout: Math.min(1000, Math.max(1, deadline - Date.now())),
                    polling: 100,
                });
                token = (await handle.jsonValue()) || '';
                if (token) break;
            } catch {
                // (bounded 1 s) no token yet or the document changed under us
            }
            try {
                const v = await page.evaluate(readToken);
                if (v) token = String(v);
            } catch {
                // navigation in progress: retry shortly
            }
            if (!token) {
                try {
                    const err = await page.evaluate(readError);
                    if (err && fatalError(err)) widgetError = err;
                } catch { }
            }
            if (widgetError) break;
            if (!token) await new Promise((r) => setTimeout(r, 50));
        }
        timing.token_ms = Date.now() - tokenStart;
        if (widgetError) {
            throw new Error(`Turnstile error ${widgetError} (widget rejected this exit)`);
        }
        if (!token) throw new Error(`Timeout: turnstile-page solve exceeded ${(timeout / 1000)}s`);

        const cookies: unknown[] = await page.cookies().catch(() => []);
        return {
            token,
            cf_clearance: clearance,
            user_agent: userAgent,
            cookies: cookies || [],
            elapsed: ((Date.now() - startTime) / 1000).toFixed(2) + 's',
            bytes: bytes ? bytes.snapshot() : undefined,
            timing,
        };
    } finally {
        if (onRequest) page.off('request', onRequest);
        if (onResponse) page.off('response', onResponse);
        if (bytes) bytes.stop();
        if (initScriptId) {
            await page.removeScriptToEvaluateOnNewDocument?.(initScriptId).catch(() => { });
        }
    }
}

export default turnstilePage;
