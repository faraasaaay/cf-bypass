// Local integration test for proxy routing with a real Chrome:
//   1. start the mock proxy (auth required, accepts DataImpulse-decorated usernames)
//   2. start the solver against a local port with a browser
//   3. solve the always-pass Turnstile key WITHOUT a proxy (data center path)
//   4. solve the same key THROUGH the mock proxy -> verify the proxy saw the
//      CONNECT with auth=ok and the token was produced, and the session id is
//      echoed in the response
//   5. wrong password -> must fail (proves auth is actually enforced)
//   6. if PROXY_HOST/PROXY_PORT/PROXY_USER/PROXY_PASS are set: solve the real
//      challenge page (turnstile-page + iuam) through the DataImpulse proxy.
//
// Run (headed, no Xvfb):
//   $env:CHROME_PATH='C:\Program Files\Google\Chrome\Application\chrome.exe'
//   $env:HEADLESS='0'; $env:DISABLE_XVFB='1'; $env:PAGE_POOL_SIZE='0'
//   bun run src/tests/proxy-live.ts
import { spawn } from 'node:child_process';
import path from 'node:path';

const BUN = process.execPath;
const ROOT = path.resolve(import.meta.dir, '..', '..');
const MOCK_PORT = 8899;
const SERVER_PORT = 8752;
const BASE = `http://127.0.0.1:${SERVER_PORT}`;
const SITEKEY = '1x00000000000000000000AA';
const DOMAIN = 'https://example.com/';
const TARGET = 'https://lyrics.api.dacubeking.com/challenge';

let proxyProc: any;
let serverProc: any;
let failures = 0;

function check(name: string, cond: boolean, detail = '') {
    console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
    if (!cond) failures++;
}

function start(cmd: string[], env: Record<string, string>, label: string) {
    const p = spawn(BUN, cmd, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d: any) => process.stdout.write(`[${label}] ${d}`));
    p.stderr.on('data', (d: any) => process.stderr.write(`[${label}:err] ${d}`));
    return p;
}

async function waitHttp(url: string, tries = 60) {
    for (let i = 0; i < tries; i++) {
        try {
            const r = await fetch(url);
            if (r.ok) return;
        } catch { }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`timeout waiting for ${url}`);
}

async function post(p: string, body: any) {
    const t0 = Date.now();
    const r = await fetch(BASE + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, json: j, ms: Date.now() - t0 };
}

async function mockLog(): Promise<string[]> {
    return await (await fetch(`http://127.0.0.1:${MOCK_PORT + 1}/__log`)).json();
}

async function main() {
    console.log('starting mock proxy...');
    proxyProc = start(['run', 'src/tests/mock-proxy.ts', String(MOCK_PORT)], {}, 'mock');
    await waitHttp(`http://127.0.0.1:${MOCK_PORT + 1}/__log`);

    console.log('starting solver...');
    serverProc = start(['run', 'src/index.ts'], {
        PORT: String(SERVER_PORT), NODE_ENV: 'production', BROWSER_LIMIT: '1', MAX_QUEUE: '2',
        TIMEOUT: '25000', PAGE_POOL_SIZE: '0', MAX_RSS_MB: '0', HEADLESS: '0', DISABLE_XVFB: '1',
    }, 'srv');
    await waitHttp(BASE + '/health');
    for (let i = 0; i < 60; i++) {
        const h = await (await fetch(BASE + '/health')).json();
        if (h.solver) break;
        await new Promise((r) => setTimeout(r, 500));
    }
    console.log('health:', JSON.stringify(await (await fetch(BASE + '/health')).json()));

    // 1) no proxy
    console.log('\n=== 1. no-proxy turnstile (always-pass key) ===');
    const a = await post('/cloudflare', { mode: 'turnstile', domain: DOMAIN, siteKey: SITEKEY });
    console.log(a.status, JSON.stringify(a.json).slice(0, 200), a.ms + 'ms');
    check('no-proxy solve returns the always-pass token', a.status === 200 && a.json.token === 'XXXX.DUMMY.TOKEN.XXXX');
    check('no-proxy response has no proxy echo', a.json.proxy === undefined);

    // 2) through the mock proxy
    console.log('\n=== 2. proxied turnstile (mock proxy, auth required) ===');
    const b = await post('/cloudflare', {
        mode: 'turnstile', domain: DOMAIN, siteKey: SITEKEY,
        proxy: { host: '127.0.0.1', port: MOCK_PORT, username: 'login', password: 'secret' },
    });
    console.log(b.status, JSON.stringify(b.json).slice(0, 260), b.ms + 'ms');
    await new Promise((r) => setTimeout(r, 500));
    const log = await mockLog();
    const sawAuth = log.some((l) => l.includes('auth=ok'));
    const challenged = log.some((l) => l.includes('challenge(407)'));
    console.log('mock: challenged=', challenged, 'authenticated=', sawAuth);
    check('proxied solve returns the token', b.status === 200 && b.json.token === 'XXXX.DUMMY.TOKEN.XXXX');
    check('traffic actually went through the proxy (CONNECT ... auth=ok)', sawAuth);
    check('response echoes proxy host+session (no credentials)', b.json.proxy?.host === '127.0.0.1' && !!b.json.proxy?.session && b.json.proxy?.password === undefined);
    check('proxy saw CONNECT to challenges.cloudflare.com', log.some((l) => l.includes('CONNECT challenges.cloudflare.com:443') && l.includes('auth=ok')));

    // 3) wrong password: must fail (proves auth is enforced). Use a fresh host
    // so this gets its own session + context (a reused context keeps Chrome's
    // cached proxy auth for the earlier correct credentials).
    console.log('\n=== 3. proxied turnstile with WRONG password (expect failure, fresh host) ===');
    const c = await post('/cloudflare', {
        mode: 'turnstile', domain: 'https://wrongpw.example/', siteKey: SITEKEY,
        proxy: { host: '127.0.0.1', port: MOCK_PORT, username: 'login', password: 'wrong' },
    });
    console.log(c.status, JSON.stringify(c.json).slice(0, 200), c.ms + 'ms');
    check('wrong proxy password fails', c.status !== 200 || !c.json.token);

    // 4) sticky session reuse / rotate: two solves through the mock
    console.log('\n=== 4. sticky session + rotate ===');
    const p = { host: '127.0.0.1', port: MOCK_PORT, username: 'login', password: 'secret' };
    const d1 = await post('/cloudflare', { mode: 'turnstile', domain: 'https://sticky.example/', siteKey: SITEKEY, proxy: p });
    const d2 = await post('/cloudflare', { mode: 'turnstile', domain: 'https://sticky.example/', siteKey: SITEKEY, proxy: p });
    const d3 = await post('/cloudflare', { mode: 'turnstile', domain: 'https://sticky.example/', siteKey: SITEKEY, proxy: p, rotate: true });
    console.log('sessions:', d1.json.proxy?.session, d2.json.proxy?.session, d3.json.proxy?.session);
    check('same host+proxy reuses the sticky session', d1.json.proxy?.session === d2.json.proxy?.session);
    check('rotate gives a new session', d3.json.proxy?.session && d3.json.proxy?.session !== d1.json.proxy?.session);

    // 5) optional real target through DataImpulse
    if (process.env.PROXY_HOST && process.env.PROXY_PORT) {
        console.log('\n=== 5. real target through DataImpulse proxy ===');
        const dp = {
            host: process.env.PROXY_HOST,
            port: Number(process.env.PROXY_PORT),
            username: process.env.PROXY_USER,
            password: process.env.PROXY_PASS,
            country: process.env.PROXY_COUNTRY || undefined,
        };
        const d = await post('/cloudflare', { mode: 'turnstile-page', domain: TARGET, proxy: dp });
        console.log('turnstile-page:', d.status, JSON.stringify(d.json).slice(0, 400), d.ms + 'ms');
        check('real challenge page turnstile-page through proxy', d.status === 200 && !!d.json.token);
        const d2 = await post('/cloudflare', { mode: 'iuam', domain: TARGET, proxy: dp });
        console.log('iuam:', d2.status, JSON.stringify(d2.json).slice(0, 400), d2.ms + 'ms');
        check('real challenge page iuam through proxy', d2.status === 200 && !!d2.json.cf_clearance);
        // cached on repeat
        const d3 = await post('/cloudflare', { mode: 'iuam', domain: TARGET, proxy: dp });
        console.log('iuam repeat:', d3.status, JSON.stringify(d3.json).slice(0, 200), d3.ms + 'ms');
        check('repeat iuam is served from the clearance cache', d3.json.cached === true);
    } else {
        console.log('\n(skipping real-target proxied test: set PROXY_HOST/PROXY_PORT/PROXY_USER/PROXY_PASS)');
    }

    console.log('\nstats:', JSON.stringify(await (await fetch(BASE + '/stats')).json()));
    console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
}

main()
    .catch((e) => { console.error('FAILED:', e); failures++; })
    .finally(async () => {
        for (const p of [serverProc, proxyProc]) {
            try { p?.kill('SIGKILL'); } catch { }
        }
        await new Promise((r) => setTimeout(r, 500));
        process.exit(failures ? 1 : 0);
    });
