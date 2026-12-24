// IUAM (interstitial "Just a moment…") solve: load the page, watch responses for
// a `cf_clearance` cookie on Cloudflare's challenge-platform endpoints, resolve
// with the clearance, cookies and User-Agent that earned it.
//
// Changes from the original:
//  - Both listeners are named and removed in `finally`, so a page that goes back
//    to the pool (or is closed and replaced) never keeps a stale endpoint's
//    closure (the old code left `page.on('response', …)` attached per solve and
//    called `removeAllListeners('request')` only, so response handlers stacked).
//  - The timeout honours the caller's whole-request deadline.
//  - The timeout timer is cleared on every exit path.
//  - Images/stylesheets/fonts/media are still aborted: IUAM's challenge does not
//    depend on page resources rendering, and this is the main bandwidth saving
//    on the heavy page behind the gate. (Turnstile mode does not block them —
//    see turnstile.ts.)

export interface CloudflareData {
    domain: string;
    proxy?: {
        username?: string;
        password?: string;
    };
}

export interface SolveOptions {
    /** Absolute ms (Date.now()) at which the caller's whole budget ends. */
    deadline?: number;
}

export interface IuamResult {
    cf_clearance: string;
    user_agent: string;
    cookies: unknown[];
    elapsed: string;
}

async function cloudflare(data: CloudflareData, page: any, opts: SolveOptions = {}): Promise<IuamResult> {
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

    let onResponse: ((response: any) => void) | null = null;
    let onRequest: ((request: any) => Promise<void>) | null = null;

    try {
        const result = await new Promise<IuamResult>((resolve, reject) => {
            let isResolved = false;
            let timer: ReturnType<typeof setTimeout> | null = null;

            const finish = (err: Error | null, value?: IuamResult) => {
                if (isResolved) return;
                isResolved = true;
                if (timer) clearTimeout(timer);
                if (err) reject(err);
                else resolve(value!);
            };

            timer = setTimeout(() => {
                finish(new Error(`Timeout: IUAM solve exceeded ${(timeout / 1000)}s`));
            }, timeout);

            onResponse = (response: any) => {
                try {
                    const url = response.url();
                    if (!url.includes('/cdn-cgi/challenge-platform/')) return;

                    const headers = response.headers();
                    const setCookie = headers['set-cookie'] || '';
                    const match = setCookie.match(/cf_clearance=([^;]+)/);
                    if (!match) return;

                    const cfClearance = match[1];
                    const reqHeaders = response.request().headers();
                    const userAgent = reqHeaders['user-agent'] || '';
                    // `page.cookies()` is async; read cookies without letting a
                    // slow CDP round-trip hold the response listener open.
                    page.cookies()
                        .then((cookies: unknown[]) => {
                            finish(null, {
                                cf_clearance: cfClearance,
                                user_agent: userAgent,
                                cookies: cookies || [],
                                elapsed: ((Date.now() - startTime) / 1000).toFixed(2) + 's',
                            });
                        })
                        .catch(() => {
                            finish(null, {
                                cf_clearance: cfClearance,
                                user_agent: userAgent,
                                cookies: [],
                                elapsed: ((Date.now() - startTime) / 1000).toFixed(2) + 's',
                            });
                        });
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
            page.setRequestInterception(true)
                .then(() => page.on('request', onRequest))
                .then(async () => {
                    // Block the heavy static classes in Chrome's network stack
                    // (never open a proxy tunnel for them) instead of pausing
                    // each one through the CDP interception handler.
                    try {
                        const cdp = typeof page._client === 'function' ? page._client() : await page.createCDPSession();
                        await cdp.send('Network.enable');
                        await cdp.send('Network.setBlockedURLs', {
                            urls: [
                                '*.png', '*.png?*', '*.jpg', '*.jpg?*', '*.jpeg', '*.jpeg?*', '*.gif', '*.gif?*',
                                '*.webp', '*.webp?*', '*.avif', '*.avif?*', '*.svg', '*.svg?*', '*.ico',
                                '*.woff', '*.woff?*', '*.woff2', '*.woff2?*', '*.ttf', '*.otf',
                                '*.mp4', '*.webm', '*.m3u8',
                            ],
                        });
                    } catch { }
                })
                .then(() => page.goto(data.domain, { waitUntil: 'domcontentloaded', timeout }))
                .catch((e: Error) => finish(e));
        });

        return result;
    } finally {
        if (onResponse) page.off('response', onResponse);
        if (onRequest) page.off('request', onRequest);
    }
}

export default cloudflare;
