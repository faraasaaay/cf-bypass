// Benchmark: measure RSS and solve time for the running solver.
//
//   bun run src/tests/bench.ts [baseUrl] [continuity]
//
// It is read-only against the API: prints /stats rss, then N sequential and N
// concurrent solves (using Turnstile's always-pass key so no real challenge is
// spent), reporting wall time per solve and RSS growth. Point it at the local
// server (default http://127.0.0.1:8742) or a deployed one.
//
//   bun run src/tests/bench.ts http://127.0.0.1:8742
//
// Note: concurrent numbers only show the effect of `BROWSER_LIMIT`; with the
// default 4, a run of 8 gives 4 in flight and 4 queued.

const base = process.argv[2] || 'http://127.0.0.1:8742';
const SITEKEY = '1x00000000000000000000AA'; // Turnstile always-pass test key
const DOMAIN = 'https://example.com/';

async function stats(): Promise<any> {
    const r = await fetch(base + '/stats');
    return r.json();
}

async function health(): Promise<any> {
    const r = await fetch(base + '/health');
    return r.json();
}

async function solve(sitekey = SITEKEY): Promise<{ ms: number; ok: boolean }> {
    const t0 = Date.now();
    const r = await fetch(base + '/cloudflare', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'turnstile', domain: DOMAIN, siteKey: sitekey }),
    });
    const j: any = await r.json().catch(() => ({}));
    return { ms: Date.now() - t0, ok: r.status === 200 && !!j.token };
}

function report(label: string, rows: { ms: number; ok: boolean }[]) {
    const ok = rows.filter((r) => r.ok).length;
    const times = rows.map((r) => r.ms).sort((a, b) => a - b);
    const median = times.length ? times[Math.floor(times.length / 2)] : 0;
    console.log(`${label}: ${ok}/${rows.length} ok, median ${median} ms, max ${times[times.length - 1] ?? 0} ms`);
}

async function main() {
    console.log(`benchmark against ${base}`);
    console.log('idle health:', JSON.stringify(await health()));
    console.log('idle stats :', JSON.stringify(await stats()));

    const before = await stats();
    const seq: { ms: number; ok: boolean }[] = [];
    for (let i = 0; i < 5; i++) {
        seq.push(await solve());
        console.log(`  seq ${i}: ${seq[i].ms} ms ok=${seq[i].ok} rss=${(await stats()).rss_mb}`);
    }
    report('sequential x5', seq);

    const conc: { ms: number; ok: boolean }[] = [];
    const t0 = Date.now();
    const results = await Promise.all(
        Array.from({ length: 8 }, () => solve().then((r) => (conc.push(r), r))),
    );
    report('concurrent x8 (BROWSER_LIMIT decides how many run)', results);
    console.log(`  wall ${Date.now() - t0} ms`);

    const after = await stats();
    console.log('rss before/after:', `${before.rss_mb} -> ${after.rss_mb} MiB`);
    console.log('final stats:', JSON.stringify(after));
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
