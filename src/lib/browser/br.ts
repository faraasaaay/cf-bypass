import type { Browser, Page } from 'rebrowser-puppeteer-core';
import { createCursor, GhostCursor } from 'ghost-cursor';
import kill from 'tree-kill';

/**
 * Launch one shared Chromium (headed under Xvfb, as before) and connect over
 * CDP. Changes from the original:
 *
 *  - No per-page `turnstileSolver` poll loop. Every page used to run a 150 ms
 *    `while` loop scanning every `div` with `getBoundingClientRect` for the
 *    page's whole lifetime (until it closed), even in IUAM mode and after the
 *    token had already arrived. That burned CPU on every warm-pool page and,
 *    in IUAM mode, clicked random boxes on the target site. The endpoints now
 *    wait for the token themselves (see ends/turnstile.ts).
 *  - The `disconnected` listener is registered once, here, instead of inside
 *    `pageController` (which ran for the initial page *and* every `targetcreated`
 *    page, adding a listener per page over the browser's lifetime).
 *  - A failed launch tears down the Xvfb session and any chrome process it
 *    started, instead of leaking them.
 *  - `connect()` returns a handle with `close()` for clean shutdown.
 */

export interface PageWithCursor extends Page {
    realClick: GhostCursor['click'];
    realCursor: GhostCursor;
}

export interface ProxyOptions {
    host: string;
    port: number;
    username?: string;
    password?: string;
}

export interface Options {
    args?: string[];
    headless?: boolean | 'auto';
    customConfig?: import('chrome-launcher').Options;
    proxy?: ProxyOptions;
    connectOption?: import('rebrowser-puppeteer-core').ConnectOptions;
    disableXvfb?: boolean;
    plugins?: import('puppeteer-extra').PuppeteerExtraPlugin[];
    ignoreAllFlags?: boolean;
}

export interface ConnectResult {
    browser: Browser;
    page: PageWithCursor;
    /** Stop Xvfb and the browser this call started. Safe to call twice. */
    close: () => Promise<void>;
}

const PERF_FLAGS = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-ipc-flooding-protection',
    '--disable-hang-monitor',
    '--disable-prompt-on-repost',
    '--disable-sync',
    '--disable-translate',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--metrics-recording-only',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-popup-blocking',
    '--disable-gpu-sandbox',
    '--disable-breakpad',
    '--disable-frame-rate-limit',
];

/**
 * Features that must stay disabled. Chrome keeps only the LAST
 * `--disable-features` flag, so every list (ours + chrome-launcher's default +
 * the AutomationControlled flag the original code appended) is merged into one
 * value here rather than passed as separate flags.
 */
const DISABLE_FEATURES = [
    'IntensiveWakeUpThrottling',
    'OptimizeBackgroundScheduling',
    'AutomationControlled',
];

/**
 * Extra CPU flags for the headed-under-Xvfb browser (no GPU is present in the
 * container, so the GPU process otherwise software-composites on the CPU).
 * Regex matches the `--disable-features=` escape hatch: set
 * DISABLE_EXTRA_FLAGS=1 to get the original flag set back when debugging a
 * challenge that stops clearing.
 */
const EXTRA_CPU_FLAGS = [
    '--disable-gpu',
    '--disable-software-rasterizer',
];

// Headed Chrome still sends a few background requests to Google services even
// with --disable-background-networking; with a per-context proxy those go
// through the (paid) proxy. These are the ones a feature switch can stop
// (Playwright does the same). See microsoft/playwright#42910.
const EXTRA_DISABLE_FEATURES = [
    'AimEnabled',
    'NetworkTimeServiceQuerying',
    'OptimizationHints',
];

/** True when the extra CPU/network flags were turned off for debugging. */
function extraFlagsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.DISABLE_EXTRA_FLAGS === '1' || env.DISABLE_EXTRA_FLAGS === 'true';
}

/** Extract the feature names from a `--disable-features=a,b` flag, if any. */
function featureList(flags: string[]): string[] {
    const out: string[] = [];
    for (const f of flags) {
        if (f.startsWith('--disable-features=')) {
            for (const name of f.slice('--disable-features='.length).split(',')) {
                if (name.trim()) out.push(name.trim());
            }
        }
    }
    return out;
}

/** Drop every `--disable-features=…` flag from `flags`. */
function withoutDisableFeatures(flags: string[]): string[] {
    return flags.filter((f) => !f.startsWith('--disable-features='));
}

/** Attach the stealth bits to a page once, when it is created. */
async function attachStealth(page: Page): Promise<void> {
    try {
        const cdp = await page.createCDPSession();
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch { }

    await page.evaluateOnNewDocument(() => {
        Object.defineProperty(document, 'visibilityState', { get: () => 'visible' });
        Object.defineProperty(document, 'hidden', { get: () => false });
        document.addEventListener('visibilitychange', (e) => { e.stopImmediatePropagation(); }, true);
        window.addEventListener('blur', (e) => { e.stopImmediatePropagation(); }, true);
        window.addEventListener('focus', (e) => { e.stopImmediatePropagation(); }, true);
        Object.defineProperty(document, 'hasFocus', { value: () => true });
    }).catch(() => { });
}

/** Attach the ghost cursor to a page. */
export function attachCursor(page: Page): PageWithCursor {
    const cursor = createCursor(page);
    const p = page as PageWithCursor;
    p.realCursor = cursor;
    p.realClick = cursor.click;
    return p;
}

/** Close a page, never throwing: a page may already be gone. */
export async function closePage(page: Page | null | undefined): Promise<void> {
    if (!page) return;
    try {
        await page.close();
    } catch { }
}

export async function connect({
    args = [],
    headless = false,
    customConfig = {},
    proxy = {} as ProxyOptions,
    connectOption = {},
    disableXvfb = false,
    plugins = [],
    ignoreAllFlags = false,
}: Options = {}): Promise<ConnectResult> {
    const { launch, Launcher } = await import('chrome-launcher');

    let Xvfb: any = null;
    if (process.platform === 'linux' && disableXvfb === false) {
        try {
            Xvfb = (await import('xvfb')).default;
        } catch { }
    }

    let puppeteer: any = (await import('rebrowser-puppeteer-core')).default;

    let xvfbsession: any = null;
    if (headless === 'auto') headless = false;

    if (process.platform === 'linux' && disableXvfb === false && Xvfb) {
        try {
            xvfbsession = new Xvfb({
                silent: true,
                // A smaller framebuffer is enough for a headed challenge page
                // and costs less memory/CPU in Xvfb (the old 1920x1080x24 was
                // ~8 MB and more work for every frame).
                xvfb_args: ['-screen', '0', '1280x720x24', '-ac'],
            });
            xvfbsession.startSync();
        } catch (err: any) {
            console.log(
                'You are running on a Linux platform but do not have xvfb installed. The browser can be captured. Please install it with the following command\n\nsudo apt-get install xvfb\n\n' +
                err.message
            );
        }
    }

    let chromeFlags: string[];
    if (ignoreAllFlags === true) {
        chromeFlags = [
            ...args,
            ...(headless !== false ? [`--headless=${headless}`] : []),
            ...(proxy && proxy.host && proxy.port ? [`--proxy-server=${proxy.host}:${proxy.port}`] : []),
        ];
    } else {
        const flags: string[] = Launcher.defaultFlags();
        // One `--disable-features` switch: chrome-launcher's defaults, our list,
        // and the original AutomationControlled addition merged and deduped so
        // Chrome does not drop all but the last one.
        const off = extraFlagsDisabled();
        const extraFeatures = off ? [] : EXTRA_DISABLE_FEATURES;
        const merged = Array.from(new Set([...featureList(flags), ...DISABLE_FEATURES, ...extraFeatures]));
        const base = withoutDisableFeatures(flags).filter(
            (f: string) => !f.startsWith('--disable-component-update'),
        );
        chromeFlags = [
            ...base,
            ...args,
            ...PERF_FLAGS,
            ...(off ? [] : EXTRA_CPU_FLAGS),
            `--disable-features=${merged.join(',')}`,
            ...(headless !== false ? [`--headless=${headless}`] : []),
            ...(proxy && proxy.host && proxy.port ? [`--proxy-server=${proxy.host}:${proxy.port}`] : []),
        ];
    }

    let chrome: any = null;
    try {
        chrome = await launch({
            ignoreDefaultFlags: true,
            chromeFlags,
            ...customConfig,
        });

        if (plugins && plugins.length > 0) {
            const { addExtra } = await import('puppeteer-extra');
            puppeteer = addExtra(puppeteer);
            for (const item of plugins) {
                puppeteer.use(item);
            }
        }

        const browser: Browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${chrome.port}`,
            ...connectOption,
        });

        const [firstPage] = await browser.pages();
        const page = firstPage ?? (await browser.newPage());
        await attachStealth(page as Page);
        const pageWithCursor = attachCursor(page as Page);

        // One browser-level listener for this whole connection. `connect()` is
        // called once per browser lifecycle; a disconnected event tears the
        // Xvfb and the Chrome process this connection started down.
        let tornDown = false;
        const teardown = () => {
            if (tornDown) return;
            tornDown = true;
            if (xvfbsession) {
                try { xvfbsession.stopSync(); } catch { }
            }
            if (chrome) {
                try { chrome.kill(); } catch { }
            }
            if (chrome && chrome.pid) {
                try { kill(chrome.pid, 'SIGKILL', () => { }); } catch { }
            }
        };
        browser.on('disconnected', () => {
            teardown();
        });

        // Pages the site opens itself (popups, target=_blank) get the cursor
        // attached as well; nothing is polled on them.
        browser.on('targetcreated', async (target: any) => {
            try {
                if (target.type() === 'page') {
                    const newPage = await target.page();
                    if (newPage) {
                        await attachStealth(newPage);
                        attachCursor(newPage);
                    }
                }
            } catch { }
        });

        const close = async () => {
            try {
                if (browser.isConnected()) await browser.close();
            } catch { }
            teardown();
        };

        return { browser, page: pageWithCursor, close };
    } catch (err) {
        // Never leave a launched browser or Xvfb behind a failed connect.
        if (xvfbsession) {
            try { xvfbsession.stopSync(); } catch { }
        }
        if (chrome) {
            try { chrome.kill(); } catch { }
            if (chrome.pid) {
                try { kill(chrome.pid, 'SIGKILL', () => { }); } catch { }
            }
        }
        throw err;
    }
}
