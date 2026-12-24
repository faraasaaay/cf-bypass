// Measure per-host proxy bytes and solve time for the local mock proxy:
//   1st solve (cold context) vs 2nd solve (warm context) vs rotate (new session).
// Uses the always-pass Turnstile key, so no real challenge is involved.
//
//   $env:CHROME_PATH='C:\Program Files\Google\Chrome\Application\chrome.exe'
//   $env:HEADLESS='0'; $env:DISABLE_XVFB='1'; $env:PAGE_POOL_SIZE='0'
//   bun run src/tests/proxy-bytes.ts
import { spawn } from 'node:child_process';
import path from 'node:path';

const BUN = process.execPath;
const ROOT = path.resolve(import.meta.dir, '..', '..');
const MOCK_PORT = 8899;
const SERVER_PORT = 8752;
const BASE = `http://127.0.0.1:${SERVER_PORT}`;
const SITEKEY = '1x00000000000000000000AA';

function start(cmd: string[], env: Record<string, string>, label: string) {
    const p = spawn(BUN, cmd, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d: any) => process.stdout.write(`[${label}] ${d}`));
    p.stderr.on('data', (d: any) => process.stderr.write(`[${label}:err] ${d}`));
    return p;
}
async function waitHttp(url: string, tries = 60) {
    for (let i = 0; i < tries; i++) {
        try { const r = await fetch(url); if (r.ok) return; } catch { }
        await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`timeout waiting for ${url}`);
}
async function post(p: string, body: any) {
    const t0 = Date.now();
    const r = await fetch(BASE + p, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, json: j, ms: Date.now() - t0 };
}
async function stats() {
    return await (await fetch(`http://127.0.0.1:${MOCK_PORT + 1}/__stats`)).json();
}
async function reset() {
    await fetch(`http://127.0.0.1:${MOCK_PORT + 1}/__reset`);
}
function kb(n: number) { return Math.round(n / 1024) + ' KB'; }

function show(label: string, s: any) {
    console.log(`  ${label}: total ${kb(s.total)}`);
    for (const [host, v] of Object.entries<any>(s.byHost)) {
        console.log(`    ${host}: ${kb(v.bytes)} (connects ${v.connects}, requests ${v.requests}, tunnels ${v.tunnels})`);
    }
}

async function main() {
    const proxyProc = start(['run', 'src/tests/mock-proxy.ts', String(MOCK_PORT)], {}, 'mock');
    await waitHttp(`http://127.0.0.1:${MOCK_PORT + 1}/__stats`);
    const serverProc = start(['run', 'src/index.ts'], {
        PORT: String(SERVER_PORT), NODE_ENV: 'production', BROWSER_LIMIT: '1', MAX_QUEUE: '2',
        TIMEOUT: '25000', PAGE_POOL_SIZE: '0', HEADLESS: '0', DISABLE_XVFB: '1', CACHE_TTL_MS: '0',
    }, 'srv');
    await waitHttp(BASE + '/health');
    for (let i = 0; i < 60; i++) {
        const h = await (await fetch(BASE + '/health')).json();
        if (h.solver) break;
        await new Promise((r) => setTimeout(r, 500));
    }

    const proxy = { host: '127.0.0.1', port: MOCK_PORT, username: 'login', password: 'secret' };
    const body = { mode: 'turnstile', domain: 'https://example.com/', siteKey: SITEKEY, proxy };

    await reset();
    console.log('\n--- solve 1 (cold context) ---');
    const a = await post('/cloudflare', body);
    console.log('  status', a.status, 'ms', a.ms, 'session', a.json?.proxy?.session);
    show('after solve 1', await stats());

    await reset();
    console.log('\n--- solve 2 (warm context, same session) ---');
    const b = await post('/cloudflare', body);
    console.log('  status', b.status, 'ms', b.ms, 'session', b.json?.proxy?.session);
    show('after solve 2', await stats());

    await reset();
    console.log('\n--- solve 3 (rotate: new session) ---');
    const c = await post('/cloudflare', { ...body, rotate: true });
    console.log('  status', c.status, 'ms', c.ms, 'session', c.json?.proxy?.session);
    show('after solve 3', await stats());

    console.log('\nstats:', JSON.stringify(await (await fetch(BASE + '/stats')).json()));
    console.log(`\nsummary: cold ${a.ms} ms / warm ${b.ms} ms / rotate ${c.ms} ms`);
    proxyProc.kill('SIGKILL'); serverProc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 500));
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
