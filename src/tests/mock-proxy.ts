// A tiny HTTP proxy that requires Basic auth and supports CONNECT, used to
// prove locally that the solver routes Chrome traffic through the proxy and
// satisfies the 407 with page.authenticate, and to measure per-host bytes the
// same way a residential-proxy dashboard does. Not part of the server.
//
//   bun run src/tests/mock-proxy.ts [port]
//
// Control server on port+1:
//   GET /__log    -> JSON: [{ line, host, bytes, at }] (CONNECT or GET events)
//   GET /__stats  -> JSON: { total, byHost: { host: { bytes, requests, connects, tunnels } } }
//   GET /__reset  -> clears stats
import http from 'node:http';
import net from 'node:net';

const PORT = Number(process.argv[2] || 8899);

// Accept the base login and any DataImpulse-style decorated username
// (`login__sessid...;sessttl.15`), with the expected password. This mirrors
// the real gateway: the login is a prefix, the parameters after `__` are
// targeting/session. The auth header itself must be present and correct.
function authOk(header: string): boolean {
    if (!header.startsWith('Basic ')) return false;
    try {
        const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
        const i = decoded.indexOf(':');
        if (i < 0) return false;
        const user = decoded.slice(0, i);
        const pass = decoded.slice(i + 1);
        return pass === 'secret' && (user === 'login' || user.startsWith('login__'));
    } catch {
        return false;
    }
}

const log: Array<{ line: string; host: string; bytes: number; at: number }> = [];
const byHost = new Map<string, { bytes: number; requests: number; connects: number; tunnels: number }>();
let totalBytes = 0;

function hostOfTarget(url: string): string {
    const h = String(url || '').split('/')[0].split(':')[0];
    return h || 'unknown';
}

function record(line: string, host: string, bytes = 0) {
    log.push({ line, host, bytes, at: Date.now() });
    const e = byHost.get(host) || { bytes: 0, requests: 0, connects: 0, tunnels: 0 };
    e.bytes += bytes;
    if (line.startsWith('CONNECT')) e.connects++;
    else e.requests++;
    byHost.set(host, e);
    totalBytes += bytes;
    if (log.length > 5000) log.splice(0, log.length - 5000);
    console.log(`[mock-proxy] ${line}${bytes ? ` (${bytes} B)` : ''}`);
}

function authHeader(username: string, password: string): string {
    return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

const server = http.createServer((req, res) => {
    const auth = req.headers['proxy-authorization'] || '';
    if (!authOk(auth)) {
        record(`GET http ${req.url} auth=challenge(407)`, hostOfTarget(String(req.url)), 0);
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="mock"', 'Content-Type': 'text/plain' });
        res.end('proxy auth required');
        return;
    }
    const u = (() => { try { return new URL(String(req.url)); } catch { return null; } })();
    if (!u) {
        res.writeHead(400);
        res.end('bad request');
        return;
    }
    const host = hostOfTarget(String(req.url));
    record(`GET http ${req.url} auth=ok`, host, 0);
    try {
        const upstream = http.request(
            {
                host: u.hostname,
                port: u.port || 80,
                path: u.pathname + u.search,
                method: req.method,
                headers: { ...req.headers, host: u.host, 'proxy-authorization': undefined as any },
            },
            (up) => {
                const e = byHost.get(host)!;
                e.requests++;
                res.writeHead(up.statusCode || 502, up.headers as any);
                up.on('data', (chunk: Buffer) => { e.bytes += chunk.length; totalBytes += chunk.length; });
                up.pipe(res);
            },
        );
        upstream.on('error', () => {
            record(`GET ${host} upstream-error`, host, 0);
            res.writeHead(502);
            res.end('upstream error');
        });
        req.pipe(upstream);
    } catch {
        res.writeHead(400);
        res.end('bad request');
    }
});

server.on('connect', (req, socket, head) => {
    const auth = req.headers['proxy-authorization'] || '';
    const target = String(req.url || '');
    const [host, portStr] = target.split(':');
    const port = Number(portStr || 443);
    if (!authOk(auth)) {
        record(`CONNECT ${target} auth=challenge(407)`, host, 0);
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock"\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
    }
    record(`CONNECT ${target} auth=ok`, host, 0);
    const upstream = net.connect(port, host, () => {
        // Count every byte that crosses the tunnel in either direction (the
        // CONNECT handshake itself is ~100 B and not counted).
        const e = byHost.get(host)!;
        e.tunnels++;
        socket.on('data', (chunk: Buffer) => { e.bytes += chunk.length; totalBytes += chunk.length; });
        upstream.on('data', (chunk: Buffer) => { e.bytes += chunk.length; totalBytes += chunk.length; });
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
    });
    upstream.on('error', () => {
        record(`CONNECT ${target} upstream-error`, host, 0);
        socket.destroy();
    });
    socket.on('error', () => upstream.destroy());
});

// Control server: GET /__log -> JSON lines; GET /__stats; GET /__reset clears.
const control = http.createServer((req, res) => {
    if (req.url === '/__log') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(log));
        return;
    }
    if (req.url === '/__stats') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ total: totalBytes, byHost: Object.fromEntries(byHost) }, null, 2));
        return;
    }
    if (req.url === '/__reset') {
        log.length = 0;
        byHost.clear();
        totalBytes = 0;
        res.writeHead(200);
        res.end('ok');
        return;
    }
    res.writeHead(404);
    res.end();
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[mock-proxy] listening on 127.0.0.1:${PORT} (login:secret)`);
});
control.listen(PORT + 1, '127.0.0.1', () => {
    console.log(`[mock-proxy] control on 127.0.0.1:${PORT + 1}`);
});

export { authHeader };
