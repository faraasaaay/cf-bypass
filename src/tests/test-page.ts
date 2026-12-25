// Minimal "challenge-like" local pages for the turnstile-page tests, served
// over plain HTTP on 127.0.0.1 so the mock proxy can forward them (the solve
// goes through the proxy's absolute-URL GET path, while
// challenges.cloudflare.com goes over CONNECT like the real thing).
//
//   /turnstile-test.html   renders the always-pass test widget and posts the
//                          token the same way the real challenge page does
//                          (`{type:"turnstile-token", token}` message + the
//                          hidden input the widget fills).
//   /turnstile-error.html  posts `{type:"turnstile-error", error:"600010"}`
//                          after ~1 s, like a widget rejecting the exit.
//   /turnstile-error.html?delay=8000  same, delayed (to test slow failure).
//
//   bun run src/tests/test-page.ts [port]
import http from 'node:http';

const PORT = Number(process.argv[2] || 8901);

const OK_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Turnstile test</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
</head>
<body>
<div class="cf-turnstile" data-sitekey="1x00000000000000000000AA" data-callback="onTurnstileSuccess"></div>
<script>
function onTurnstileSuccess(token) {
  window.parent.postMessage({ type: 'turnstile-token', token: token }, '*');
}
</script>
</body></html>`;

function errorHtml(delayMs: number): string {
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Turnstile error test</title></head>
<body>
<script>
setTimeout(function () {
  window.parent.postMessage({ type: 'turnstile-error', error: '600010' }, '*');
}, ${delayMs});
</script>
</body></html>`;
}

http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/turnstile-test.html' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(OK_HTML);
        return;
    }
    if (u.pathname === '/turnstile-error.html') {
        const delay = Number(u.searchParams.get('delay') || 1000);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(errorHtml(Number.isFinite(delay) ? delay : 1000));
        return;
    }
    res.writeHead(404);
    res.end('not found');
}).listen(PORT, '127.0.0.1', () => {
    console.log(`[test-page] http://127.0.0.1:${PORT}/turnstile-test.html`);
});
