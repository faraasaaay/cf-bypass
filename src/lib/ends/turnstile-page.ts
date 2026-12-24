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
}

async function turnstilePage(data: TurnstilePageData, page: any, opts: SolveOptions = {}): Promise<TurnstilePageResult> {
    if (!data.domain) throw new Error('Missing domain/url parameter');

    const startTime = Date.now();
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

    let clearance: string | null = null;
    let userAgent = '';

    try {
        // Capture hook, installed before the page's own scripts run. It only
        // listens for the page's own `turnstile-token` message and stores it
        // on `window`. Nothing polls the DOM from inside the page: an in-page
        // setInterval reading the widget's input distracted the widget and
        // the token never arrived (observed on this target); polling from
        // outside at a slow pace does not.
        //
        // The returned script id is removed in `finally`: a pooled page must
        // not accumulate one init script per past solve (each new navigation
        // would run all of them again).
        initScriptId = await page.evaluateOnNewDocument(() => {
            const w = window as any;
            w.__ptTokMsg = '';
            window.addEventListener('message', (e: any) => {
                try {
                    if (e.data && e.data.type === 'turnstile-token' && typeof e.data.token === 'string' && e.data.token) {
                        w.__ptTokMsg = e.data.token;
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
        await page.goto(data.domain, { waitUntil: 'domcontentloaded', timeout });

        // Wait for the widget's token. Two capture points: the page's own
        // `turnstile-token` message (stored by the init hook) and the hidden
        // `cf-turnstile-response` input the widget fills.
        //
        // Read at a 2 s cadence from Node rather than an in-page interval:
        // tight polling (or an in-page DOM poll) kept the widget from
        // completing on this target, and a 2 s external read does not (token
        // arrives in ~2-4 s headed). Each read is a single evaluate, so a
        // solve that never completes costs one round-trip every 2 s instead of
        // a tight loop.
        const deadline = Date.now() + timeout;
        let token = '';
        while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, Math.min(2000, Math.max(0, deadline - Date.now()))));
            let v: { input: string; message: string } = { input: '', message: '' };
            try {
                v = await page.evaluate(() => {
                    const w = window as any;
                    const i = document.querySelector('input[name="cf-turnstile-response"]') as HTMLInputElement | null;
                    return {
                        input: (i && i.value) || w.__ptTokInput || '',
                        message: w.__ptTokMsg || '',
                    };
                });
            } catch { }
            token = (v && (v.input || v.message)) || '';
            if (token && token.length >= 10) break;
            token = '';
        }
        if (!token) throw new Error(`Timeout: turnstile-page solve exceeded ${(timeout / 1000)}s`);

        const cookies: unknown[] = await page.cookies().catch(() => []);
        return {
            token,
            cf_clearance: clearance,
            user_agent: userAgent,
            cookies: cookies || [],
            elapsed: ((Date.now() - startTime) / 1000).toFixed(2) + 's',
        };
    } finally {
        if (onRequest) page.off('request', onRequest);
        if (onResponse) page.off('response', onResponse);
        if (initScriptId) {
            await page.removeScriptToEvaluateOnNewDocument?.(initScriptId).catch(() => { });
        }
    }
}

export default turnstilePage;
