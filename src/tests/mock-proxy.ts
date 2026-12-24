// A tiny HTTP proxy that requires Basic auth and supports CONNECT, used to
// prove locally that the solver routes Chrome traffic through the proxy and
// satisfies the 407 with page.authenticate. Not part of the server.
//
//   bun run src/tests/mock-proxy.ts [port]
//
// Logs one line per request: "CONNECT host:port auth=ok|missing" or
// "GET/abs-url host auth=...". Optionally runs a local control endpoint on
// port+1 to read the log (GET /__log) for tests.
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
const log: string[] = [];

function record(line: string) {
    log.push(line);
    console.log(`[mock-proxy] ${line}`);
}

const server = http.createServer((req, res) => {
    const auth = req.headers['proxy-authorization'] || '';
    if (!authOk(auth)) {
        record(`GET http ${req.url} auth=challenge(407)`);
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="mock"', 'Content-Type': 'text/plain' });
        res.end('proxy auth required');
        return;
    }
    record(`GET http ${req.url} auth=ok`);
    // Plain absolute-URL proxy request: forward it (only used for http://).
    try {
        const u = new URL(req.url!);
        const upstream = http.request(
            {
                host: u.hostname,
                port: u.port || 80,
                path: u.pathname + u.search,
                method: req.method,
                headers: { ...req.headers, host: u.host, 'proxy-authorization': undefined as any },
            },
            (up) => {
                res.writeHead(up.statusCode || 502, up.headers as any);
                up.pipe(res);
            },
        );
        upstream.on('error', () => {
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
    if (!authOk(auth)) {
        record(`CONNECT ${req.url} auth=challenge(407)`);
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock"\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
    }
    record(`CONNECT ${req.url} auth=ok`);
    const [host, portStr] = String(req.url).split(':');
    const port = Number(portStr || 443);
    const upstream = net.connect(port, host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
    });
    upstream.on('error', () => {
        record(`CONNECT ${req.url} upstream-error`);
        socket.destroy();
    });
    socket.on('error', () => upstream.destroy());
});

// Control server: GET /__log -> JSON lines; GET /__reset clears.
const control = http.createServer((req, res) => {
    if (req.url === '/__log') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(log));
        return;
    }
    if (req.url === '/__reset') {
        log.length = 0;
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
