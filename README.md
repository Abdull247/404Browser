# 404Browser

404Browser is a lightweight, self-hosted headless browser API. It gives external applications and AI agents controlled browser access through one secured HTTP API and a small set of structured agent tools.

It runs a single shared Chromium process, creates an isolated browser context for every session, and sends all browser traffic through a loopback egress proxy that blocks internal network destinations. It is a browser tool provider, not an AI agent: it does not contain a language model, planning loop, CAPTCHA bypass or stealth automation.

- **REST API** under `/v1` for applications.
- **Agent tools** under `/v1/agent` for tool-calling AI agents.
- **V1 storage model** is in-memory sessions and local screenshot files. No database or Redis is required.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Technology stack](#technology-stack)
- [Installation](#installation)
- [Configuration](#configuration)
- [Development](#development)
- [Production deployment on Debian 13](#production-deployment-on-debian-13)
- [Authentication and rate limiting](#authentication-and-rate-limiting)
- [REST API](#rest-api)
- [Agent tools](#agent-tools)
- [Error handling](#error-handling)
- [Security](#security)
- [Testing and smoke tests](#testing-and-smoke-tests)
- [Troubleshooting](#troubleshooting)
- [Known V1 limitations](#known-v1-limitations)

## Features

- Shared headless Chromium, one Playwright `BrowserContext` and one page per session.
- Session configuration: viewport, locale, time zone, user agent, light/dark color scheme.
- Session listing, metadata, closure, idle expiration and concurrent-session limits.
- Navigation with Playwright wait conditions, configurable timeouts and an optional post-load settle period (`settleMs`).
- Page inspection: URL, title, ready state, document metadata, statistics and visible text, plus optional capped DOM collections with `details=true` (links, images, scripts, forms).
- Page content in two formats: visible text (default) and bounded, sanitized HTML (`format=html`).
- Network observability: per-session capture of request URL, method, resource type, status, duration, failures and redirects, with filtering and redaction.
- Console observability: per-session capture of console messages, page errors and uncaught exceptions.
- Structured interactions: click, fill, type, select, press, scroll and wait (selector-based or timed).
- Viewport and full-page PNG screenshots stored locally and served through authenticated URLs.
- Agent tool discovery and strict tool execution, including observability and inspection tools.
- API-key authentication, constant-time key comparison, per-client rate limiting and Pino request logs with redaction.
- SSRF protection at URL validation, request interception and connection time, with DNS pinning and redirect revalidation.
- Automatic idle-session cleanup, screenshot cleanup and Chromium restart after disconnection.
- Graceful shutdown on `SIGTERM` / `SIGINT`.

## Architecture

```text
Client / AI agent
      │  HTTPS (reverse proxy in production)
      ▼
Fastify HTTP API
  ├─ GET /health                  (no auth, no rate limit)
  └─ /v1/*  rate limit → API-key auth → routes → services
                                         │
                                         ▼
                                  SessionManager (in memory)
                                         │ one context + one page per session
                                         ▼
                                  BrowserManager → shared Chromium
                                         │
                                         ▼  all browser traffic via --proxy-server
                                  Egress proxy on 127.0.0.1:<random port>
                                         │ validates DNS again, connects to pinned public IP
                                         ▼
                                    Public internet
```

The egress proxy is the only network path Chromium uses. Route interception in each session validates URLs and records blocked requests for clear error responses. The proxy validates every destination again at connection time, including redirects, subresources and later page requests, and connects to the IP address that passed validation. This prevents DNS rebinding between validation and connection.

### Source layout

```text
404browser/
├── src/
│   ├── server.ts                  # Entry point, .env loading, signals, process errors
│   ├── app.ts                     # Fastify assembly, startup and shutdown hooks
│   ├── agent/
│   │   └── tool-registry.ts       # Strict agent tool definitions and validation
│   ├── config/
│   │   └── env.ts                 # Zod environment validation and key hashing
│   ├── browser/
│   │   ├── browser-manager.ts     # Chromium lifecycle, restart with backoff
│   │   ├── egress-proxy.ts        # Loopback HTTP/CONNECT proxy with DNS pinning
│   │   ├── page-manager.ts        # Context/page creation and request interception
│   │   ├── session-manager.ts     # In-memory sessions, ownership, cleanup
│   │   ├── observability.ts       # Per-session network/console capture buffers
│   │   └── browser-types.ts       # Shared browser and session types
│   ├── services/
│   │   ├── navigation.service.ts
│   │   ├── inspection.service.ts
│   │   ├── interaction.service.ts
│   │   ├── observability.service.ts
│   │   ├── screenshot.service.ts
│   │   └── playwright-error.ts
│   ├── routes/
│   │   ├── health.routes.ts
│   │   ├── session.routes.ts
│   │   ├── browser.routes.ts
│   │   └── agent.routes.ts
│   ├── middleware/
│   │   ├── authentication.ts
│   │   ├── rate-limit.ts
│   │   └── error-handler.ts
│   ├── schemas/
│   │   ├── session.schema.ts
│   │   ├── browser.schema.ts
│   │   ├── observability.schema.ts
│   │   └── agent.schema.ts
│   └── utils/
│       ├── network-security.ts
│       └── errors.ts
├── tests/
│   ├── unit.test.ts
│   └── api.test.ts
├── scripts/
│   ├── 404browser.service
│   ├── smoke-test.sh
│   └── verify-png.mjs             # Screenshot PNG structure verification
├── screenshots/                   # Local PNG output (gitignored)
├── logs/                          # Reserved for optional external log capture (gitignored)
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
├── tsconfig.test.json
└── README.md
```

## Technology stack

| Component | Technology |
| --- | --- |
| Runtime | Node.js 22 LTS or newer |
| Language | TypeScript, ES modules, strict mode |
| HTTP framework | Fastify 5 |
| Browser automation | Playwright |
| Browser engine | Chromium (headless) |
| Validation | Zod 4 |
| Logging | Pino through the Fastify logger |
| Package manager | npm |
| Process management | systemd |
| Tests | Node.js test runner with `tsx` |

## Installation

### Debian 13 (trixie) host

Install Node.js 22 LTS or newer, build tools and Chromium dependencies:

```bash
sudo apt-get update
sudo apt-get install -y curl ca-certificates git

# Node.js 22 LTS from NodeSource. If that script does not support your
# release yet, use the official Node.js linux-x64 binary archive instead.
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version    # v22.x or newer
```

Install the project and Chromium:

```bash
# From the project directory
npm ci

# Installs required Linux libraries with apt and the Playwright Chromium build.
sudo npx playwright install --with-deps chromium
```

If you already installed the Linux libraries, this is enough:

```bash
npx playwright install chromium
```

The browser is stored in the Playwright cache (`~/.cache/ms-playwright` by default). Set `PLAYWRIGHT_BROWSERS_PATH` to use a shared location. The service unit uses `/opt/404browser/ms-playwright`.

Playwright downloads the Chromium headless shell, Chromium and FFmpeg for Chromium. If the host cannot download from the Playwright CDN, install the packages on a staging machine and copy the browser cache.

### Verify the installation

```bash
npm run typecheck
npm run build
npm test
```

The tests launch real headless Chromium sessions against a local fixture server. They do not call external websites.

## Configuration

Copy the example file and create strong API keys:

```bash
cp .env.example .env
openssl rand -hex 32     # run once per key; join multiple keys with commas
chmod 600 .env
```

Edit `.env`. Never commit it. The server loads `.env` from its working directory at startup. Existing process environment variables take precedence.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | No | `production` | `production`, `development` or `test`. |
| `PORT` | No | `3000` | HTTP listen port, `1`–`65535`. |
| `HOST` | No | `0.0.0.0` | HTTP bind address. Use `127.0.0.1` behind a reverse proxy. |
| `API_KEYS` | **Yes** | – | Comma-separated API keys. Empty entries are ignored; keys must not contain whitespace. Duplicate keys are removed. |
| `MAX_SESSIONS` | No | `5` | Maximum concurrent sessions across all clients. |
| `SESSION_IDLE_TIMEOUT` | No | `900000` | Idle session lifetime in milliseconds. Cleanup runs periodically and removes expired sessions. |
| `NAVIGATION_TIMEOUT` | No | `30000` | Navigation timeout in milliseconds. |
| `ACTION_TIMEOUT` | No | `10000` | Interaction and screenshot timeout in milliseconds. |
| `SCREENSHOT_DIR` | No | `./screenshots` | Directory for PNG screenshots. Resolved to an absolute path at startup. |
| `SCREENSHOT_MAX_AGE` | No | `86400000` | Screenshot retention in milliseconds. |
| `LOG_LEVEL` | No | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. |
| `RATE_LIMIT_MAX` | No | `120` | Requests per API key per rate-limit window. Unauthenticated requests get separate buckets. |
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | Rate-limit window in milliseconds. |
| `CONTENT_MAX_CHARS` | No | `20000` | Maximum visible text characters returned by the content endpoint (`format=text`). |
| `HTML_MAX_CHARS` | No | `100000` | Maximum characters returned by the content endpoint with `format=html`. Range 500–1,000,000. |
| `NETWORK_BUFFER_CAPACITY` | No | `500` | Per-session network capture buffer size in entries. Range 10–10,000. |
| `CONSOLE_BUFFER_CAPACITY` | No | `500` | Per-session console capture buffer size in entries. Range 10–10,000. |
| `MAX_SETTLE_MS` | No | `3000` | Maximum allowed `settleMs` navigation option in milliseconds. Range 0–30,000. |
| `SCREENSHOT_MAX_BYTES` | No | `5242880` | Maximum PNG size per screenshot (5 MiB default). |
| `TRUST_PROXY` | No | `false` | Set `true` only when a trusted reverse proxy is the only route to the API. Used for client IP handling. |
| `CHROMIUM_NO_SANDBOX` | No | `false` | Disables the Chromium sandbox. Leave `false` on a normal Linux host. Use `true` only when the host cannot run Chromium's sandbox. |

Additional fixed safety limits: request bodies are limited to 64 KiB; a full-page screenshot must be at most 16,384 pixels wide, 16,384 pixels high and 40,000,000 pixels in area; timed waits accept 1–30,000 ms and are additionally capped by `ACTION_TIMEOUT`; page detail collections are capped at 100 links, 100 images, 100 scripts, 50 forms and 50 inputs per form, with every string limited in length.

Startup validation fails with a clear message when a value is missing or invalid. Error messages contain variable names and rules, not values. API keys are converted to SHA-256 digests during configuration loading; raw keys are not kept in the config object.

## Development

```bash
cp .env.example .env
# Edit .env and set a real API key and other values.
npm run dev
```

`npm run dev` uses `tsx watch`. The server loads `.env`, starts the proxy and Chromium, then listens. Check it from another terminal:

```bash
curl -sS http://127.0.0.1:3000/health
```

Other scripts:

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run from TypeScript with reload on file changes. |
| `npm run typecheck` | Strict TypeScript check for source and tests. |
| `npm run build` | Compile `src/` to `dist/`. |
| `npm start` | Run the compiled `dist/server.js`. |
| `npm test` | Run unit and API integration tests. |
| `npm run test:unit` | Unit tests only, no browser launch. |
| `npm run test:api` | API tests with real Chromium and a local fixture server. |
| `npm run browser:install` | Download Playwright Chromium. |

## Production deployment on Debian 13

Before deployment, confirm that your hosting provider permits a browser-automation workload and a public API. Confirm that outbound HTTP/HTTPS access is allowed. Do not configure 404Browser as an open traffic relay for arbitrary non-HTTP protocols.

### 1. Create the service user and install the application

```bash
sudo useradd --system --user-group --create-home --home-dir /var/lib/404browser --shell /usr/sbin/nologin 404browser
sudo mkdir -p /opt/404browser
sudo chown "$USER":"$USER" /opt/404browser
# Put the project in /opt/404browser, for example with git clone or rsync.
# Then:
cd /opt/404browser
```

Install production dependencies, Chromium and Linux libraries. Installing the browser under `/opt/404browser/ms-playwright` makes it readable by the service user:

```bash
sudo npm ci
sudo env PLAYWRIGHT_BROWSERS_PATH=/opt/404browser/ms-playwright \
  npx playwright install --with-deps chromium
sudo npm run build
sudo npm prune --omit=dev
```

The service unit sets `PLAYWRIGHT_BROWSERS_PATH=/opt/404browser/ms-playwright`.

### 2. Configure and set permissions

```bash
sudo cp .env.example .env
sudo chown root:404browser .env
sudo chmod 640 .env
sudo editor .env
```

Set at least:

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
API_KEYS=<long-random-key>,<optional-second-key>
```

Set `HOST=127.0.0.1` when a reverse proxy on the same machine terminates HTTPS. Bind to `0.0.0.0` only when clients connect over a trusted private network with firewall protection.

Set ownership so the application files are read-only to the service, while the screenshot directory is writable:

```bash
sudo chown -R root:404browser /opt/404browser
sudo chmod -R g+rX,o-rwx /opt/404browser
sudo chmod -R g+w /opt/404browser/screenshots /opt/404browser/logs
```

### 3. Install the systemd service

```bash
sudo cp scripts/404browser.service /etc/systemd/system/404browser.service
sudo systemctl daemon-reload
sudo systemctl enable --now 404browser
sudo systemctl status 404browser --no-pager
```

The unit runs as user `404browser`, loads `/opt/404browser/.env`, restarts on failure after 3 seconds, and sends `SIGTERM` on stop. The server closes all browser contexts, closes Chromium, stops the egress proxy and exits cleanly.

Logs go to the systemd journal:

```bash
journalctl -u 404browser -f
journalctl -u 404browser -n 100 --no-pager
```

Request logs are JSON and do not include API keys or authorization headers.

### 4. Put the API behind HTTPS

Expose only the reverse proxy to the internet. Keep `127.0.0.1:3000` and all Chromium ports private.

Example Caddy configuration (`/etc/caddy/Caddyfile`) with automatic TLS:

```text
browser.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000
}
```

Or with Nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name browser.example.com;

    ssl_certificate     /etc/letsencrypt/live/browser.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/browser.example.com/privkey.pem;

    client_max_body_size 64k;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

When the proxy is the only route to the API, set `HOST=127.0.0.1` and `TRUST_PROXY=true` in `.env`, then reload the service:

```bash
sudo systemctl restart 404browser
```

With a firewall, allow inbound SSH and HTTPS (and HTTP only if it redirects to HTTPS). Do not open the API port or any browser debugging port.

### 5. Update procedure

```bash
cd /opt/404browser
sudo git pull
sudo npm ci
sudo env PLAYWRIGHT_BROWSERS_PATH=/opt/404browser/ms-playwright npx playwright install chromium
sudo npm run build
sudo npm prune --omit=dev
sudo chown -R root:404browser /opt/404browser
sudo chmod -R g+rX,o-rwx /opt/404browser
sudo chmod -R g+w /opt/404browser/screenshots /opt/404browser/logs
sudo systemctl restart 404browser
```

All active sessions end on restart. Sessions and the screenshot ownership index are in memory.

## Authentication and rate limiting

Every `/v1` route requires:

```http
Authorization: Bearer YOUR_API_KEY
```

`GET /health` is available without authentication and does not use the API rate limiter.

- Configured keys are split on commas, trimmed, deduplicated and hashed with SHA-256 at startup.
- Supplied keys are hashed and compared with `crypto.timingSafeEqual` against every configured digest.
- Each key maps to a client identity such as `client_0123456789abcdef` derived from the digest. This identity owns sessions and screenshots.
- A key is not a session credential by itself: requests need both a valid API key and a session owned by that key.
- A session owned by a different key is reported as `SESSION_NOT_FOUND`.
- Raw keys are never logged, returned in responses or stored in session objects.
- Rate limiting uses a fixed window per client. The limiter is in memory and local to one process. Responses include `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`. A limited request gets `429 RATE_LIMITED` with `Retry-After`.
- Missing or invalid credentials share one bucket per source IP, so rotating fake keys does not create new quotas and unauthenticated traffic cannot consume a valid client's quota. Set `TRUST_PROXY=true` only behind a trusted proxy so the source IP is accurate.

Rotate a key by changing `API_KEYS` and restarting. Sessions created with the old key expire or are removed on restart. Per-key permissions are not implemented in V1; the hashed client identity and per-key buckets provide the extension point.

## REST API

Base URL in examples:

```bash
export BASE_URL="http://127.0.0.1:3000"
export API_KEY="replace-with-a-real-key"
```

All request bodies are JSON with `Content-Type: application/json`. Responses are JSON unless noted. Successful responses use `success: true`; errors use the envelope in [Error handling](#error-handling).

### Endpoint summary

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | No | Service and browser health. |
| `GET` | `/v1/metrics` | Yes | Basic operational metrics. |
| `POST` | `/v1/sessions` | Yes | Create a browser session. |
| `GET` | `/v1/sessions` | Yes | List active sessions for the caller's key. |
| `GET` | `/v1/sessions/:id` | Yes | Get session metadata. |
| `DELETE` | `/v1/sessions/:id` | Yes | Close a session and its browser context. |
| `POST` | `/v1/sessions/:id/navigate` | Yes | Navigate the session page. |
| `GET` | `/v1/sessions/:id/page` | Yes | Inspect page state and metadata (`details=true` adds capped DOM collections). |
| `GET` | `/v1/sessions/:id/content` | Yes | Read limited visible text (`format=text`, default) or bounded HTML (`format=html`). |
| `GET` | `/v1/sessions/:id/network` | Yes | Read captured network activity for the session. |
| `GET` | `/v1/sessions/:id/console` | Yes | Read captured console output for the session. |
| `POST` | `/v1/sessions/:id/interact` | Yes | Run a structured browser interaction. |
| `POST` | `/v1/sessions/:id/screenshot` | Yes | Capture a PNG screenshot. |
| `GET` | `/v1/screenshots/:filename` | Yes | Download a screenshot owned by the caller's key. |
| `GET` | `/v1/agent/tools` | Yes | Discover agent tools and JSON schemas. |
| `POST` | `/v1/agent/execute` | Yes | Execute one agent tool. |

### Health

`GET /health` — no authentication.

```bash
curl -sS "$BASE_URL/health"
```

```json
{
  "status": "ok",
  "service": "404Browser",
  "browser": "connected",
  "uptime": 120
}
```

`uptime` is in seconds. If Chromium is disconnected, starting or restarting, the response is `503` with `"status": "degraded"` and `"browser": "disconnected"` or `"starting"`.

### Metrics

`GET /v1/metrics`

```bash
curl -sS "$BASE_URL/v1/metrics" -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "activeSessions": 1,
    "maxSessions": 5,
    "browser": "connected",
    "uptime": 120,
    "totalSessionsCreated": 7
  }
}
```

`activeSessions` is the current session count across all clients, including contexts that are closing. No client identifiers, API keys or session IDs are exposed.

### Create a session

`POST /v1/sessions`

The body is optional; send `{}` when using defaults. Unknown fields are rejected.

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `viewport.width` | Integer | `1280` | `320`–`3840` pixels. |
| `viewport.height` | Integer | `720` | `240`–`2160` pixels. |
| `locale` | String | `en-US` | Language tag such as `en-US` or `de-DE`. |
| `timezone` | String | `UTC` | IANA time zone such as `America/New_York`. |
| `userAgent` | String | Playwright Chromium default | Single line, up to 512 characters. |
| `colorScheme` | String | `light` | `light` or `dark`. |
| `captureNetwork` | Boolean | `true` | Record network activity for `GET /v1/sessions/:id/network`. |
| `captureConsole` | Boolean | `true` | Record console output for `GET /v1/sessions/:id/console`. |

```bash
curl -sS -X POST "$BASE_URL/v1/sessions" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"viewport":{"width":1365,"height":768},"locale":"en-US","colorScheme":"light"}'
```

`201 Created`:

```json
{
  "success": true,
  "session": {
    "id": "3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00",
    "status": "active",
    "createdAt": 1730000000000,
    "lastActivityAt": 1730000000000
  }
}
```

The session starts on `about:blank`. The maximum concurrent session limit applies across all API keys. When full, the response is `429 SESSION_LIMIT_REACHED`.

For the examples below, capture the session ID in a shell variable:

```bash
SESSION_ID=$(curl -sS -X POST "$BASE_URL/v1/sessions" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).session.id')
echo "$SESSION_ID"
```

### List sessions

`GET /v1/sessions` — returns active sessions owned by the authenticated key, oldest first.

```bash
curl -sS "$BASE_URL/v1/sessions" -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "sessions": [
      {
        "id": "3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00",
        "status": "active",
        "createdAt": 1730000000000,
        "lastActivityAt": 1730000050000
      }
    ],
    "count": 1
  }
}
```

### Get session metadata

`GET /v1/sessions/:id`

```bash
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID" -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "session": {
      "id": "3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00",
      "status": "active",
      "createdAt": 1730000000000,
      "lastActivityAt": 1730000050000
    }
  }
}
```

Reading session metadata does not refresh the idle timer. Browser operations do.

### Close a session

`DELETE /v1/sessions/:id`

```bash
curl -sS -X DELETE "$BASE_URL/v1/sessions/$SESSION_ID" \
  -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "id": "3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00",
    "closed": true
  }
}
```

Closing releases the browser context, frees a session slot and invalidates the session ID. Existing screenshots from the session remain until their retention time expires.

### Navigate

`POST /v1/sessions/:id/navigate`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `url` | String | required | `http://` or `https://` URL, up to 2048 characters. |
| `waitUntil` | String | `domcontentloaded` | `load`, `domcontentloaded`, `networkidle` or `commit`. |
| `settleMs` | Integer | `0` | Wait this many milliseconds after the navigation condition completes, for late XHRs and SPA rendering. Capped at `MAX_SETTLE_MS` (default 3000); larger values return `400 INVALID_REQUEST` before any navigation. |

```bash
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/navigate" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com","waitUntil":"domcontentloaded"}'
```

```json
{
  "success": true,
  "url": "https://example.com/",
  "title": "Example Domain",
  "status": 200
}
```

`url` is the final URL after redirects. `NAVIGATION_TIMEOUT` controls the timeout. Redirects are allowed only when every redirect target passes the same destination checks. A request timeout returns `504 NAVIGATION_TIMEOUT`; other load failures return `502 NAVIGATION_FAILED`; a blocked destination returns `403 DESTINATION_BLOCKED`.

### Inspect the page

`GET /v1/sessions/:id/page`

```bash
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/page" \
  -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "url": "https://example.com/",
    "title": "Example Domain",
    "readyState": "complete",
    "metadata": {
      "description": null,
      "language": null,
      "charset": "UTF-8",
      "canonical": null,
      "viewport": { "width": 1365, "height": 768 },
      "metaTags": []
    },
    "stats": {
      "links": 1,
      "images": 0,
      "forms": 0,
      "inputs": 0,
      "buttons": 0,
      "scrollX": 0,
      "scrollY": 0,
      "scrollWidth": 1365,
      "scrollHeight": 768
    }
  }
}
```

`metadata.metaTags` contains at most 50 entries with content limited to 1000 characters. `metadata.description` prefers a standard description meta tag and otherwise `og:description`.

#### Detailed page inspection

Add `details=true` to include capped, structured DOM collections:

```bash
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/page?details=true" \
  -H "Authorization: Bearer $API_KEY"
```

The response adds a `details` object to `data`:

```json
{
  "success": true,
  "data": {
    "url": "https://example.com/",
    "title": "Example Domain",
    "metadata": { "...": "same as the default response" },
    "stats": { "...": "same as the default response" },
    "details": {
      "documentUrl": "https://example.com/",
      "title": "Example Domain",
      "canonicalUrl": null,
      "description": null,
      "language": null,
      "viewport": { "width": 1365, "height": 768 },
      "readyState": "complete",
      "scrollWidth": 1365,
      "scrollHeight": 768,
      "links": [
        { "text": "More information...", "href": "https://www.iana.org/domains/example", "target": null }
      ],
      "images": [
        { "src": "https://example.com/logo.png", "alt": "Example logo", "naturalWidth": 256, "naturalHeight": 96 }
      ],
      "scripts": [
        { "src": "https://example.com/app.js", "type": "text/javascript", "inline": false },
        { "src": null, "type": null, "inline": true }
      ],
      "forms": [
        {
          "action": "https://example.com/search",
          "method": "get",
          "inputs": [
            { "name": "q", "type": "search", "placeholder": "Search" }
          ]
        }
      ]
    }
  }
}
```

Limits: 100 links, 100 images, 100 scripts, 50 forms and 50 inputs per form. All strings are length-capped and `null` when the attribute is missing. Only input **metadata** is collected — names, types and placeholders. Input **values**, passwords, authentication tokens and other user-entered data are never collected. This is not a full DOM serialization endpoint.

### Read page content

`GET /v1/sessions/:id/content`

```bash
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/content" \
  -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "url": "https://example.com/",
    "title": "Example Domain",
    "description": null,
    "language": null,
    "canonical": null,
    "text": "Example Domain\nThis domain is for use in documentation examples ...",
    "characters": 917,
    "totalCharacters": 917,
    "truncated": false,
    "maxCharacters": 20000
  }
}
```

`text` is rendered, visible text from `document.body.innerText`, with repeated blank lines collapsed. It is cut to `CONTENT_MAX_CHARS`; `truncated` is `true` when text was removed. `characters` is the returned length and `totalCharacters` is the normalized length before truncation.

#### HTML format

`GET /v1/sessions/:id/content?format=html`

```bash
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/content?format=html" \
  -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "url": "https://example.com/",
    "title": "Example Domain",
    "description": null,
    "language": null,
    "canonical": null,
    "html": "<html><head>...</head><body>...</body></html>",
    "totalCharacters": 4521,
    "truncated": true,
    "maxCharacters": 100000,
    "format": "html"
  }
}
```

Before serialization, the document is cloned and sanitized: all `<script>` elements are removed (script code is not content and frequently embeds tokens), and form field values — `value`, `checked`, `selected` attributes and `<textarea>` contents — are stripped. `totalCharacters` is the size of the sanitized document before truncation; `html` is cut to `HTML_MAX_CHARS` and `truncated` reports whether anything was removed.

**The returned HTML is untrusted page content.** Never parse or execute it as markup in a trusted context; sanitize it again on the client side if you must render it. The endpoint stays read-only: no scripts run, no page evaluation is exposed, and no filesystem or arbitrary JavaScript access exists.

### Network activity

`GET /v1/sessions/:id/network` — captured browser network activity for the session.

Network capture is enabled by default (`captureNetwork: true` at session creation) and uses Playwright's passive request lifecycle events, so it never blocks page execution.

| Query parameter | Type | Notes |
| --- | --- | --- |
| `type` | Comma list | Resource types: `document`, `stylesheet`, `script`, `image`, `font`, `xhr`, `fetch`, `media`, `websocket`, `other`. |
| `method` | Comma list | HTTP methods, case-insensitive, e.g. `method=get,post`. |
| `status` | Comma list | HTTP status codes, e.g. `status=200,404`. |
| `failed` | `true`/`false` | Only failed (or only non-failed) requests. |
| `limit` | Integer | Maximum entries to return, 1–1000. |
| `since` | Integer | Only entries with `timestamp` strictly greater than this epoch-milliseconds value. |
| `clear` | `true`/`false` | `true` returns the current entries one last time and then empties the buffer. |

```bash
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/network?type=xhr,fetch&limit=100" \
  -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "sessionId": "3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00",
    "count": 2,
    "total": 2,
    "requests": [
      {
        "id": "b9c1d2e3-4f5a-6b7c-8d9e-0f1a2b3c4d5e",
        "url": "https://api.example.com/v1/feed",
        "method": "GET",
        "resourceType": "fetch",
        "timestamp": 1730000000000,
        "status": 200,
        "statusText": "OK",
        "responseAt": 1730000000142,
        "durationMs": 142,
        "failed": false,
        "failureReason": null,
        "redirected": false,
        "redirectUrl": null
      }
    ],
    "truncated": false,
    "cleared": false
  }
}
```

Semantics and limits:

- Each record has a unique `id`; requests and responses are joined by Playwright's request object, so there are no duplicate records for one request.
- Requests that never receive a response keep `status: null` and `durationMs: null`.
- Redirects: the redirect hop keeps `status` 3xx, `redirected: true` and `redirectUrl` set to the (redacted) `Location` target; the browser then records the followed request as its own entry.
- `total` counts entries matching the filters before `limit` is applied; `truncated` is `true` when `limit` removed entries.
- The buffer is bounded (`NETWORK_BUFFER_CAPACITY`, default 500). When full, the oldest entries are dropped first. `total` and `truncated` still reflect the buffer, so dropped history is not silently hidden: an entry dropped by capacity is simply no longer present.
- Requests that the egress proxy blocked never appear, because they never reach the network layer; blocked navigation attempts are reported by the navigate endpoint itself.

**Never captured:** cookies, authorization headers, API keys, request bodies and response bodies. URLs are redacted before storage: query parameters with sensitive names (`token`, `access_token`, `api_key`, `password`, `session`, signatures and similar) are replaced with `REDACTED`, and embedded credentials in the URL are removed. Response-body interception and unrestricted traffic dumping are intentionally not implemented.

With `captureNetwork: false` the endpoint returns an empty result (`count: 0`) instead of an error, so scripts do not need to branch on session options.

### Console output

`GET /v1/sessions/:id/console` — captured console messages, page errors and uncaught exceptions.

Console capture is enabled by default (`captureConsole: true` at session creation) and is passive: it never interferes with the page.

| Query parameter | Type | Notes |
| --- | --- | --- |
| `level` | Comma list | Levels: `log`, `info`, `warn`, `error`, `debug`, `pageerror`. |
| `limit` | Integer | Maximum entries to return, 1–1000. |
| `since` | Integer | Only entries with `timestamp` strictly greater than this epoch-milliseconds value. |
| `clear` | `true`/`false` | `true` returns the current entries one last time and then empties the buffer. |

```bash
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/console?level=error,warn&limit=50" \
  -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "sessionId": "3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00",
    "count": 2,
    "total": 2,
    "entries": [
      {
        "id": "c1d2e3f4-a5b6-7c8d-9e0f-1a2b3c4d5e6f",
        "level": "error",
        "text": "Failed to fetch",
        "timestamp": 1730000000000,
        "url": "https://example.com/",
        "stack": null
      }
    ],
    "truncated": false,
    "cleared": false
  }
}
```

`pageerror` entries are uncaught JavaScript exceptions; `stack` is included when Playwright provides one, with sensitive query parameters redacted. Message text is length-capped. The buffer is bounded (`CONSOLE_BUFFER_CAPACITY`, default 500, oldest entries dropped). With `captureConsole: false` the endpoint returns an empty result.

Both observability endpoints enforce session ownership: a key that did not create the session receives `404 SESSION_NOT_FOUND`, and buffers are strictly per-session — sessions never see each other's network or console history.

### Interact

`POST /v1/sessions/:id/interact`

| `action` | Fields | Behavior |
| --- | --- | --- |
| `click` | `selector` | Click the first element matching the Playwright selector. |
| `fill` | `selector`, `value` | Replace an input or text area value. |
| `type` | `selector`, `text` | Click the element and type text one character at a time. |
| `select` | `selector`, `values` | Select one or more option values in a `<select>`. |
| `press` | `key`, optional `selector` | Press a keyboard key on the element, or on the page when no selector is given. |
| `scroll` | optional `selector`, `deltaX`, `deltaY` | Scroll the element into view, or scroll the window by `deltaX` / `deltaY` (default `deltaY` is 600). |
| `wait` | `selector`, optional `state` — or `duration` | Either wait for an element (`attached`, `detached`, `visible` (default) or `hidden`) or a timed wait. `duration` is an integer 1–30,000 ms and must not exceed `ACTION_TIMEOUT`; `selector` and `duration` are mutually exclusive and exactly one is required. |

Unknown actions and extra fields are rejected. There is no JavaScript evaluation action. Each action uses `ACTION_TIMEOUT`. A selector that matches multiple elements returns `INTERACTION_FAILED`.

```bash
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/interact" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"action":"fill","selector":"input[name=q]","value":"browser automation"}'
```

```json
{
  "success": true,
  "data": {
    "action": "fill",
    "selector": "input[name=q]",
    "url": "https://example.com/",
    "completed": true
  }
}
```

Other actions add relevant fields: `selected` for `select`, `key` for `press`, `state` for `wait` (selector-based), `duration` and `elapsedMs` for a timed wait (the actual elapsed milliseconds), and `scrollX` / `scrollY` for `scroll`. A timed wait does not run page JavaScript; it is a plain server-side timer that also rejects early if the page closes.

```bash
# Click
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/interact" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"action":"click","selector":"button.submit"}'

# Select an option
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/interact" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"action":"select","selector":"#color","values":["green"]}'

# Wait for an element, then scroll down
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/interact" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"action":"wait","selector":"#bottom","state":"visible"}'

# Timed wait for late XHR or SPA rendering, no selector needed
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/interact" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"action":"wait","duration":2000}'

curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/interact" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"action":"scroll","deltaY":600}'
```

### Screenshots

`POST /v1/sessions/:id/screenshot`

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `fullPage` | Boolean | `false` | `true` captures the whole page; `false` captures the viewport. |
| `type` | String | `png` | Only `png` is supported. |

```bash
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/screenshot" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"fullPage":true}'
```

`201 Created`:

```json
{
  "success": true,
  "data": {
    "screenshot": {
      "url": "/v1/screenshots/3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00-2d3f4b5c-6d7e-4f80-91a2-b3c4d5e6f708.png",
      "filename": "3f0c8a1e-5d65-4f6e-9a5e-6a3c2b1d9f00-2d3f4b5c-6d7e-4f80-91a2-b3c4d5e6f708.png",
      "width": 1365,
      "height": 2400,
      "sizeBytes": 38210,
      "fullPage": true,
      "createdAt": 1730000060000
    }
  }
}
```

`url` is relative to the API base URL. Download it with the same API key:

```bash
SHOT_URL=$(curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/screenshot" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"fullPage":false}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).data.screenshot.url')

curl -sS "$BASE_URL$SHOT_URL" \
  -H "Authorization: Bearer $API_KEY" \
  -o screenshot.png
```

Files are written to `SCREENSHOT_DIR` with mode `0640`. Only the key that captured a screenshot can download it; other keys get `404 SCREENSHOT_NOT_FOUND`. A cleanup timer deletes files older than `SCREENSHOT_MAX_AGE` (and orphaned PNG files from earlier runs). A screenshot larger than `SCREENSHOT_MAX_BYTES`, or a full page beyond the fixed dimension/area limits, returns `413 SCREENSHOT_TOO_LARGE`.

### Agent tools discovery

`GET /v1/agent/tools`

```bash
curl -sS "$BASE_URL/v1/agent/tools" -H "Authorization: Bearer $API_KEY"
```

```json
{
  "success": true,
  "data": {
    "tools": [
      {
        "name": "browser_navigate",
        "description": "Navigate the session page to a public http or https URL. Returns the final URL, page title and HTTP status. Optional argument: waitUntil (load, domcontentloaded, networkidle, commit).",
        "requiresSession": true,
        "inputSchema": {
          "type": "object",
          "properties": {
            "url": { "type": "string", "minLength": 1, "maxLength": 2048 },
            "waitUntil": { "type": "string", "enum": ["load", "domcontentloaded", "networkidle", "commit"] }
          },
          "required": ["url"],
          "additionalProperties": false
        }
      }
    ]
  }
}
```

`inputSchema` is generated from the same strict Zod schema used for execution. `additionalProperties` is always `false`.

### Agent tool execution

`POST /v1/agent/execute`

```bash
curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_navigate\",\"arguments\":{\"url\":\"https://example.com\"}}"
```

```json
{
  "success": true,
  "tool": "browser_navigate",
  "result": {
    "url": "https://example.com/",
    "title": "Example Domain",
    "status": 200
  }
}
```

- `sessionId` is a top-level field. It is required for every tool except `browser_create_session`, which rejects it.
- `arguments` must be a JSON object that matches the tool's `inputSchema`. Unknown tools return `400 UNKNOWN_TOOL`; invalid arguments return `400 INVALID_TOOL_ARGUMENTS`.
- `browser_create_session` executes without a session ID and returns session metadata; use `result.id` for later calls.
- Tools are bound to the authenticated key. A session created by another key is treated as missing.
- The registry is fixed and does not evaluate code, run shell commands or call an LLM.

## Agent tools

| Tool | `sessionId` | Arguments | Result |
| --- | --- | --- | --- |
| `browser_create_session` | Not allowed | Optional `viewport`, `locale`, `timezone`, `userAgent`, `colorScheme` (same as `POST /v1/sessions`) | Session metadata `{ id, status, createdAt, lastActivityAt }` |
| `browser_navigate` | Required | `url`, optional `waitUntil` | `{ url, title, status }` |
| `browser_inspect` | Required | None | `{ page, content }` — the page and content objects from the inspection endpoints |
| `browser_get_network` | Required | Optional `type` (comma list), `method` (comma list), `failed`, `limit` (1–1000), `clear` | Network log result: `{ sessionId, count, total, requests, truncated, cleared }` |
| `browser_get_console` | Required | Optional `level` (comma list), `limit` (1–1000), `clear` | Console log result: `{ sessionId, count, total, entries, truncated, cleared }` |
| `browser_inspect_details` | Required | None | Page inspection result with a `details` object (capped links, images, scripts, forms) |
| `browser_get_html` | Required | None | `{ html, totalCharacters, truncated, maxCharacters, format }` — bounded, sanitized, untrusted page HTML |
| `browser_click` | Required | `selector` | Interaction result for a click |
| `browser_fill` | Required | `selector`, `value` | Interaction result for a fill |
| `browser_screenshot` | Required | Optional `fullPage`, `type: "png"` | `{ screenshot: { url, filename, width, height, sizeBytes, fullPage, createdAt } }` |
| `browser_close` | Required | None | `{ sessionId, closed: true }` |

Examples:

```bash
# Create a session through an agent tool
curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"tool":"browser_create_session","arguments":{"viewport":{"width":1280,"height":720}}}'

# Inspect the current page
curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_inspect\",\"arguments\":{}}"

# Observability tools: network activity, console output, DOM details, HTML
curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_get_network\",\"arguments\":{\"type\":\"xhr,fetch\",\"limit\":\"50\"}}"

curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_get_console\",\"arguments\":{\"level\":\"error\"}}"

curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_inspect_details\",\"arguments\":{}}"

curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_get_html\",\"arguments\":{}}"

# Fill an input, click a button, take a screenshot and close the session
curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_fill\",\"arguments\":{\"selector\":\"#email\",\"value\":\"agent@example.com\"}}"

curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_click\",\"arguments\":{\"selector\":\"#submit\"}}"

curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_screenshot\",\"arguments\":{\"fullPage\":false}}"

curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_close\",\"arguments\":{}}"
```

## Error handling

Failures always use one envelope:

```json
{
  "success": false,
  "error": {
    "code": "SESSION_NOT_FOUND",
    "message": "The requested browser session does not exist."
  }
}
```

Production responses never include stack traces or internal paths. Unknown server errors are logged and returned as `500 INTERNAL_ERROR`.

| HTTP | Code | Meaning |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR`, `INVALID_REQUEST`, `INVALID_URL` | Bad JSON, unknown/invalid fields, or an unparsable navigation URL. |
| `400` | `UNKNOWN_TOOL`, `INVALID_TOOL_ARGUMENTS` | Unknown agent tool or arguments that fail the tool schema. |
| `401` | `UNAUTHORIZED` | Missing or invalid Bearer API key. A `WWW-Authenticate` header is included. |
| `403` | `DESTINATION_BLOCKED` | Non-HTTP(S) protocol, embedded credentials, or a private/internal/blocked destination. |
| `404` | `NOT_FOUND`, `SESSION_NOT_FOUND`, `SCREENSHOT_NOT_FOUND` | Missing endpoint, session, or screenshot not owned by the caller. |
| `413` | `PAYLOAD_TOO_LARGE`, `SCREENSHOT_TOO_LARGE` | Request body over 64 KiB, screenshot over the byte limit, or full page too large to capture. |
| `422` | `INTERACTION_FAILED` | Selector matched multiple elements or the action could not be completed. |
| `429` | `SESSION_LIMIT_REACHED` | `MAX_SESSIONS` reached. |
| `429` | `RATE_LIMITED` | Client exceeded `RATE_LIMIT_MAX` in the current window. |
| `502` | `DNS_RESOLUTION_FAILED`, `NAVIGATION_FAILED`, `INSPECTION_FAILED` | Hostname did not resolve, page load failed, or inspection failed. |
| `503` | `BROWSER_UNAVAILABLE` | Chromium is restarting/unavailable or the context closed unexpectedly. `/health` also returns `503` when disconnected. |
| `504` | `NAVIGATION_TIMEOUT`, `ACTION_TIMEOUT`, `INSPECTION_TIMEOUT`, `SCREENSHOT_TIMEOUT` | Configured timeout expired. |
| `500` | `SCREENSHOT_FAILED`, `TOOL_EXECUTION_FAILED`, `INTERNAL_ERROR` | Unexpected server-side failure. |

## Security

### SSRF protection

Every navigation, subresource, redirect and proxy connection goes through the same guard. It blocks:

- Protocols other than `http:` and `https:`; URLs with embedded credentials.
- Hostnames `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`, similar private suffixes, and single-label hostnames.
- IPv4 loopback (`127.0.0.0/8`), private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), carrier-grade NAT (`100.64.0.0/10`), link-local and cloud metadata (`169.254.0.0/16`), unspecified and reserved ranges, multicast, documentation and benchmark ranges.
- IPv6 loopback and unspecified, unique-local (`fc00::/7`), link-local (`fe80::/10`), multicast, documentation, NAT64, Teredo/6to4 and other special-purpose prefixes. IPv4-mapped IPv6 addresses are checked against the IPv4 rules.
- Every address returned by DNS. If a hostname returns both public and private addresses, it is rejected.

Numeric host tricks such as `http://2130706433/` or `http://0x7f000001/` are normalized by the URL parser and then blocked as loopback. Requests are validated at three layers:

1. **Before navigation** for a clear `403 DESTINATION_BLOCKED` response.
2. **In the session request interceptor**, which covers redirects, subresources and later page requests and records blocked items for error reporting.
3. **In the egress proxy at connection time**, which repeats DNS validation and connects only to the validated IP. Chromium is launched with `--proxy-server=http://127.0.0.1:<port>` and `--proxy-bypass-list=<-loopback>`; it has no direct network path. HTTPS uses `CONNECT` after validation, so TLS remains end-to-end.

The test-only `allowPrivateNetwork` option is passed directly to `createApp` in tests and is not exposed by any environment variable or by `src/server.ts`.

For defense in depth, add provider or host firewall rules so the service cannot reach private ranges even if the application guard were bypassed. Do not place 404Browser on a network where it can reach sensitive internal services without those additional controls.

### Browser isolation and process safety

- One browser context per session; cookies, local storage and cache are not shared between contexts.
- Popups created by a page are closed. Dialogs are dismissed automatically. Downloads are disabled.
- Chromium is launched by Playwright with `--remote-debugging-pipe`; no TCP debugging port is opened or exposed.
- Chromium's own sandbox is enabled by default (`chromiumSandbox: true`). `CHROMIUM_NO_SANDBOX=true` is an explicit opt-out for incompatible hosts and reduces isolation.
- An unexpected Chromium disconnect invalidates all sessions, emits a warning and restarts Chromium with backoff (1 s up to 30 s). New session creation waits for, or retries, a running browser.
- On shutdown all contexts are closed before Chromium, the proxy is stopped and the process exits.

### Resource protection

- `MAX_SESSIONS`, idle timeout, navigation/action timeouts, request body limit, text/HTML content limits, screenshot byte limit and full-page dimension/area limits.
- Network and console capture use bounded per-session buffers (`NETWORK_BUFFER_CAPACITY`, `CONSOLE_BUFFER_CAPACITY`). Listeners are removed when a session closes, so closed sessions do not leak handlers or buffers.
- Sensitive URL query parameters are redacted before storage in the observability buffers and before any URL is returned or logged; URLs with embedded credentials are rejected at navigation time.
- Observability never captures cookies, authorization headers, API keys, request bodies or response bodies.
- Detailed page inspection returns input metadata only — names, types and placeholders — never values, passwords or tokens. The HTML format strips `<script>` elements and all form field values, and is documented as untrusted content.
- Screenshot filenames are server-generated; downloads require authentication and ownership. Files older than `SCREENSHOT_MAX_AGE` are deleted automatically.
- Rate limiting per API key and separate buckets for unauthenticated traffic.
- Pino redacts `authorization`, `cookie` and `set-cookie` headers. Request bodies and API keys are not logged.

### Usage boundaries

Use 404Browser only for authorized testing, browser automation and legitimate application workflows. It does not implement CAPTCHA solving, stealth plugins, fingerprint spoofing, authentication circumvention or website security evasion. A client with a valid API key can load public websites; protect keys and use HTTPS.

## Testing and smoke tests

```bash
npm test
```

The suite covers:

- Configuration validation and key hashing.
- API-key acceptance/rejection and non-secret client identities.
- Rate limiter behavior and HTTP `429 RATE_LIMITED`.
- SSRF address, scheme, hostname and IPv4-mapped IPv6 blocking.
- Server startup and `/health`.
- Session creation, listing, ownership isolation, concurrent limits and closure.
- Session isolation using per-context local storage.
- Navigation, local redirects, page/content inspection and text truncation.
- Network observability: fetch requests, failed requests, HTTP errors, redirects, XHR/fetch filtering, limits, buffer capacity, clearing, URL redaction and session isolation.
- Console observability: errors, warnings, info, uncaught page exceptions, filtering, clearing, buffer limits and session isolation.
- Detailed page inspection: links, images, inline and external scripts, forms, input metadata, missing attributes, collection limits and sensitive-input protection.
- HTML content format: sanitized output, size limits, truncation metadata and value stripping; text-format backward compatibility.
- Timed waits and `settleMs`: valid durations, invalid durations, maximum enforcement, selector-wait compatibility and timeout behavior.
- All interaction actions: fill, type, select, press, click, scroll, wait (selector and timed).
- Screenshot creation, authenticated download, ownership checks and automatic expiry.
- Agent observability tools (`browser_get_network`, `browser_get_console`, `browser_inspect_details`, `browser_get_html`) with ownership checks and strict arguments.
- PNG screenshot structure verification with `scripts/verify-png.mjs`.
- Agent tool discovery, strict argument validation, execution and close.
- Idle session cleanup with a short test timeout.
- Real browser disconnection, session invalidation and automatic restart.
- Blocked internal destinations through the production guard (`fixtureCounts.secret === 0`).

The API test uses a loopback fixture server and a test-only guard override. It does not use external websites. Chromium and its Linux dependencies must be installed first.

### Smoke-test script

With a server running and a valid API key:

```bash
API_KEY="your-real-api-key" BASE_URL="http://127.0.0.1:3000" ./scripts/smoke-test.sh
```

The script checks `/health`, authenticated metrics, session creation, navigation to `https://example.com` (override with `TARGET_URL`), page and content inspection, screenshot capture and download, agent tool discovery, agent navigation and agent session closure. It prints JSON responses and exits non-zero on failure.

### Screenshot PNG verification

`scripts/verify-png.mjs` verifies PNG files produced by the screenshot pipeline against the PNG specification without any new dependency: it parses the 8-byte signature, walks the chunk structure, validates every CRC, checks the IHDR fields (bit depth, color type, compression, filter and interlacing), decompresses the IDAT stream with Node's `zlib`, and checks the decompressed size against `width × height × bytesPerPixel`:

```bash
node scripts/verify-png.mjs screenshots/*.png
```

A V1.1 investigation of Playwright/Chromium screenshots found them standard-compliant: 8-bit RGB (color type 2), non-interlaced, valid chunk order and CRCs, and zlib streams that decode exactly with Node's `zlib` and render in Chromium. The tool that reported decode failures was therefore the problem, not 404Browser; the screenshot pipeline was left unchanged. If a downstream tool cannot decode a 404Browser PNG, check whether it rejects color type 2 (truecolor, no alpha) or lacks a complete zlib implementation.

### Manual curl walkthrough

```bash
export BASE_URL="http://127.0.0.1:3000"
export API_KEY="your-real-api-key"

# 1. Health without authentication
curl -sS "$BASE_URL/health"

# 2. Missing authentication must fail
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE_URL/v1/metrics"   # 401

# 3. Metrics with authentication
curl -sS "$BASE_URL/v1/metrics" -H "Authorization: Bearer $API_KEY"

# 4. Create a session and save its ID
SESSION_ID=$(curl -sS -X POST "$BASE_URL/v1/sessions" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"viewport":{"width":1365,"height":768},"locale":"en-US"}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).session.id')

# 5. Navigate to an authorized public test page
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/navigate" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com","waitUntil":"domcontentloaded"}'

# 6. Inspect the page and read limited content
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/page" -H "Authorization: Bearer $API_KEY"
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/page?details=true" -H "Authorization: Bearer $API_KEY"
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/content" -H "Authorization: Bearer $API_KEY"
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/content?format=html" -H "Authorization: Bearer $API_KEY"

# 6b. Observe network activity and console output
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/network?type=xhr,fetch&limit=50" -H "Authorization: Bearer $API_KEY"
curl -sS "$BASE_URL/v1/sessions/$SESSION_ID/console?level=error,warn" -H "Authorization: Bearer $API_KEY"

# 7. Interact: example.com has a link; the automated suite covers fill/type/select/scroll/wait
curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/interact" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"action":"click","selector":"a"}'

# 8. Capture a screenshot and download it with the same API key
SHOT_URL=$(curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/screenshot" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"fullPage":false}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).data.screenshot.url')
curl -sS "$BASE_URL$SHOT_URL" -H "Authorization: Bearer $API_KEY" -o screenshot.png
file screenshot.png

# 9. Discover and call an agent tool
curl -sS "$BASE_URL/v1/agent/tools" -H "Authorization: Bearer $API_KEY"
curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_inspect\",\"arguments\":{}}"

# 10. Close the session with an agent tool
curl -sS -X POST "$BASE_URL/v1/agent/execute" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d "{\"sessionId\":\"$SESSION_ID\",\"tool\":\"browser_close\",\"arguments\":{}}"
```

To test blocking, create a new session and try a private destination:

```bash
SESSION_ID=$(curl -sS -X POST "$BASE_URL/v1/sessions" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" -d '{}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).session.id')

curl -sS -X POST "$BASE_URL/v1/sessions/$SESSION_ID/navigate" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"url":"http://169.254.169.254/latest/meta-data/"}'   # 403 DESTINATION_BLOCKED

curl -sS -X DELETE "$BASE_URL/v1/sessions/$SESSION_ID" -H "Authorization: Bearer $API_KEY"
```

## Troubleshooting

### Chromium fails to launch: missing shared libraries

Typical error: `error while loading shared libraries: libglib-2.0.so.0`.

Install Chromium's Linux dependencies on Debian 13:

```bash
sudo npx playwright install --with-deps chromium
sudo apt-get install -y libglib2.0-0t64 libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libasound2t64 libpango-1.0-0 libcairo2 fonts-liberation
```

Package names can change between Debian releases; `npx playwright install-deps chromium` installs the correct set.

### Chromium fails because of the sandbox

Run the service as a non-root user. Check that unprivileged user namespaces are enabled on the host. If the host cannot run Chromium's sandbox, set `CHROMIUM_NO_SANDBOX=true` and restart. This lowers isolation; use it only on a trusted host and keep the SSRF guard and firewall rules in place. Do not run the whole service as root as a workaround.

### `/health` returns `503`

Chromium is disconnected, starting or restarting. Check `journalctl -u 404browser -n 100 --no-pager`. The server retries with backoff. If launch fails repeatedly, the log contains the launch error (commonly missing libraries).

### A public site returns `403 DESTINATION_BLOCKED`

The hostname may resolve to a private, loopback or reserved address, or use an unsupported protocol. This is intentional. The service is not a relay to internal networks. Sites behind split-horizon DNS that resolve to private IPs on this host are blocked.

### Requests fail with `429`

`RATE_LIMITED` means the per-key window quota is exhausted; check `Retry-After`. `SESSION_LIMIT_REACHED` means `MAX_SESSIONS` sessions are open; close one or raise the limit and restart. Idle sessions close automatically after `SESSION_IDLE_TIMEOUT`.

### Session disappears

Sessions close after the idle timeout, after an explicit close, when the browser disconnects, or on a service restart. Reading metadata does not keep a session alive; navigation, inspection, interaction and screenshots do.

### Screenshot download returns `404`

Screenshots expire after `SCREENSHOT_MAX_AGE`. The ownership index is in memory, so screenshots captured before a restart are not downloadable through the API even if their PNG files still exist; cleanup removes those files after the retention time. Use the same API key that captured the screenshot.

### Server exits at startup with a configuration error

The message names the invalid variable. Check that `.env` exists in the working directory, has permissions readable by the service user, and includes a non-empty `API_KEYS`. A key containing whitespace is rejected.

### npm tests cannot start Chromium

Install the browser and system dependencies first. Root containers and build sandboxes often lack Linux libraries even when the browser binary downloads successfully. The fix is `sudo npx playwright install --with-deps chromium` on a normal host.

## Known V1 limitations

- One shared Chromium process per 404Browser instance; no distributed workers or horizontal session sharing.
- Sessions and screenshot ownership records are in memory. A restart ends sessions and removes the download mapping for old screenshots.
- One tracked page per session. Popups are closed; multiple-tab automation is not supported.
- Network capture observes requests at the browser level. Requests blocked by the session interceptor or the egress proxy never appear in the network log — they are reported through navigation errors instead. Upstream connection failures surface as synthetic `502` responses from the loopback proxy, so `failed: true` records mostly originate from client-side aborts. WebSocket frames are not captured; only the handshake request appears with resource type `websocket`.
- Console capture records page-level console output and uncaught exceptions. Console output from workers, service workers or browser extensions is not captured.
- The HTML format strips `<script>` elements and form values, but cannot sanitize every possible secret a page embeds in markup (for example text nodes). Treat returned HTML as untrusted.
- `details=true` collections are capped; on very large pages, later links, images, scripts or forms are simply absent from the response.
- Timed waits and `settleMs` are bounded server-side timers; they do not run page JavaScript and cannot wait on arbitrary page conditions.
- Downloads, file uploads, PDF generation, JavaScript evaluation and arbitrary custom scripts are not supported. Plain WebSocket automation is not part of V1.
- Only HTTP and HTTPS navigation is allowed. Private, loopback and internal destinations are always blocked in production.
- `waitUntil: "networkidle"` can time out on pages with long-lived connections.
- Screenshots are PNG only, with fixed full-page dimension/area limits and the configured byte limit.
- Authentication is a static key list. Per-key permissions, key management endpoints, usage billing and persistent rate-limit state are not implemented.
- Rate limiting is fixed-window and per process, not a distributed limiter.
- Screenshot storage is local disk only. Use filesystem capacity monitoring and a suitable retention value.
- Pino request logs go to stdout and are captured by the systemd journal; the `logs/` directory is reserved for optional external capture.
- No CAPTCHA bypass, stealth mode, fingerprint spoofing or anti-bot evasion. Some websites may refuse headless browsers; that is outside V1 scope.
