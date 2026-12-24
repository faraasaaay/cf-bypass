// Quick remote smoke test against a running instance.
//   bun run src/tests/remote-test.ts http://miami6.visihost.in:2614
const BASE = process.argv[2] || 'http://miami6.visihost.in:2614';

async function post(path: string, body: any) {
    const t0 = Date.now();
    try {
        const r = await fetch(BASE + path, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(60000),
        });
        const t = await r.text();
        return { status: r.status, body: t.slice(0, 400), ms: Date.now() - t0 };
    } catch (e: any) {
        return { status: 0, body: 'ERR ' + e.message, ms: Date.now() - t0 };
    }
}

console.log('health:', await (await fetch(BASE + '/health')).text());
console.log('stats :', await (await fetch(BASE + '/stats')).text());

console.log('\n1) no-proxy turnstile (always-pass key)');
console.log(JSON.stringify(await post('/cloudflare', {
    mode: 'turnstile', domain: 'https://example.com/', siteKey: '1x00000000000000000000AA',
})));

console.log('\n2) no-proxy turnstile-page (real target)');
console.log(JSON.stringify(await post('/cloudflare', {
    mode: 'turnstile-page', domain: 'https://lyrics.api.dacubeking.com/challenge',
})));

console.log('\nstats :', await (await fetch(BASE + '/stats')).text());
