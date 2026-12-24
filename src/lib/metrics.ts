// Per-solve byte accounting over the wire, straight from Chrome's network
// stack (CDP Network.loadingFinished -> encodedDataLength, i.e. compressed
// bytes actually transferred). Used to see which hosts cost proxy traffic
// (the residential proxy bills by byte), the same way a provider dashboard
// breaks it down.
//
// It piggybacks on the page's existing CDP connection (Puppeteer already has
// Network.enable on it); nothing here changes the request flow.

export interface ByteCounts {
    total: number;
    byHost: Record<string, { bytes: number; requests: number }>;
}

export interface ByteCounter {
    stop: () => void;
    snapshot: () => ByteCounts;
}

function hostOf(url: string): string {
    try { return new URL(url).hostname; } catch { return 'unknown'; }
}

/**
 * Attach a byte counter to a page. Call `stop()` in `finally` — the listeners
 * must not stay on a pooled page.
 */
export function attachByteCounter(page: any): ByteCounter {
    let client: any = null;
    try { client = typeof page._client === 'function' ? page._client() : page._client; } catch { }
    if (!client || typeof client.on !== 'function') {
        const empty: ByteCounts = { total: 0, byHost: {} };
        return { stop: () => { }, snapshot: () => empty };
    }

    const urlByRequest = new Map<string, string>();
    const byHost: Record<string, { bytes: number; requests: number }> = {};
    let total = 0;

    const onWillBeSent = (ev: any) => {
        try { if (ev?.requestId && ev?.request?.url) urlByRequest.set(ev.requestId, ev.request.url); } catch { }
    };
    const onLoadingFinished = (ev: any) => {
        try {
            const len = Number(ev?.encodedDataLength || 0);
            if (!len) return;
            const url = urlByRequest.get(ev.requestId) || '';
            const host = url ? hostOf(url) : 'unknown';
            const e = byHost[host] || (byHost[host] = { bytes: 0, requests: 0 });
            e.bytes += len;
            e.requests++;
            total += len;
        } catch { }
    };

    client.on('Network.requestWillBeSent', onWillBeSent);
    client.on('Network.loadingFinished', onLoadingFinished);

    return {
        stop: () => {
            try { client.off?.('Network.requestWillBeSent', onWillBeSent); } catch { }
            try { client.off?.('Network.loadingFinished', onLoadingFinished); } catch { }
        },
        snapshot: () => ({ total, byHost: { ...byHost } }),
    };
}
