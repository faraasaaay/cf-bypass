// Turnstile solve.
//
// The page is a synthetic host document that renders the widget for the given
// sitekey (the widget itself comes from challenges.cloudflare.com, served by
// the network, exactly as a site would load it). The solve waits for the
// widget's callback to place the token in `window.__cfToken`.
//
// Notes on resource use and correctness:
//  - No image/stylesheet/font/media blocking here. The original aborted them,
//    but Cloudflare's challenge checks that resources answer; blocking images
//    is a known turnstile-breaker, and a synthetic page has none to save.
//  - The request handler is a named function removed in `finally`, so a page
//    returned to the pool does not keep an endpoint's handler (or the previous
//    solve's `fakeServed` closure) alive.
//  - The timeout covers the whole solve. `deadline` (absolute ms, from the
//    caller's queue-aware budget) wins over the legacy `timeOut` global when
//    supplied, so a queued solve cannot outlive its HTTP request.

export interface TurnstileData {
    domain: string;
    siteKey: string;
    action?: string;
    cdata?: string;
    proxy?: {
        username?: string;
        password?: string;
    };
}

export interface SolveOptions {
    /** Absolute ms (Date.now()) at which the caller's whole budget ends. */
    deadline?: number;
}

/** clap-proof JS string literal for embedding a value in the synthetic page. */
function jsString(value: string): string {
    return JSON.stringify(value).replace(/</g, '\\u003c');
}

function hostOf(domain: string): string {
    try {
        return new URL(domain.startsWith('http') ? domain : `https://${domain}`).hostname;
    } catch {
        return domain.replace(/^https?:\/\//i, '').split('/')[0];
    }
}

function buildHostPage(siteKey: string, action?: string, cdata?: string): string {
    let renderOpts = `sitekey: ${jsString(siteKey)},
        callback: function(token) { window.__cfToken = token; }`;
    if (action) renderOpts += `, action: ${jsString(action)}`;
    if (cdata) renderOpts += `, cdata: ${jsString(cdata)}`;
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Verification</title></head><body>
<div class="turnstile"></div>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstileCallback" defer></script>
<script>
  window.onloadTurnstileCallback = function () {
    turnstile.render('.turnstile', {
        ${renderOpts}
    });
  };
</script>
</body></html>`;
}

async function turnstile(
    { domain, siteKey, action, cdata }: TurnstileData,
    page: any,
    opts: SolveOptions = {},
): Promise<string> {
    if (!domain) throw new Error('Missing domain/url parameter');
    if (!siteKey) throw new Error('Missing siteKey/sitekey parameter');

    const budgetMs = (global as any).timeOut || 30000;
    const remaining = opts.deadline !== undefined ? opts.deadline - Date.now() : budgetMs;
    const timeout = Math.max(1, Math.min(budgetMs, remaining));

    const htmlContent = buildHostPage(siteKey, action, cdata);
    const targetHost = hostOf(domain);

    let fakeServed = false;
    const onRequest = async (request: any) => {
        try {
            const reqUrl: string = request.url();
            const type: string = request.resourceType();
            let host = '';
            try { host = new URL(reqUrl).hostname; } catch { }

            if (!fakeServed && type === 'document' && (host === targetHost || host.endsWith(`.${targetHost}`))) {
                fakeServed = true;
                await request.respond({
                    status: 200,
                    contentType: 'text/html',
                    body: htmlContent,
                });
            } else if (
                host === 'challenges.cloudflare.com' ||
                reqUrl.includes('/cdn-cgi/challenge-platform/')
            ) {
                // Reports are telemetry the widget does not wait for; aborting
                // them keeps the request log short. Everything else the widget
                // needs (api.js, the challenge iframe, fo/pat/i/di/c) goes out.
                if (reqUrl.includes('challenges.cloudflare.com/reports/')) {
                    await request.abort();
                } else {
                    await request.continue();
                }
            } else {
                await request.abort();
            }
        } catch { }
    };

    await page.setRequestInterception(true);
    page.on('request', onRequest);

    try {
        await page.goto(domain, { waitUntil: 'domcontentloaded', timeout });

        const token = await page.waitForFunction(
            () => (window as any).__cfToken || null,
            { timeout, polling: 25 },
        ).then((handle: any) => handle.jsonValue());

        if (!token || token.length < 10) {
            throw new Error('Failed to extract turnstile token');
        }
        return token;
    } finally {
        page.off('request', onRequest);
    }
}

export default turnstile;
