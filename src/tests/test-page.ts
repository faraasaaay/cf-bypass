// Minimal "challenge-like" local page for the turnstile-page test: renders a
// Turnstile widget with the always-pass test sitekey and posts the token the
// same way the real challenge page does (`{type:"turnstile-token", token}`
// message + the hidden input the widget fills). Served over plain HTTP on
// 127.0.0.1 so the mock proxy can forward it (the solve goes through the
// proxy's absolute-URL GET path, while challenges.cloudflare.com goes over
// CONNECT like the real thing).
//
//   bun run src/tests/test-page.ts [port]
import http from 'node:http';

const PORT = Number(process.argv[2] || 8901);

const HTML = `<!DOCTYPE html>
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

http.createServer((req, res) => {
    if (req.url === '/turnstile-test.html' || req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(HTML);
        return;
    }
    res.writeHead(404);
    res.end('not found');
}).listen(PORT, '127.0.0.1', () => {
    console.log(`[test-page] http://127.0.0.1:${PORT}/turnstile-test.html`);
});
