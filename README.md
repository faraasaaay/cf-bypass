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

---

## 🛠 API Documentation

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
        "username": "user",
        "password": "pass"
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
        "username": "user",
        "password": "pass"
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
        "username": "user",
        "password": "pass"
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
