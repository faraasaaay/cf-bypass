# 🚀 CANTARELLA Solver — Cloudflare Bypass API

The fastest self-hosted Cloudflare IUAM & Turnstile solver. Built on **Bun** with stealth browser automation.

> [!IMPORTANT]
> **🔑 Need a hosted API key? No setup required →** [**cantarellasolver.me**](https://cantarellasolver.me)
>
> Skip the self-hosting and get instant access to our managed API with higher limits, zero maintenance, and premium support.

> [!NOTE]
> **💰 Interested in buying the full sandbox source code?**
> DM **[@cantarellasolver](https://t.me/cantarellasolver)** on Telegram for pricing and details.

---

## 🔥 Why CANTARELLA?

| Feature | CANTARELLA Solver | Generic Solvers |
| :--- | :--- | :--- |
| **Runtime** | **Bun** (Zig-based, 3x faster) | Node.js |
| **Browser** | **Rebrowser-Puppeteer** (undetectable) | Standard Puppeteer |
| **Stealth** | **Ghost Cursor** (real human mouse) | None / Basic |
| **Efficiency** | Smart resource blocking | Loads everything |
| **Display** | Xvfb (headed without GUI) | Full GUI or headless (detected) |
| **Caching** | In-memory TTL (cached solves ~0.02s) | No caching |

**Average solve time:** 1–3 seconds · **Cached solves:** ~0.02 seconds

---

## ⚡ Quick Start

### Option 1: Docker (Recommended for VPS)

```bash
docker build -t cantarella-solver .
docker run -d -p 8742:8742 --name cantarella-solver cantarella-solver
```

### Option 2: Local (Bun)

Requires [Bun](https://bun.sh/) and Chrome/Chromium installed.

```bash
bun install
bun start
```

The server starts on `http://localhost:8742`.

### Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8742` | Server port |
| `AUTH_TOKEN` | — | Optional API key for authentication |
| `BROWSER_LIMIT` | `4` | Max concurrent solves (pages in flight). Each is a Chromium renderer, ~80–150 MB — keep it 4 on small instances, raise only with RAM |
| `MAX_QUEUE` | `8` | Solves allowed to wait in the queue before `429` (see `Retry-After`-style `retry: true`) |
| `TIMEOUT` | `30000` | Whole-request deadline in ms, queue wait + load + solve |
| `PAGE_POOL_SIZE` | `1` | Idle pages kept warm. Each idle page is a renderer; 0 disables the pool |
| `MAX_RSS_MB` | `0` (off) | Refuse new solves with `429` when process RSS exceeds this many MiB |
| `CACHE_TTL_MS` | `1800000` | IUAM `cf_clearance` cache TTL (Turnstile tokens are never cached) |
| `CACHE_MAX_ENTRIES` | `500` | Bound on the clearance cache (LRU) |
| `HEADLESS` | `0` | `1` runs headless (faster/less RAM; CF may detect) — tests/CI use this |
| `DISABLE_XVFB` | `0` | `1` skips Xvfb (use when a display exists or with `HEADLESS=1`) |
| `CHROME_DATA_DIR` | — | Directory for Chrome profile/user data |
| `CHROME_PATH` | auto | Path to the Chrome/Chromium binary (chrome-launcher) |
| `DISABLE_EXTRA_FLAGS` | `0` | `1` drops the extra CPU flags (`--disable-gpu --disable-software-rasterizer` and the Google background-service features). Use if a challenge stops clearing and you want the original flag set |
| `PROXY_STICKY` | `1` | Reuse one sticky exit (DataImpulse `sessid`) per host+proxy instead of a fresh exit per solve |
| `PROXY_SESSION_TTL_MIN` | `30` | Sticky session TTL sent as `sessttl` (minutes; DataImpulse allows 1–120) |
| `PROXY_ROTATE_AFTER` | `0` | `0` keeps a working session until it fails or its `sessttl` is nearly spent. A positive value rotates to a fresh `sessid` after that many solves. Rotating on a count drops a good exit and can land on bad ones — leave it 0 unless you want forced churn |
| `PROXY_COOLDOWN_MIN` | `15` | After a failed solve, retire that session id for this many minutes |
| `PROXY_REUSE_CONTEXT` | `1` | Reuse one browser context per (proxy server, login) across solves and sessions — keeps the HTTP cache warm (the Turnstile bundle is served from cache, 0 proxy bytes) and the keep-alive tunnels open (no 407 per solve) |
| `PROXY_CONTEXT_IDLE_MS` | `120000` | Close an idle pooled proxy context after this many ms |

> **Proxy rotation vs sticky (important).** A Cloudflare challenge/page solve
> opens many connections over a few seconds, and `cf_clearance` is tied to the
> exit IP + browser. A rotating gateway (DataImpulse port **823**) gives a new
> exit **per connection** unless the username carries a session id, so the
> solver appends `sessid.<id>;sessttl.<minutes>` to the proxy username itself
> (the caller's own `__cr.us` etc. are preserved; an explicit
> `"session": "..."` or a `sessid` already in the username is used verbatim).
> Default policy: one sticky session per host+proxy, kept until it fails (or
> its `sessttl` window is nearly over) — a working exit is not dropped after a
> fixed number of solves; `PROXY_ROTATE_AFTER` > 0 brings that cap back. The
> browser context is shared per (proxy server, login), so the HTTP cache and
> tunnels stay warm when the session rotates — a fresh exit then costs one new
> tunnel, not a re-download of Cloudflare's client. If you have the provider's
> port-based sticky product (DataImpulse ports 10000–20000), pass that port; no
> `sessid` is needed then (the solver still pins one session id so the clearance
> cache matches).
>
> **Failures**: a widget error `600010` (or `300*`) fails the attempt
> immediately instead of waiting out the timeout, and the solve is retried once
> on a fresh exit (the first attempt is capped at `TIMEOUT - ~5 s` so the retry
> has budget; a caller-pinned `session` is never retried on another exit). The
> failed session is cooled down for `PROXY_COOLDOWN_MIN` minutes. Give
> `TIMEOUT` at least `40000` if you use a proxy: a slow-but-valid residential
> exit can take 10–17 s and needs room for a retry.
>
> **Where the proxy bytes go** (measured on the real challenge page): the target
> HTML is ~48 KB, while `challenges.cloudflare.com` (Turnstile loader + bundle
> + challenge payloads) is ~1.5 MB on a cold context. Most of that is cached
> after the first solve in a context, so the repeat solve only transfers the
> dynamic challenge payload. `POST /cloudflare` / `POST /solve` for
> `turnstile-page` now also return `timing` (`goto_ms`, `token_ms`) and
> `bytes` (`total`, `by_host` — CDP `encodedDataLength`, compressed wire bytes),
> and `GET /stats` shows the last solve's numbers in `last_solve`.

---

## 🛠 API Documentation

### Proxy object (all modes)

`proxy` is optional; without it the solve leaves from the server's own IP
(cloud/datacenter IPs are challenged hard — use a residential/mobile proxy for
strict targets). Accepted shape:

```json
"proxy": {
    "host": "gw.dataimpulse.com",
    "port": 823,
    "username": "LOGIN",
    "password": "PASSWORD",
    "country": "us",            // optional: DataImpulse cr.<value>, e.g. "us" or "de,au"
    "anonymous": true,          // optional: DataImpulse anon.1
    "sessionTtlMin": 15,        // optional: sticky TTL minutes (sessttl)
    "rotate": false             // optional: force a fresh exit for this solve
}
```

Or a URL string: `"proxy": { "host": "http://LOGIN:PASSWORD@gw.dataimpulse.com:823" }`.
`host`/`port` are required; HTTP(S) only (Chrome cannot authenticate SOCKS).

What the server does with it (DataImpulse rotating residential, HTTP port 823):

- routes the solve through a **per-request browser context** with that proxy and
  authenticates it (`page.authenticate`), so every request the page makes —
  including the Turnstile widget's `challenges.cloudflare.com` fetches — leaves
  from the same sticky exit;
- appends `sessid.<id>;sessttl.<min>` to the username (keeping your own
  `__cr.us` etc.). A challenge page needs **one exit for the whole solve and
  for as long as you use the clearance**; without a session id, port 823 gives
  a new exit per connection and the solve fails;
- reuses one sticky session per host+proxy for `PROXY_ROTATE_AFTER` solves (2),
  then rotates to a fresh exit (a failed solve also retires its session for
  `PROXY_COOLDOWN_MIN` minutes); pass `"session": "abc"` or put `sessid.abc`
  in your username to pin one yourself, or `"rotate": true` for a one-off;
- reuses the browser context (and its keep-alive connections/cookies) for a
  sticky session, so repeats skip the 407 round-trip and Chrome's per-context
  background `CONNECT`s;
- caches an IUAM clearance under the **session identity** (proxy host:port +
  session id), never under the gateway address alone — a different exit never
  gets another exit's cookie. Tokens (Turnstile) are never cached.
- response includes a safe echo: `"proxy": { "host", "port", "session" }`
  (never credentials).

### `POST /cloudflare`

**Content-Type:** `application/json`

### Mode 1: Turnstile (Captcha Widget)

Solve the Cloudflare Turnstile checkbox challenge and get the token.

**Request:**
```json
{
    "mode": "turnstile",
    "url": "https://example.com",
    "sitekey": "0x4AAAAAA...",
    "proxy": {
        "host": "gw.dataimpulse.com",
        "port": 823,
        "username": "LOGIN",
        "password": "PASSWORD"
    }
}
```

**Response:**
```json
{
    "code": 200,
    "token": "0.X_TOKEN_HERE...",
    "elapsed": "1.45s"
}
```

### Mode 2: Turnstile Page (challenge page with a Turnstile widget)

For pages that *are* a Cloudflare challenge page rendering the Turnstile widget
in Cloudflare's own challenge context (e.g. `https://host/challenge`). The
synthetic page used by `turnstile` mode is rejected there with error 600010
(the sitekey is bound to the challenge context), so this mode loads the **real
page** and reads the token the page's own widget produces — from the hidden
`cf-turnstile-response` input or the page's `turnstile-token` message. When the
page also clears a `cf_clearance` cookie it is returned alongside.

This mode requires a **headed** browser (the default under Xvfb): Turnstile on
these pages fails with 600010 in headless Chrome.

**Request:**
```json
{
    "mode": "turnstile-page",
    "url": "https://example.com/challenge",
    "proxy": {
        "host": "gw.dataimpulse.com",
        "port": 823,
        "username": "LOGIN",
        "password": "PASSWORD"
    }
}
```

**Response:**
```json
{
    "code": 200,
    "token": "1.X_TOKEN_HERE...",
    "cf_clearance": "content-of-cf-clearance-cookie...",
    "user_agent": "Mozilla/5.0 ...",
    "cookies": [],
    "elapsed": "4.20s"
}
```

On `POST /solve` the same mode is selected with `"mode": "turnstile-page"` and a
`url`; the response has the usual `/solve` shape with `token` and `clearance`.

> **Which mode for which page?** A site with an embedded widget (a form/login
> page): `turnstile` with the sitekey. A URL that is itself Cloudflare's
> challenge page: `turnstile-page` (token + clearance), or `iuam` if you only
> need `cf_clearance`.

### Mode 3: IUAM (Under Attack Mode)

Bypass the "Checking your browser..." page and get the `cf_clearance` cookie.

**Request:**
```json
{
    "mode": "iuam",
    "url": "https://example.com",
    "ttl": 60000,
    "proxy": {
        "host": "gw.dataimpulse.com",
        "port": 823,
        "username": "LOGIN",
        "password": "PASSWORD"
    }
}
```

**Response:**
```json
{
    "code": 200,
    "cf_clearance": "content-of-cf-clearance-cookie...",
    "user_agent": "Mozilla/5.0 ...",
    "cookies": [],
    "elapsed": "0.82s",
    "cached": false
}
```

> **Note:** Both `url` and `domain` are accepted. Both `sitekey` and `siteKey` are accepted.

### Authentication

If `AUTH_TOKEN` is set, include it in your request body:

```json
{
    "mode": "turnstile",
    "url": "https://example.com",
    "sitekey": "0x4AAAAAA...",
    "authToken": "your-secret-token"
}
```

### Error Responses

| Code | Message |
| :--- | :--- |
| `400` | Missing or invalid mode / url / sitekey |
| `401` | Invalid or missing authToken |
| `429` | Browser limit reached |
| `500` | Solve failed or timed out |

---

## 🧪 Testing

```bash
# Start the server first
bun start

# In another terminal, run tests
bun test
```

Or test with curl:

```bash
curl -X POST http://localhost:8742/cloudflare \
  -H "Content-Type: application/json" \
  -d '{"mode":"turnstile","url":"https://turnstile-test.vercel.app/","sitekey":"0x4AAAAAAAA1WzHSsbGWTH88"}'
```

### Proxy end-to-end test (local, real Chrome + mock authenticated proxy)

```bash
# Windows PowerShell, headed, no Xvfb:
$env:CHROME_PATH='C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:HEADLESS='0'; $env:DISABLE_XVFB='1'; $env:PAGE_POOL_SIZE='0'
bun run src/tests/proxy-live.ts
```

It starts `src/tests/mock-proxy.ts` (Basic-auth proxy accepting
`login`/`login__…` usernames) and the solver, then checks: no-proxy solve,
proxied solve (proxy sees `CONNECT … auth=ok`), wrong password fails, sticky
session reused, `rotate` gives a new session. To also exercise the real
challenge page through your DataImpulse plan, set `PROXY_HOST`,
`PROXY_PORT`, `PROXY_USER`, `PROXY_PASS` (and optionally `PROXY_COUNTRY`).

`/stats` includes `proxied`, `rotations`, `sticky_slots`, `proxy_contexts`
and `cache_entries` so you can watch proxy usage.

---

## 🔑 Hosted API — No Setup Needed

Don't want to self-host? Get a ready-to-use API key at **[cantarellasolver.me](https://cantarellasolver.me)** — managed infrastructure, higher concurrency, and premium support included.

[![Get API Key](https://img.shields.io/badge/Get%20API%20Key-cantarellasolver.me-blue?style=for-the-badge)](https://cantarellasolver.me)

---

## 💰 Full Sandbox Source Available

Interested in the **complete sandbox source code** with advanced features, custom integrations, and full infrastructure? It's available for purchase.

📩 **DM [@cantarellasolver](https://t.me/cantarellasolver) on Telegram** for pricing and details.

---

## 📩 Contact & Support

- 🌐 **Website & API Keys:** [cantarellasolver.me](https://cantarellasolver.me)
- 💬 **Telegram (DM):** [@cantarellasolver](https://t.me/cantarellasolver)
- 📢 **Channel:** [CANTARELLASOLVES](https://t.me/cantarellasolves)
