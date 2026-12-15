import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp, type AppInstance } from "../src/app.js";
import { loadConfig } from "../src/config/env.js";

const KEY_A = "alpha_test_key_0123456789abcdef";
const KEY_B = "bravo_test_key_0123456789abcdef";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TEST_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>404Browser Test Page</title>
  <meta name="description" content="A local page used by 404Browser tests.">
  <link rel="canonical" href="http://example.test/test-page">
  <style>
    body { font-family: sans-serif; margin: 24px; }
    .spacer { height: 2200px; }
  </style>
</head>
<body>
  <h1 id="heading">404Browser Local Test Page</h1>
  <p id="visible-text">This is visible test text for inspection.</p>
  <p><a href="/test-page">Self link</a></p>
  <form id="demo-form" onsubmit="return false">
    <label for="email">Email</label>
    <input id="email" name="email" type="email">
    <label for="notes">Notes</label>
    <input id="notes" name="notes" type="text">
    <label for="color">Color</label>
    <select id="color" name="color">
      <option value="red">Red</option>
      <option value="green">Green</option>
      <option value="blue">Blue</option>
    </select>
    <button id="submit" type="button">Submit</button>
  </form>
  <p id="result" aria-live="polite">Nothing submitted yet.</p>
  <div class="spacer">spacer</div>
  <p id="bottom">Bottom of the test page.</p>
  <script>
    const email = document.getElementById("email");
    const notes = document.getElementById("notes");
    const color = document.getElementById("color");
    const result = document.getElementById("result");
    document.getElementById("submit").addEventListener("click", () => {
      result.textContent = "Submitted " + email.value + " / " + color.value + " / " + notes.value;
    });
    notes.addEventListener("keydown", (event) => {
      if (event.key === "Enter") result.textContent = "Enter pressed";
    });
  </script>
</body>
</html>`;

const LONG_HTML = `<!doctype html><html lang="en"><head><title>Long Page</title>
<meta name="description" content="A page with a large amount of text."></head>
<body><main id="long">${"lorem ipsum dolor sit amet ".repeat(1000)}</main></body></html>`;

const COUNTER_HTML = `<!doctype html><html lang="en"><head><title>Counter Page</title></head>
<body><h1>Isolation Counter</h1><p id="count">Visit count: 0</p>
<script>
  const key = "visit-count";
  const next = Number(window.localStorage.getItem(key) || "0") + 1;
  window.localStorage.setItem(key, String(next));
  document.getElementById("count").textContent = "Visit count: " + next;
</script></body></html>`;

const SECRET_HTML = `<!doctype html><html><head><title>Internal Secret</title></head><body><p>Internal secret data.</p></body></html>`;

const OBSERVABILITY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Observability Test Page</title>
  <meta name="description" content="A page that emits network activity and console output.">
</head>
<body>
  <h1>Observability</h1>
  <p id="status">idle</p>
  <img src="/logo.png" alt="Test logo">
  <a href="/test-page" target="_self">Test link</a>
  <a href="https://example.org/external">External link</a>
  <form action="/submit" method="post">
    <input name="email" type="email" placeholder="Email address">
    <input name="password" type="password" placeholder="Password">
    <input name="query" type="text" placeholder="Search query">
  </form>
  <script src="/app.js"></script>
  <script>console.log("structured log line");</script>
  <script>
    // Network requests with sensitive query parameters.
    fetch("/api/feed?token=SECRET_TOKEN_VALUE&page=2").then(
      (response) => response.text().then((text) => { document.getElementById("status").textContent = text; }),
      () => { document.getElementById("status").textContent = "feed failed"; },
    );
    // Aborted fetch: the browser cancels the request, which surfaces as a
    // requestfailed event (the egress proxy converts upstream errors into
    // HTTP 502 responses, so client-side aborts are the reliable failure path).
    const abortController = new AbortController();
    fetch("/api/fail", { signal: abortController.signal }).catch(() => { console.error("request to /api/fail failed"); });
    abortController.abort();
    fetch("/api/notfound").then(
      (response) => console.info("status " + response.status),
      () => undefined,
    );
    setTimeout(() => { console.warn("late warning"); }, 300);
    setTimeout(() => { throw new Error("uncaught page error from observability page"); }, 400);
  </script>
</body>
</html>`;

const SLOW_CONSOLE_HTML = `<!doctype html><html><head><title>Console Flood</title></head><body><div id="out"></div>
<script>
  for (let index = 0; index < 30; index += 1) {
    console.log("flood line " + index);
  }
</script></body></html>`;

type JsonRecord = Record<string, any>;

interface CallOptions {
  key?: string | null;
  payload?: unknown;
  headers?: Record<string, string>;
}

interface CallResult {
  statusCode: number;
  headers: Record<string, any>;
  json: JsonRecord;
  raw: Buffer;
}

interface SessionSummary {
  id: string;
  status: string;
  createdAt: number;
  lastActivityAt: number;
}

interface NetworkRecord {
  id: string;
  url: string;
  method: string;
  resourceType: string;
  status: number | null;
  statusText: string | null;
  failed: boolean;
  failureReason: string | null;
  redirected: boolean;
  redirectUrl: string | null;
  durationMs: number | null;
  timestamp: number;
}

interface ConsoleRecord {
  id: string;
  level: string;
  text: string;
  timestamp: number;
  url: string;
  stack: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, intervalMs = 200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return check();
}

async function call(instance: AppInstance, method: "GET" | "POST" | "DELETE", url: string, options: CallOptions = {}): Promise<CallResult> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.key !== null) {
    headers.authorization = `Bearer ${options.key ?? KEY_A}`;
  }

  let payload: string | undefined;
  if (options.payload !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(options.payload);
  }

  const response = await instance.app.inject({ method, url, headers, payload });
  const contentType = String(response.headers["content-type"] ?? "");
  const json: JsonRecord =
    contentType.includes("application/json") && response.body.length > 0
      ? (JSON.parse(response.body) as JsonRecord)
      : {};

  return {
    statusCode: response.statusCode,
    headers: response.headers as Record<string, any>,
    json,
    raw: response.rawPayload,
  };
}

async function createSession(instance: AppInstance, payload: JsonRecord = {}): Promise<SessionSummary> {
  const response = await call(instance, "POST", "/v1/sessions", { payload });
  assert.equal(response.statusCode, 201, JSON.stringify(response.json));
  assert.equal(response.json.success, true);
  return response.json.session as SessionSummary;
}

test("404Browser V1 API integration", async (t) => {
  const fixtureCounts = { secret: 0 };
  const fixtureServer = http.createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    const sendHtml = (statusCode: number, html: string): void => {
      response.writeHead(statusCode, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(html);
    };

    switch (requestUrl.pathname) {
      case "/test-page":
        sendHtml(200, TEST_PAGE_HTML);
        break;
      case "/long":
        sendHtml(200, LONG_HTML);
        break;
      case "/counter":
        sendHtml(200, COUNTER_HTML);
        break;
      case "/redirect":
        response.writeHead(302, { Location: "/test-page", "Cache-Control": "no-store" });
        response.end();
        break;
      case "/observability":
        sendHtml(200, OBSERVABILITY_HTML);
        break;
      case "/observability-redirect":
        response.writeHead(302, { Location: "/observability", "Cache-Control": "no-store" });
        response.end();
        break;
      case "/console-flood":
        sendHtml(200, SLOW_CONSOLE_HTML);
        break;
      case "/api/feed":
        response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        response.end(JSON.stringify({ items: ["one", "two", "three"] }));
        break;
      case "/api/fail":
        // Destroy the socket so the browser sees a network failure.
        response.destroy();
        return;
      case "/api/notfound":
        response.writeHead(404, { "Content-Type": "text/plain" });
        response.end("missing");
        break;
      case "/api/slow":
        setTimeout(() => {
          response.writeHead(200, { "Content-Type": "text/plain" });
          response.end("slow done");
        }, 500);
        break;
      case "/logo.png":
        response.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(1),
        });
        response.end("x");
        break;
      case "/app.js":
        response.writeHead(200, { "Content-Type": "application/javascript" });
        response.end("// external script");
        break;
      case "/secret":
        fixtureCounts.secret += 1;
        sendHtml(200, SECRET_HTML);
        break;
      case "/favicon.ico":
        response.writeHead(204);
        response.end();
        break;
      default:
        sendHtml(404, "<!doctype html><html><head><title>Not Found</title></head><body>Not Found</body></html>");
        break;
    }
  });

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "404browser-test-"));
  let main: AppInstance | undefined;
  let secure: AppInstance | undefined;

  try {
    await new Promise<void>((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
    const address = fixtureServer.address();
    assert.ok(address !== null && typeof address !== "string");
    const fixturePort = address.port;
    const baseUrl = `http://127.0.0.1:${fixturePort}`;

    const sharedEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      PORT: "3000",
      API_KEYS: `${KEY_A},${KEY_B}`,
      NAVIGATION_TIMEOUT: "10000",
      ACTION_TIMEOUT: "3000",
      LOG_LEVEL: "silent",
      RATE_LIMIT_MAX: "5000",
      RATE_LIMIT_WINDOW_MS: "60000",
      CONTENT_MAX_CHARS: "500",
      HTML_MAX_CHARS: "2000",
      CHROMIUM_NO_SANDBOX: "false",
    };

    const mainConfig = loadConfig({
      ...sharedEnv,
      MAX_SESSIONS: "2",
      SESSION_IDLE_TIMEOUT: "6000",
      SCREENSHOT_DIR: path.join(tempDir, "screenshots"),
      SCREENSHOT_MAX_AGE: "2000",
    });
    const secureConfig = loadConfig({
      ...sharedEnv,
      MAX_SESSIONS: "1",
      SESSION_IDLE_TIMEOUT: "60000",
      SCREENSHOT_DIR: path.join(tempDir, "screenshots-secure"),
      SCREENSHOT_MAX_AGE: "60000",
    });

    // The test-only network option permits the loopback fixture server. The
    // secure app uses the production guard and blocks loopback.
    main = await createApp({ config: mainConfig, logger: false, network: { allowPrivateNetwork: true } });
    secure = await createApp({ config: secureConfig, logger: false });

    const sessionA = await createSession(main, {
      viewport: { width: 1024, height: 768 },
      locale: "en-US",
      timezone: "UTC",
      colorScheme: "dark",
    });
    const sid = sessionA.id;

    await t.test("1. server starts and health endpoint works without authentication", async () => {
      const response = await call(main!, "GET", "/health", { key: null });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json.status, "ok");
      assert.equal(response.json.service, "404Browser");
      assert.equal(response.json.browser, "connected");
      assert.equal(typeof response.json.uptime, "number");
      assert.ok(response.json.uptime >= 0);
    });

    await t.test("2. invalid or missing API keys are rejected; valid keys are accepted", async () => {
      const missing = await call(main!, "GET", "/v1/metrics", { key: null });
      assert.equal(missing.statusCode, 401);
      assert.equal(missing.json.success, false);
      assert.equal(missing.json.error.code, "UNAUTHORIZED");
      assert.match(String(missing.headers["www-authenticate"]), /Bearer/);

      const wrong = await call(main!, "GET", "/v1/metrics", { key: "definitely-not-a-valid-key" });
      assert.equal(wrong.statusCode, 401);
      assert.equal(wrong.json.error.code, "UNAUTHORIZED");

      const wrongScheme = await call(main!, "GET", "/v1/metrics", {
        key: null,
        headers: { authorization: `Basic ${KEY_A}` },
      });
      assert.equal(wrongScheme.statusCode, 401);

      const metrics = await call(main!, "GET", "/v1/metrics");
      assert.equal(metrics.statusCode, 200);
      assert.equal(metrics.json.success, true);
      assert.equal(metrics.json.data.maxSessions, 2);
      assert.equal(metrics.json.data.browser, "connected");
      assert.equal(typeof metrics.json.data.activeSessions, "number");
      assert.equal(typeof metrics.json.data.totalSessionsCreated, "number");
      assert.equal(typeof metrics.json.data.uptime, "number");
      assert.equal(metrics.headers["ratelimit-limit"], "5000");

      const serialized = JSON.stringify(metrics.json);
      assert.equal(serialized.includes(KEY_A), false);
      assert.equal(serialized.includes(KEY_B), false);
      assert.equal(JSON.stringify(wrong.json).includes("definitely-not-a-valid-key"), false);
    });

    await t.test("3. browser session creation, retrieval and ownership work", async () => {
      const createResponse = await call(main!, "POST", "/v1/sessions", { payload: {} });
      assert.equal(createResponse.statusCode, 201);
      assert.equal(createResponse.json.success, true);
      assert.match(createResponse.json.session.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.equal(createResponse.json.session.status, "active");
      assert.equal(typeof createResponse.json.session.createdAt, "number");
      assert.equal(typeof createResponse.json.session.lastActivityAt, "number");

      const extraSession = createResponse.json.session as SessionSummary;
      const retrieved = await call(main!, "GET", `/v1/sessions/${extraSession.id}`);
      assert.equal(retrieved.statusCode, 200);
      assert.equal(retrieved.json.data.session.id, extraSession.id);
      assert.equal(retrieved.json.data.session.status, "active");

      const listA = await call(main!, "GET", "/v1/sessions");
      assert.equal(listA.statusCode, 200);
      assert.equal(listA.json.data.count, 2);
      assert.deepEqual(
        (listA.json.data.sessions as SessionSummary[]).map((session) => session.id),
        [sid, extraSession.id],
      );

      const listB = await call(main!, "GET", "/v1/sessions", { key: KEY_B });
      assert.equal(listB.statusCode, 200);
      assert.equal(listB.json.data.count, 0);
      assert.deepEqual(listB.json.data.sessions, []);

      const foreignGet = await call(main!, "GET", `/v1/sessions/${sid}`, { key: KEY_B });
      assert.equal(foreignGet.statusCode, 404);
      assert.equal(foreignGet.json.error.code, "SESSION_NOT_FOUND");

      const foreignDelete = await call(main!, "DELETE", `/v1/sessions/${sid}`, { key: KEY_B });
      assert.equal(foreignDelete.statusCode, 404);
      assert.equal(foreignDelete.json.error.code, "SESSION_NOT_FOUND");

      const closed = await call(main!, "DELETE", `/v1/sessions/${extraSession.id}`);
      assert.equal(closed.statusCode, 200);
      assert.equal(closed.json.data.closed, true);

      const afterClose = await call(main!, "GET", `/v1/sessions/${extraSession.id}`);
      assert.equal(afterClose.statusCode, 404);
      assert.equal(afterClose.json.error.code, "SESSION_NOT_FOUND");

      const metrics = await call(main!, "GET", "/v1/metrics");
      assert.equal(metrics.json.data.activeSessions, 1);
      assert.ok(metrics.json.data.totalSessionsCreated >= 2);

      const badViewport = await call(main!, "POST", "/v1/sessions", {
        payload: { viewport: { width: 10, height: 10 } },
      });
      assert.equal(badViewport.statusCode, 400);
      assert.equal(badViewport.json.error.code, "VALIDATION_ERROR");

      const unknownField = await call(main!, "POST", "/v1/sessions", { payload: { unknown: true } });
      assert.equal(unknownField.statusCode, 400);
      assert.equal(unknownField.json.error.code, "VALIDATION_ERROR");
    });

    await t.test("4. sessions are isolated from each other", async () => {
      const sessionB = await createSession(main!, { viewport: { width: 800, height: 600 } });

      for (let visit = 1; visit <= 2; visit += 1) {
        const nav = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
          payload: { url: `${baseUrl}/counter` },
        });
        assert.equal(nav.statusCode, 200, JSON.stringify(nav.json));
      }
      const contentA = await call(main!, "GET", `/v1/sessions/${sid}/content`);
      assert.equal(contentA.statusCode, 200);
      assert.match(contentA.json.data.text, /Visit count: 2/);
      assert.equal(contentA.json.data.title, "Counter Page");

      const navB = await call(main!, "POST", `/v1/sessions/${sessionB.id}/navigate`, {
        payload: { url: `${baseUrl}/counter` },
      });
      assert.equal(navB.statusCode, 200, JSON.stringify(navB.json));
      const contentB = await call(main!, "GET", `/v1/sessions/${sessionB.id}/content`);
      assert.equal(contentB.statusCode, 200);
      assert.match(contentB.json.data.text, /Visit count: 1/);

      const closeB = await call(main!, "DELETE", `/v1/sessions/${sessionB.id}`);
      assert.equal(closeB.statusCode, 200);
      assert.equal(closeB.json.data.closed, true);

      const goneB = await call(main!, "GET", `/v1/sessions/${sessionB.id}`);
      assert.equal(goneB.statusCode, 404);

      // Return session A to the test page for the following tests.
      const back = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: `${baseUrl}/test-page` },
      });
      assert.equal(back.statusCode, 200);
    });

    await t.test("5. navigation works and follows allowed redirects", async () => {
      const direct = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: `${baseUrl}/test-page`, waitUntil: "domcontentloaded" },
      });
      assert.equal(direct.statusCode, 200);
      assert.equal(direct.json.success, true);
      assert.equal(direct.json.url, `${baseUrl}/test-page`);
      assert.equal(direct.json.title, "404Browser Test Page");
      assert.equal(direct.json.status, 200);

      const redirected = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: `${baseUrl}/redirect`, waitUntil: "domcontentloaded" },
      });
      assert.equal(redirected.statusCode, 200, JSON.stringify(redirected.json));
      assert.equal(redirected.json.url, `${baseUrl}/test-page`);
      assert.equal(redirected.json.title, "404Browser Test Page");
      assert.equal(redirected.json.status, 200);

      const invalid = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: "not a valid url" },
      });
      assert.equal(invalid.statusCode, 400);
      assert.equal(invalid.json.error.code, "INVALID_URL");

      const blockedScheme = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: "file:///etc/passwd" },
      });
      assert.equal(blockedScheme.statusCode, 403);
      assert.equal(blockedScheme.json.error.code, "DESTINATION_BLOCKED");

      const badWait = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: `${baseUrl}/test-page`, waitUntil: "whenever" },
      });
      assert.equal(badWait.statusCode, 400);
      assert.equal(badWait.json.error.code, "VALIDATION_ERROR");
    });

    await t.test("6. page inspection returns metadata and limited visible text", async () => {
      const page = await call(main!, "GET", `/v1/sessions/${sid}/page`);
      assert.equal(page.statusCode, 200);
      const info = page.json.data;
      assert.equal(info.url, `${baseUrl}/test-page`);
      assert.equal(info.title, "404Browser Test Page");
      assert.ok(["interactive", "complete"].includes(info.readyState), `readyState=${info.readyState}`);
      assert.equal(info.metadata.description, "A local page used by 404Browser tests.");
      assert.equal(info.metadata.language, "en");
      assert.equal(info.metadata.charset, "UTF-8");
      assert.equal(info.metadata.canonical, "http://example.test/test-page");
      assert.equal(info.metadata.viewport.width, 1024);
      assert.equal(info.metadata.viewport.height, 768);
      assert.ok(info.metadata.metaTags.some((tag: JsonRecord) => tag.name === "description"));
      assert.equal(info.stats.forms, 1);
      assert.ok(info.stats.buttons >= 1);
      assert.ok(info.stats.inputs >= 2);
      assert.ok(info.stats.links >= 1);
      assert.ok(info.stats.scrollHeight >= 2200);
      assert.equal(typeof info.stats.scrollWidth, "number");

      const content = await call(main!, "GET", `/v1/sessions/${sid}/content`);
      assert.equal(content.statusCode, 200);
      const pageContent = content.json.data;
      assert.equal(pageContent.title, "404Browser Test Page");
      assert.equal(pageContent.url, `${baseUrl}/test-page`);
      assert.equal(pageContent.description, "A local page used by 404Browser tests.");
      assert.equal(pageContent.language, "en");
      assert.equal(pageContent.canonical, "http://example.test/test-page");
      assert.equal(pageContent.truncated, false);
      assert.equal(pageContent.maxCharacters, 500);
      assert.ok(pageContent.text.includes("This is visible test text for inspection."));
      assert.ok(pageContent.text.includes("404Browser Local Test Page"));
      assert.ok(pageContent.text.length <= 500);
      assert.equal(pageContent.characters, pageContent.text.length);
      assert.equal(pageContent.totalCharacters, pageContent.text.length);

      const longNav = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: `${baseUrl}/long`, waitUntil: "domcontentloaded" },
      });
      assert.equal(longNav.statusCode, 200, JSON.stringify(longNav.json));
      const longContent = await call(main!, "GET", `/v1/sessions/${sid}/content`);
      assert.equal(longContent.statusCode, 200);
      assert.equal(longContent.json.data.truncated, true);
      assert.equal(longContent.json.data.characters, 500);
      assert.equal(longContent.json.data.text.length, 500);
      assert.equal(longContent.json.data.maxCharacters, 500);
      assert.ok(longContent.json.data.totalCharacters > 500);

      const back = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        payload: { url: `${baseUrl}/test-page`, waitUntil: "domcontentloaded" },
      });
      assert.equal(back.statusCode, 200);
    });

    await t.test("7. structured interactions work: fill, type, select, press, click, wait, scroll", async () => {
      const interact = async (payload: JsonRecord): Promise<CallResult> =>
        call(main!, "POST", `/v1/sessions/${sid}/interact`, { payload });

      const fill = await interact({ action: "fill", selector: "#email", value: "agent@example.com" });
      assert.equal(fill.statusCode, 200, JSON.stringify(fill.json));
      assert.equal(fill.json.data.action, "fill");
      assert.equal(fill.json.data.completed, true);

      const type = await interact({ action: "type", selector: "#notes", text: "abc" });
      assert.equal(type.statusCode, 200, JSON.stringify(type.json));

      const select = await interact({ action: "select", selector: "#color", values: ["green"] });
      assert.equal(select.statusCode, 200, JSON.stringify(select.json));
      assert.deepEqual(select.json.data.selected, ["green"]);

      const press = await interact({ action: "press", selector: "#notes", key: "Enter" });
      assert.equal(press.statusCode, 200, JSON.stringify(press.json));
      assert.equal(press.json.data.key, "Enter");

      const afterPress = await call(main!, "GET", `/v1/sessions/${sid}/content`);
      assert.match(afterPress.json.data.text, /Enter pressed/);

      const click = await interact({ action: "click", selector: "#submit" });
      assert.equal(click.statusCode, 200, JSON.stringify(click.json));
      assert.equal(click.json.data.action, "click");
      assert.equal(click.json.data.completed, true);

      const afterClick = await call(main!, "GET", `/v1/sessions/${sid}/content`);
      assert.match(afterClick.json.data.text, /Submitted agent@example\.com \/ green \/ abc/);

      const wait = await interact({ action: "wait", selector: "#bottom", state: "visible" });
      assert.equal(wait.statusCode, 200, JSON.stringify(wait.json));
      assert.equal(wait.json.data.state, "visible");

      const scroll = await interact({ action: "scroll", deltaX: 0, deltaY: 500 });
      assert.equal(scroll.statusCode, 200, JSON.stringify(scroll.json));
      assert.ok(scroll.json.data.scrollY > 0, `scrollY=${scroll.json.data.scrollY}`);

      const scrollToElement = await interact({ action: "scroll", selector: "#heading" });
      assert.equal(scrollToElement.statusCode, 200, JSON.stringify(scrollToElement.json));

      const pressWithoutSelector = await interact({ action: "press", key: "Escape" });
      assert.equal(pressWithoutSelector.statusCode, 200, JSON.stringify(pressWithoutSelector.json));

      const extraField = await interact({ action: "click", selector: "#submit", extra: true });
      assert.equal(extraField.statusCode, 400);
      assert.equal(extraField.json.error.code, "VALIDATION_ERROR");

      const unknownAction = await interact({ action: "evaluate", script: "process.exit(1)" });
      assert.equal(unknownAction.statusCode, 400);
      assert.equal(unknownAction.json.error.code, "VALIDATION_ERROR");
    });

    await t.test("8. screenshots are created, access-controlled and cleaned up automatically", async () => {
      const viewportResponse = await call(main!, "POST", `/v1/sessions/${sid}/screenshot`, {
        payload: { fullPage: false },
      });
      assert.equal(viewportResponse.statusCode, 201, JSON.stringify(viewportResponse.json));
      const viewportShot = viewportResponse.json.data.screenshot;
      assert.equal(viewportShot.fullPage, false);
      assert.equal(viewportShot.width, 1024);
      assert.equal(viewportShot.height, 768);
      assert.ok(viewportShot.sizeBytes > 8);
      assert.equal(viewportShot.url, `/v1/screenshots/${viewportShot.filename}`);
      assert.match(viewportShot.filename, /^[0-9a-f-]+\.png$/);
      assert.equal(JSON.stringify(viewportResponse.json).includes(tempDir), false);

      const fileInfo = await stat(path.join(mainConfig.screenshotDir, viewportShot.filename));
      assert.equal(fileInfo.size, viewportShot.sizeBytes);

      const noAuth = await call(main!, "GET", viewportShot.url, { key: null });
      assert.equal(noAuth.statusCode, 401);

      const wrongOwner = await call(main!, "GET", viewportShot.url, { key: KEY_B });
      assert.equal(wrongOwner.statusCode, 404);
      assert.equal(wrongOwner.json.error.code, "SCREENSHOT_NOT_FOUND");

      const image = await call(main!, "GET", viewportShot.url);
      assert.equal(image.statusCode, 200);
      assert.match(String(image.headers["content-type"]), /^image\/png/);
      assert.equal(image.raw.length, viewportShot.sizeBytes);
      assert.ok(image.raw.subarray(0, 8).equals(PNG_SIGNATURE));

      const fullPageResponse = await call(main!, "POST", `/v1/sessions/${sid}/screenshot`, {
        payload: { fullPage: true },
      });
      assert.equal(fullPageResponse.statusCode, 201, JSON.stringify(fullPageResponse.json));
      const fullShot = fullPageResponse.json.data.screenshot;
      assert.equal(fullShot.fullPage, true);
      assert.equal(fullShot.width, 1024);
      assert.ok(fullShot.height > 768, `full-page height=${fullShot.height}`);
      assert.ok(fullShot.sizeBytes > 8);

      const fullImage = await call(main!, "GET", fullShot.url);
      assert.equal(fullImage.statusCode, 200);
      assert.ok(fullImage.raw.subarray(0, 8).equals(PNG_SIGNATURE));

      const badType = await call(main!, "POST", `/v1/sessions/${sid}/screenshot`, {
        payload: { type: "jpeg" },
      });
      assert.equal(badType.statusCode, 400);
      assert.equal(badType.json.error.code, "VALIDATION_ERROR");

      // Touch session A with a page inspection so idle cleanup does not close it
      // while this test waits for the short screenshot lifetime.
      await call(main!, "GET", `/v1/sessions/${sid}/page`);

      const cleaned = await waitFor(async () => {
        const response = await call(main!, "GET", viewportShot.url);
        return response.statusCode === 404;
      }, 5_000, 200);
      assert.equal(cleaned, true, "expired screenshot was not removed by automatic cleanup");

      await assert.rejects(stat(path.join(mainConfig.screenshotDir, viewportShot.filename)));
    });

    await t.test("9. agent tool discovery lists the strict tool schemas", async () => {
      const response = await call(main!, "GET", "/v1/agent/tools");
      assert.equal(response.statusCode, 200);
      assert.equal(response.json.success, true);
      const tools = response.json.data.tools as JsonRecord[];
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [
          "browser_create_session",
          "browser_navigate",
          "browser_inspect",
          "browser_get_network",
          "browser_get_console",
          "browser_inspect_details",
          "browser_get_html",
          "browser_click",
          "browser_fill",
          "browser_screenshot",
          "browser_close",
        ],
      );

      const unauthorized = await call(main!, "GET", "/v1/agent/tools", { key: null });
      assert.equal(unauthorized.statusCode, 401);
      assert.equal(unauthorized.json.error.code, "UNAUTHORIZED");

      const byName = new Map(tools.map((tool) => [String(tool.name), tool]));
      assert.equal(byName.get("browser_create_session")?.requiresSession, false);
      assert.equal(byName.get("browser_navigate")?.requiresSession, true);
      assert.equal(byName.get("browser_close")?.requiresSession, true);

      for (const tool of tools) {
        assert.equal(typeof tool.description, "string");
        assert.ok(String(tool.description).length > 10);
        assert.equal(tool.inputSchema.type, "object");
        assert.equal(tool.inputSchema.additionalProperties, false);
      }

      const navigateSchema = byName.get("browser_navigate")?.inputSchema as JsonRecord;
      assert.equal(navigateSchema.properties.url.type, "string");
      assert.ok(navigateSchema.required.includes("url"));

      const clickSchema = byName.get("browser_click")?.inputSchema as JsonRecord;
      assert.equal(clickSchema.properties.selector.type, "string");
      assert.deepEqual(clickSchema.required, ["selector"]);

      const inspectSchema = byName.get("browser_inspect")?.inputSchema as JsonRecord;
      assert.deepEqual(Object.keys(inspectSchema.properties), []);
    });

    await t.test("10. agent execute runs browser tools and closes the session", async () => {
      const execute = async (payload: JsonRecord): Promise<CallResult> =>
        call(main!, "POST", "/v1/agent/execute", { payload });

      const navigate = await execute({
        sessionId: sid,
        tool: "browser_navigate",
        arguments: { url: `${baseUrl}/test-page`, waitUntil: "domcontentloaded" },
      });
      assert.equal(navigate.statusCode, 200, JSON.stringify(navigate.json));
      assert.equal(navigate.json.success, true);
      assert.equal(navigate.json.tool, "browser_navigate");
      assert.equal(navigate.json.result.url, `${baseUrl}/test-page`);
      assert.equal(navigate.json.result.title, "404Browser Test Page");

      const inspect = await execute({ sessionId: sid, tool: "browser_inspect", arguments: {} });
      assert.equal(inspect.statusCode, 200, JSON.stringify(inspect.json));
      assert.equal(inspect.json.result.page.title, "404Browser Test Page");
      assert.equal(inspect.json.result.page.metadata.description, "A local page used by 404Browser tests.");
      assert.match(inspect.json.result.content.text, /This is visible test text for inspection\./);

      const fill = await execute({
        sessionId: sid,
        tool: "browser_fill",
        arguments: { selector: "#email", value: "agent@example.com" },
      });
      assert.equal(fill.statusCode, 200, JSON.stringify(fill.json));
      assert.equal(fill.json.result.action, "fill");

      const click = await execute({ sessionId: sid, tool: "browser_click", arguments: { selector: "#submit" } });
      assert.equal(click.statusCode, 200, JSON.stringify(click.json));
      assert.equal(click.json.result.action, "click");

      const afterClick = await execute({ sessionId: sid, tool: "browser_inspect", arguments: {} });
      assert.equal(afterClick.statusCode, 200, JSON.stringify(afterClick.json));
      assert.match(afterClick.json.result.content.text, /Submitted agent@example\.com/);

      const screenshot = await execute({
        sessionId: sid,
        tool: "browser_screenshot",
        arguments: { fullPage: false },
      });
      assert.equal(screenshot.statusCode, 200, JSON.stringify(screenshot.json));
      assert.match(screenshot.json.result.screenshot.url, /^\/v1\/screenshots\/.+\.png$/);
      assert.equal(screenshot.json.result.screenshot.width, 1024);

      const unknownTool = await execute({ sessionId: sid, tool: "browser_eval", arguments: {} });
      assert.equal(unknownTool.statusCode, 400);
      assert.equal(unknownTool.json.error.code, "UNKNOWN_TOOL");

      const missingSession = await execute({ tool: "browser_navigate", arguments: { url: `${baseUrl}/test-page` } });
      assert.equal(missingSession.statusCode, 400);
      assert.equal(missingSession.json.error.code, "INVALID_TOOL_ARGUMENTS");

      const unexpectedSession = await execute({ sessionId: sid, tool: "browser_create_session", arguments: {} });
      assert.equal(unexpectedSession.statusCode, 400);
      assert.equal(unexpectedSession.json.error.code, "INVALID_TOOL_ARGUMENTS");

      const extraArgument = await execute({
        sessionId: sid,
        tool: "browser_click",
        arguments: { selector: "#submit", script: "process.exit(1)" },
      });
      assert.equal(extraArgument.statusCode, 400);
      assert.equal(extraArgument.json.error.code, "INVALID_TOOL_ARGUMENTS");

      const close = await execute({ sessionId: sid, tool: "browser_close", arguments: {} });
      assert.equal(close.statusCode, 200, JSON.stringify(close.json));
      assert.deepEqual(close.json.result, { sessionId: sid, closed: true });

      const gone = await call(main!, "GET", `/v1/sessions/${sid}`);
      assert.equal(gone.statusCode, 404);
      assert.equal(gone.json.error.code, "SESSION_NOT_FOUND");

      const closeAgain = await execute({ sessionId: sid, tool: "browser_close", arguments: {} });
      assert.equal(closeAgain.statusCode, 404);
      assert.equal(closeAgain.json.error.code, "SESSION_NOT_FOUND");
    });

    await t.test("11. network observability captures, filters and redacts requests", async () => {
      const sid = (await createSession(main!)).id;
      const navigate = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability` },
      });
      assert.equal(navigate.statusCode, 200, JSON.stringify(navigate.json));

      // Wait until the fetch-based network requests and the late console
      // entries have landed.
      let network: NetworkRecord[] = [];
      await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${sid}/network`, { key: KEY_A });
        network = response.json.data?.requests ?? [];
        // Wait until the interesting records exist AND have terminated: the
        // feed request has a 200 response and the aborted fetch is marked failed.
        const feedReady = network.some(
          (entry) => entry.url.includes("/api/feed") && entry.status === 200 && entry.statusText !== null,
        );
        const failReady = network.some((entry) => entry.url.includes("/api/fail") && entry.failed === true);
        const notFoundReady = network.some(
          (entry) => entry.url.includes("/api/notfound") && entry.status === 404,
        );
        return network.length >= 6 && feedReady && failReady && notFoundReady;
      }, 10_000, 200);
      assert.ok(
        network.some((entry) => entry.url.includes("/api/feed") && entry.status === 200),
        `expected /api/feed record with status 200, got ${JSON.stringify(network)}`,
      );
      assert.ok(
        network.some((entry) => entry.url.includes("/api/fail") && entry.failed === true),
        `expected failed /api/fail record, got ${JSON.stringify(network)}`,
      );
      assert.ok(
        network.some((entry) => entry.url.includes("/api/notfound") && entry.status === 404),
        `expected /api/notfound 404 record, got ${JSON.stringify(network)}`,
      );

      const feed = network.find((entry) => entry.url.includes("/api/feed"));
      assert.ok(feed, "expected /api/feed record");
      assert.equal(feed!.method, "GET");
      assert.equal(feed!.resourceType, "fetch");
      assert.equal(feed!.failed, false);
      assert.equal(feed!.status, 200);
      assert.equal(feed!.statusText, "OK");
      assert.ok(typeof feed!.durationMs === "number");
      assert.ok(typeof feed!.timestamp === "number");
      assert.ok(feed!.id.length > 0);
      // Sensitive query parameter must be redacted; harmless ones survive.
      assert.ok(!feed!.url.includes("SECRET_TOKEN_VALUE"), feed!.url);
      assert.ok(feed!.url.includes("token=REDACTED"), feed!.url);
      assert.ok(feed!.url.includes("page=2"), feed!.url);

      const notfound = network.find((entry) => entry.url.includes("/api/notfound"));
      assert.ok(notfound, "expected /api/notfound record");
      assert.equal(notfound!.status, 404);
      assert.equal(notfound!.failed, false);
      assert.equal(typeof notfound!.statusText, "string");

      const failed = network.find((entry) => entry.url.includes("/api/fail"));
      assert.ok(failed, "expected /api/fail record");
      assert.equal(failed!.failed, true);
      assert.equal(failed!.status, null);
      assert.ok(typeof failed!.failureReason === "string");
      assert.ok(failed!.failureReason!.length > 0);

      // Filtering by type: fetch requests only.
      const fetchOnly = await call(main!, "GET", `/v1/sessions/${sid}/network?type=fetch&limit=100`, { key: KEY_A });
      assert.equal(fetchOnly.statusCode, 200);
      const fetchRecords = fetchOnly.json.data.requests as NetworkRecord[];
      assert.ok(fetchRecords.length >= 3);
      assert.ok(fetchRecords.every((entry) => entry.resourceType === "fetch"));
      assert.ok(!fetchRecords.some((entry) => entry.resourceType === "document"));
      assert.equal(fetchOnly.json.data.truncated, false);
      assert.equal(fetchOnly.json.data.count, fetchRecords.length);
      assert.equal(fetchOnly.json.data.sessionId, sid);

      // Filter by method.
      const methodFilter = await call(main!, "GET", `/v1/sessions/${sid}/network?method=get&limit=100`, { key: KEY_A });
      assert.equal(methodFilter.statusCode, 200);
      assert.ok((methodFilter.json.data.requests as NetworkRecord[]).length >= 3);
      const postFilter = await call(main!, "GET", `/v1/sessions/${sid}/network?method=post&limit=100`, { key: KEY_A });
      assert.equal(postFilter.statusCode, 200);
      assert.equal((postFilter.json.data.requests as NetworkRecord[]).length, 0);

      // Filter by status.
      const statusFilter = await call(main!, "GET", `/v1/sessions/${sid}/network?status=404&limit=100`, { key: KEY_A });
      const statusRecords = statusFilter.json.data.requests as NetworkRecord[];
      assert.equal(statusRecords.length, 1);
      assert.ok(statusRecords[0]!.url.includes("/api/notfound"));

      // Filter failed requests.
      const failedFilter = await call(main!, "GET", `/v1/sessions/${sid}/network?failed=true&limit=100`, { key: KEY_A });
      const failedRecords = failedFilter.json.data.requests as NetworkRecord[];
      assert.equal(failedRecords.length, 1);
      assert.equal(failedRecords[0]!.failed, true);

      // Limit truncates.
      const limited = await call(main!, "GET", `/v1/sessions/${sid}/network?limit=2`, { key: KEY_A });
      assert.equal((limited.json.data.requests as NetworkRecord[]).length, 2);
      assert.equal(limited.json.data.truncated, true);

      // since filter: future timestamp returns nothing.
      const future = await call(main!, "GET", `/v1/sessions/${sid}/network?since=${Date.now() + 60_000}`, { key: KEY_A });
      assert.equal((future.json.data.requests as NetworkRecord[]).length, 0);

      // Clear drains: requests are returned one final time, then removed.
      const cleared = await call(main!, "GET", `/v1/sessions/${sid}/network?clear=true`, { key: KEY_A });
      assert.equal(cleared.json.data.cleared, true);
      assert.ok((cleared.json.data.requests as NetworkRecord[]).length > 0);
      const afterClear = await call(main!, "GET", `/v1/sessions/${sid}/network`, { key: KEY_A });
      assert.equal((afterClear.json.data.requests as NetworkRecord[]).length, 0);

      // Session isolation: a second session sees none of the first session's requests.
      const sidB = (await createSession(main!)).id;
      const other = await call(main!, "GET", `/v1/sessions/${sidB}/network`, { key: KEY_A });
      assert.equal((other.json.data.requests as NetworkRecord[]).length, 0);
      assert.equal(other.json.data.sessionId, sidB);

      // KEY_B cannot read KEY_A's network log.
      const foreign = await call(main!, "GET", `/v1/sessions/${sid}/network`, { key: KEY_B });
      assert.equal(foreign.statusCode, 404);
      assert.equal(foreign.json.error.code, "SESSION_NOT_FOUND");

      // Invalid query parameters are rejected.
      const badType = await call(main!, "GET", `/v1/sessions/${sid}/network?type=bogus`, { key: KEY_A });
      assert.equal(badType.statusCode, 400);
      assert.equal(badType.json.error.code, "VALIDATION_ERROR");
      const badFailed = await call(main!, "GET", `/v1/sessions/${sid}/network?failed=maybe`, { key: KEY_A });
      assert.equal(badFailed.statusCode, 400);

      // Free the isolation session before the redirect check (max 2 sessions).
      await call(main!, "DELETE", `/v1/sessions/${sidB}`, { key: KEY_A });

      // Redirects: the 3xx hop is marked redirected with the destination.
      const sidR = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sidR}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability-redirect` },
      });
      let redirectLog: NetworkRecord[] = [];
      await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${sidR}/network`, { key: KEY_A });
        redirectLog = response.json.data?.requests ?? [];
        return redirectLog.length >= 2;
      }, 10_000, 200);
      const redirectedHop = redirectLog.find((entry) => entry.redirected === true);
      assert.ok(redirectedHop, `expected a redirected hop, got ${JSON.stringify(redirectLog)}`);
      assert.ok(redirectedHop!.redirectUrl!.includes("/observability"));
      assert.equal(redirectedHop!.status, 302);
      // No other record should claim a redirect.
      assert.equal(redirectLog.filter((entry) => entry.redirected === true).length, 1);

      await call(main!, "DELETE", `/v1/sessions/${sid}`, { key: KEY_A });
      await call(main!, "DELETE", `/v1/sessions/${sidR}`, { key: KEY_A });
    });

    await t.test("12. console observability captures messages, page errors and exceptions", async () => {
      const sid = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability` },
      });

      let entries: ConsoleRecord[] = [];
      await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${sid}/console`, { key: KEY_A });
        entries = response.json.data?.entries ?? [];
        return entries.length >= 5;
      }, 10_000, 200);
      assert.ok(entries.length >= 5, `expected >= 5 console entries, got ${entries.length}`);

      // Uncaught exceptions are recorded with the dedicated "pageerror" level
      // so clients can filter them apart from console.error output.
      const errorEntry = entries.find(
        (entry) => entry.level === "pageerror" && entry.text.includes("uncaught page error"),
      );
      assert.ok(errorEntry, JSON.stringify(entries));
      assert.equal(errorEntry!.url, `${baseUrl}/observability`);
      assert.ok(typeof errorEntry!.timestamp === "number");
      assert.ok(errorEntry!.id.length > 0);
      // The thrown Error produces a stack trace on the pageerror entry.
      assert.ok(typeof errorEntry!.stack === "string");
      assert.ok(errorEntry!.stack!.length > 0);

      const fetchError = entries.find((entry) => entry.text.includes("request to /api/fail failed"));
      assert.ok(fetchError, JSON.stringify(entries));
      assert.equal(fetchError!.level, "error");

      const warn = entries.find((entry) => entry.level === "warn" && entry.text.includes("late warning"));
      assert.ok(warn, JSON.stringify(entries));

      const info = entries.find((entry) => entry.level === "info" && entry.text.includes("status 404"));
      assert.ok(info, JSON.stringify(entries));

      const structured = entries.find((entry) => entry.level === "log" && entry.text.includes("structured log line"));
      assert.ok(structured, JSON.stringify(entries));

      // Level filter.
      const errorsOnly = await call(main!, "GET", `/v1/sessions/${sid}/console?level=error`, { key: KEY_A });
      const errorList = errorsOnly.json.data.entries as ConsoleRecord[];
      assert.ok(errorList.length >= 2);
      assert.ok(errorList.every((entry) => entry.level === "error"));

      // Level filter with multiple values.
      const mixed = await call(main!, "GET", `/v1/sessions/${sid}/console?level=warn,info`, { key: KEY_A });
      const mixedList = mixed.json.data.entries as ConsoleRecord[];
      assert.ok(mixedList.length >= 2);
      assert.ok(mixedList.every((entry) => entry.level === "warn" || entry.level === "info"));

      // Limit truncates.
      const limited = await call(main!, "GET", `/v1/sessions/${sid}/console?limit=1`, { key: KEY_A });
      assert.equal((limited.json.data.entries as ConsoleRecord[]).length, 1);
      assert.equal(limited.json.data.truncated, true);

      // since filter: future timestamp returns nothing.
      const future = await call(main!, "GET", `/v1/sessions/${sid}/console?since=${Date.now() + 60_000}`, { key: KEY_A });
      assert.equal((future.json.data.entries as ConsoleRecord[]).length, 0);

      // Clear drains: entries are returned one final time, then removed.
      const beforeClear = await call(main!, "GET", `/v1/sessions/${sid}/console`, { key: KEY_A });
      const cleared = await call(main!, "GET", `/v1/sessions/${sid}/console?clear=true`, { key: KEY_A });
      assert.equal(cleared.json.data.cleared, true);
      assert.equal((cleared.json.data.entries as ConsoleRecord[]).length, (beforeClear.json.data.entries as ConsoleRecord[]).length);
      const afterClear = await call(main!, "GET", `/v1/sessions/${sid}/console`, { key: KEY_A });
      assert.equal((afterClear.json.data.entries as ConsoleRecord[]).length, 0);

      // Isolation: a second session has an empty console.
      const sidB = (await createSession(main!)).id;
      const other = await call(main!, "GET", `/v1/sessions/${sidB}/console`, { key: KEY_A });
      assert.equal((other.json.data.entries as ConsoleRecord[]).length, 0);

      // KEY_B cannot read KEY_A's console log.
      const foreign = await call(main!, "GET", `/v1/sessions/${sid}/console`, { key: KEY_B });
      assert.equal(foreign.statusCode, 404);
      assert.equal(foreign.json.error.code, "SESSION_NOT_FOUND");

      // Invalid level is rejected.
      const badLevel = await call(main!, "GET", `/v1/sessions/${sid}/console?level=bogus`, { key: KEY_A });
      assert.equal(badLevel.statusCode, 400);
      assert.equal(badLevel.json.error.code, "VALIDATION_ERROR");

      // Bounded buffer: 30 log lines against an app-level capacity of 10.
      const smallEnv: NodeJS.ProcessEnv = {
        ...sharedEnv,
        NETWORK_BUFFER_CAPACITY: "10",
        CONSOLE_BUFFER_CAPACITY: "10",
        MAX_SESSIONS: "2",
        SESSION_IDLE_TIMEOUT: "60000",
        SCREENSHOT_DIR: path.join(tempDir, "screenshots-small"),
        SCREENSHOT_MAX_AGE: "60000",
      };
      const smallApp = await createApp({
        config: loadConfig(smallEnv),
        logger: false,
        network: { allowPrivateNetwork: true },
      });
      const sidC = (await createSession(smallApp)).id;
      await call(smallApp, "POST", `/v1/sessions/${sidC}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/console-flood` },
      });
      let flooded: ConsoleRecord[] = [];
      await waitFor(async () => {
        const response = await call(smallApp, "GET", `/v1/sessions/${sidC}/console`, { key: KEY_A });
        flooded = response.json.data?.entries ?? [];
        return flooded.length >= 10;
      }, 10_000, 200);
      assert.equal(flooded.length, 10);
      assert.equal(flooded[0]!.text, "flood line 20");
      assert.ok(flooded[9]!.text.startsWith("flood line 29"));
      await smallApp.app.close().catch(() => undefined);

      await call(main!, "DELETE", `/v1/sessions/${sid}`, { key: KEY_A });
      await call(main!, "DELETE", `/v1/sessions/${sidB}`, { key: KEY_A });

    });

    await t.test("13. page details inspection returns capped structured DOM data", async () => {
      const sid = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability` },
      });
      await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${sid}/page`, { key: KEY_A });
        return response.json.data?.title === "Observability Test Page";
      }, 10_000, 200);

      // Default response stays lightweight: no structured collections.
      const plain = await call(main!, "GET", `/v1/sessions/${sid}/page`, { key: KEY_A });
      assert.equal(plain.json.data.details, undefined);

      const details = await call(main!, "GET", `/v1/sessions/${sid}/page?details=true`, { key: KEY_A });
      assert.equal(details.statusCode, 200, JSON.stringify(details.json));
      const data = details.json.data;
      assert.equal(data.details.language, "en");
      assert.equal(data.details.description, "A page that emits network activity and console output.");
      assert.ok(data.details.canonicalUrl === null || typeof data.details.canonicalUrl === "string");
      assert.equal(data.details.readyState, "complete");
      assert.ok(typeof data.details.scrollWidth === "number");
      assert.ok(typeof data.details.scrollHeight === "number");
      assert.ok(data.details.viewport.width > 0);

      const links = data.details.links as Array<{ text: string; href: string; target: string | null }>;
      assert.equal(links.length, 2);
      assert.equal(links[0]!.text, "Test link");
      assert.ok(links[0]!.href.includes("/test-page"));
      assert.equal(links[0]!.target, "_self");
      assert.ok(links[1]!.href.includes("example.org"));

      const images = data.details.images as Array<{ src: string; alt: string | null; naturalWidth: number; naturalHeight: number }>;
      assert.equal(images.length, 1);
      assert.ok(images[0]!.src.includes("/logo.png"));
      assert.equal(images[0]!.alt, "Test logo");

      const scripts = data.details.scripts as Array<{ src: string | null; type: string | null; inline: boolean }>;
      assert.equal(scripts.length, 3);
      assert.ok(scripts[0]!.src!.includes("/app.js"));
      assert.equal(scripts[0]!.inline, false);
      assert.equal(scripts[1]!.src, null);
      assert.equal(scripts[1]!.inline, true);

      const forms = data.details.forms as Array<{
        action: string | null;
        method: string;
        inputs: Array<{ name: string | null; type: string; placeholder: string | null }>;
      }>;
      assert.equal(forms.length, 1);
      assert.ok(forms[0]!.action!.includes("/submit"));
      assert.equal(forms[0]!.method, "post");
      const inputNames = forms[0]!.inputs.map((input) => input.name);
      assert.deepEqual(inputNames, ["email", "password", "query"]);
      const passwordInput = forms[0]!.inputs[1]!;
      assert.equal(passwordInput.type, "password");
      assert.equal(passwordInput.placeholder, "Password");
      // Never a value field on inputs.
      for (const input of forms[0]!.inputs) {
        assert.equal("value" in input, false);
      }

      // details=false is explicit and safe.
      const off = await call(main!, "GET", `/v1/sessions/${sid}/page?details=false`, { key: KEY_A });
      assert.equal(off.json.data.details, undefined);

      // Invalid query parameter is rejected.
      const bad = await call(main!, "GET", `/v1/sessions/${sid}/page?details=maybe`, { key: KEY_A });
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.json.error.code, "VALIDATION_ERROR");

      // Ownership enforcement on the details branch.
      const foreign = await call(main!, "GET", `/v1/sessions/${sid}/page?details=true`, { key: KEY_B });
      assert.equal(foreign.statusCode, 404);

      // Collection limits: 150 links against a cap of 100.
      const linksHtml = `<!doctype html><html><head><title>Many Links</title></head><body>${"<a href='/x'>Link</a>".repeat(150)}</body></html>`;
      const limitServer = http.createServer((request, response) => {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(linksHtml);
      });
      await new Promise<void>((resolve) => limitServer.listen(0, "127.0.0.1", resolve));
      const limitAddress = limitServer.address();
      assert.ok(limitAddress !== null && typeof limitAddress !== "string");
      const limitBase = `http://127.0.0.1:${limitAddress.port}`;
      const sidL = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sidL}/navigate`, {
        key: KEY_A,
        payload: { url: `${limitBase}/` },
      });
      let limitedDetails: JsonRecord[] = [];
      await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${sidL}/page?details=true`, { key: KEY_A });
        limitedDetails = response.json.data?.details?.links ?? [];
        return limitedDetails.length === 100;
      }, 10_000, 200);
      assert.equal(limitedDetails.length, 100);
      const stats = (await call(main!, "GET", `/v1/sessions/${sidL}/page`, { key: KEY_A })).json.data.stats;
      assert.equal(stats.links, 150);
      await call(main!, "DELETE", `/v1/sessions/${sidL}`, { key: KEY_A });
      await new Promise<void>((resolve, reject) => limitServer.close((error) => (error ? reject(error) : resolve())));

      await call(main!, "DELETE", `/v1/sessions/${sid}`, { key: KEY_A });
    });

    await t.test("14. content endpoint returns html format with truncation and value stripping", async () => {
      const sid = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability` },
      });
      await waitFor(
        async () =>
          (await call(main!, "GET", `/v1/sessions/${sid}/page`, { key: KEY_A })).json.data?.title ===
          "Observability Test Page",
        10_000,
        200,
      );

      // Text format remains the default and backward compatible.
      const text = await call(main!, "GET", `/v1/sessions/${sid}/content`, { key: KEY_A });
      assert.equal(text.statusCode, 200, JSON.stringify(text.json));
      assert.equal(text.json.data.format, "text");
      assert.equal(typeof text.json.data.text, "string");
      assert.ok((text.json.data.text as string).includes("Observability"));
      assert.equal(text.json.data.totalCharacters, (text.json.data.text as string).length);
      assert.equal(text.json.data.truncated, false);
      const explicitText = await call(main!, "GET", `/v1/sessions/${sid}/content?format=text`, { key: KEY_A });
      assert.equal(explicitText.json.data.format, "text");

      const html = await call(main!, "GET", `/v1/sessions/${sid}/content?format=html`, { key: KEY_A });
      assert.equal(html.statusCode, 200, JSON.stringify(html.json));
      assert.equal(html.json.data.format, "html");
      const markup = html.json.data.html as string;
      assert.ok(typeof markup === "string");
      assert.ok(markup.length > 0);
      assert.ok(markup.includes("<body"));
      assert.ok(markup.includes("Observability"));
      assert.equal(html.json.data.totalCharacters, markup.length);
      assert.equal(html.json.data.truncated, false);
      // No content field in html mode (schema-level separation).
      assert.equal(html.json.data.content, undefined);

      // Sensitive values are stripped from the returned markup.
      assert.ok(!markup.includes("SECRET_TOKEN_VALUE"));

      // A page with prefilled form values: they must not appear in the HTML.
      const valuePage = `<!doctype html><html><head><title>Values</title></head><body>
        <input name="query" value="prefilled-secret-value">
        <textarea name="notes">textarea-secret-value</textarea>
        <input type="checkbox" name="agree" checked>
      </body></html>`;
      const valueServer = http.createServer((request, response) => {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(valuePage);
      });
      await new Promise<void>((resolve) => valueServer.listen(0, "127.0.0.1", resolve));
      const valueAddress = valueServer.address();
      assert.ok(valueAddress !== null && typeof valueAddress !== "string");
      const valueBase = `http://127.0.0.1:${valueAddress.port}`;
      const sidV = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sidV}/navigate`, {
        key: KEY_A,
        payload: { url: `${valueBase}/` },
      });
      let valueHtml = "";
      await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${sidV}/content?format=html`, { key: KEY_A });
        valueHtml = response.json.data?.html ?? "";
        return valueHtml.length > 0;
      }, 10_000, 200);
      assert.ok(!valueHtml.includes("prefilled-secret-value"), valueHtml);
      assert.ok(!valueHtml.includes("textarea-secret-value"), valueHtml);
      assert.ok(!valueHtml.includes("checked"), valueHtml);
      await call(main!, "DELETE", `/v1/sessions/${sidV}`, { key: KEY_A });
      await new Promise<void>((resolve, reject) => valueServer.close((error) => (error ? reject(error) : resolve())));

      // Truncation: a document larger than the test CONTENT_MAX_CHARS of 500.
      const bigPage = `<!doctype html><html><head><title>Big</title></head><body>${"<p>filler content that keeps repeating </p>".repeat(80)}</body></html>`;
      const bigServer = http.createServer((request, response) => {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(bigPage);
      });
      await new Promise<void>((resolve) => bigServer.listen(0, "127.0.0.1", resolve));
      const bigAddress = bigServer.address();
      assert.ok(bigAddress !== null && typeof bigAddress !== "string");
      const bigBase = `http://127.0.0.1:${bigAddress.port}`;
      const sidB = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sidB}/navigate`, {
        key: KEY_A,
        payload: { url: `${bigBase}/` },
      });
      let bigHtml = "";
      await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${sidB}/content?format=html`, { key: KEY_A });
        bigHtml = response.json.data?.html ?? "";
        return bigHtml.length > 0;
      }, 10_000, 200);
      const bigData = (await call(main!, "GET", `/v1/sessions/${sidB}/content?format=html`, { key: KEY_A })).json.data;
      assert.equal(bigData.html.length, 2000);
      assert.ok(bigData.totalCharacters > 2000);
      assert.equal(bigData.truncated, true);
      await call(main!, "DELETE", `/v1/sessions/${sidB}`, { key: KEY_A });
      await new Promise<void>((resolve, reject) => bigServer.close((error) => (error ? reject(error) : resolve())));

      // Invalid format is rejected; ownership is enforced.
      const badFormat = await call(main!, "GET", `/v1/sessions/${sid}/content?format=xml`, { key: KEY_A });
      assert.equal(badFormat.statusCode, 400);
      assert.equal(badFormat.json.error.code, "VALIDATION_ERROR");
      const foreign = await call(main!, "GET", `/v1/sessions/${sid}/content?format=html`, { key: KEY_B });
      assert.equal(foreign.statusCode, 404);

      await call(main!, "DELETE", `/v1/sessions/${sid}`, { key: KEY_A });
    });

    await t.test("15. timed wait and settleMs improve SPA handling", async () => {
      const sid = (await createSession(main!)).id;
      await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability` },
      });

      // Timed wait without a selector.
      const timed = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait", duration: 300 },
      });
      assert.equal(timed.statusCode, 200, JSON.stringify(timed.json));
      assert.equal(timed.json.data.action, "wait");
      assert.equal(timed.json.data.duration, 300);
      assert.ok(typeof timed.json.data.elapsedMs === "number");
      assert.ok(timed.json.data.elapsedMs >= 300, `elapsed ${timed.json.data.elapsedMs}`);
      assert.equal(timed.json.data.completed, true);
      assert.equal(timed.json.data.selector, undefined);

      // Selector wait keeps working and returns its selector.
      const selectorWait = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait", selector: "#status" },
      });
      assert.equal(selectorWait.statusCode, 200, JSON.stringify(selectorWait.json));
      assert.equal(selectorWait.json.data.selector, "#status");
      assert.equal(selectorWait.json.data.state, "visible");
      assert.equal(selectorWait.json.data.duration, undefined);

      // Invalid: duration must be an integer between 1 and 30000.
      const tooSmall = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait", duration: 0 },
      });
      assert.equal(tooSmall.statusCode, 400);
      assert.equal(tooSmall.json.error.code, "VALIDATION_ERROR");

      const tooBig = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait", duration: 60000 },
      });
      assert.equal(tooBig.statusCode, 400);
      assert.equal(tooBig.json.error.code, "VALIDATION_ERROR");

      const notInteger = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait", duration: 100.5 },
      });
      assert.equal(notInteger.statusCode, 400);

      // Both selector and duration: rejected (mutually exclusive).
      const both = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait", duration: 100, selector: "#status" },
      });
      assert.equal(both.statusCode, 400);

      // Neither selector nor duration: rejected.
      const neither = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait" },
      });
      assert.equal(neither.statusCode, 400);

      // settleMs waits after the navigation condition completes.
      const settled = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability`, settleMs: 400 },
      });
      assert.equal(settled.statusCode, 200, JSON.stringify(settled.json));
      assert.equal(settled.json.title, "Observability Test Page");

      // settleMs over the configured maximum is rejected before navigating.
      const tooLong = await call(main!, "POST", `/v1/sessions/${sid}/navigate`, {
        key: KEY_A,
        payload: { url: `${baseUrl}/observability`, settleMs: 9999 },
      });
      assert.equal(tooLong.statusCode, 400);
      assert.equal(tooLong.json.error.code, "INVALID_REQUEST");
      // No navigation happened: the session stays on the previous page.
      const current = await call(main!, "GET", `/v1/sessions/${sid}/page`, { key: KEY_A });
      assert.equal(current.json.data.url, `${baseUrl}/observability`);

      // Duration above the action timeout is rejected, not silently shortened.
      const overTimeout = await call(main!, "POST", `/v1/sessions/${sid}/interact`, {
        key: KEY_A,
        payload: { action: "wait", duration: 15000 },
      });
      assert.equal(overTimeout.statusCode, 400);
      assert.equal(overTimeout.json.error.code, "INTERACTION_FAILED");
      assert.ok(String(overTimeout.json.error.message).includes("action timeout"));

      await call(main!, "DELETE", `/v1/sessions/${sid}`, { key: KEY_A });
    });

    await t.test("16. observability agent tools work with ownership checks", async () => {
      const sid = (await createSession(main!)).id;
      const execute = async (tool: string, args: JsonRecord, key: string, sessionId: string) =>
        (
          await call(main!, "POST", "/v1/agent/execute", {
            key,
            payload: { sessionId, tool, arguments: args },
          })
        ).json.result;

      await execute("browser_navigate", { url: `${baseUrl}/observability` }, KEY_A, sid);
      let network: NetworkRecord[] = [];
      await waitFor(async () => {
        const result = await execute("browser_get_network", { limit: 100 }, KEY_A, sid);
        network = result?.requests ?? [];
        const feedReady = network.some((entry) => entry.url.includes("/api/feed") && entry.status === 200);
        return network.length >= 6 && feedReady;
      }, 10_000, 200);
      assert.ok(network.length >= 6);
      const feedEntry = network.find((entry) => entry.url.includes("/api/feed"));
      assert.ok(feedEntry, JSON.stringify(network));
      assert.ok(feedEntry!.url.includes("token=REDACTED"));
      assert.ok(!feedEntry!.url.includes("SECRET_TOKEN_VALUE"));

      // Type filter through the agent tool.
      const filtered = (await execute("browser_get_network", { type: "fetch", limit: 100 }, KEY_A, sid)) as {
        requests: NetworkRecord[];
      };
      assert.ok(filtered.requests.length >= 3);
      assert.ok(filtered.requests.every((entry) => entry.resourceType === "fetch"));

      // failed filter and clear.
      const failedOnly = (await execute("browser_get_network", { failed: true, limit: 100 }, KEY_A, sid)) as {
        requests: NetworkRecord[];
      };
      assert.equal(failedOnly.requests.length, 1);
      assert.equal(failedOnly.requests[0]!.failed, true);
      // Clear drains: the last result is returned, then the buffer is emptied.
      const drainedNetwork = (await execute("browser_get_network", { limit: 100 }, KEY_A, sid)) as {
        requests: NetworkRecord[];
      };
      assert.ok(drainedNetwork.requests.length > 0);
      await execute("browser_get_network", { clear: true }, KEY_A, sid);
      const clearedNetwork = (await execute("browser_get_network", { clear: false }, KEY_A, sid)) as {
        requests: NetworkRecord[];
      };
      assert.equal(clearedNetwork.requests.length, 0);

      let consoleEntries: ConsoleRecord[] = [];
      await waitFor(async () => {
        const result = await execute("browser_get_console", { limit: 100 }, KEY_A, sid);
        consoleEntries = result?.entries ?? [];
        return consoleEntries.length >= 5;
      }, 10_000, 200);
      assert.ok(consoleEntries.length >= 5);
      assert.ok(consoleEntries.some((entry) => entry.level === "error"));
      const errorsOnly = (await execute("browser_get_console", { level: "error" }, KEY_A, sid)) as {
        entries: ConsoleRecord[];
      };
      assert.ok(errorsOnly.entries.length >= 1);
      assert.ok(errorsOnly.entries.every((entry) => entry.level === "error"));
      const drainedConsole = (await execute("browser_get_console", { limit: 100 }, KEY_A, sid)) as {
        entries: ConsoleRecord[];
      };
      assert.ok(drainedConsole.entries.length > 0);
      await execute("browser_get_console", { clear: true }, KEY_A, sid);
      const clearedConsole = (await execute("browser_get_console", { clear: false }, KEY_A, sid)) as {
        entries: ConsoleRecord[];
      };
      assert.equal(clearedConsole.entries.length, 0);

      const details = (await execute("browser_inspect_details", {}, KEY_A, sid)) as JsonRecord;
      const detailLinks = details.details?.links as JsonRecord[];
      assert.equal(detailLinks.length, 2);
      assert.ok(JSON.stringify(details).includes("password"));
      assert.ok(!JSON.stringify(details).includes("SECRET_TOKEN_VALUE"));

      const htmlResult = (await execute("browser_get_html", {}, KEY_A, sid)) as JsonRecord;
      assert.equal(htmlResult.format, "html");
      assert.ok(typeof htmlResult.html === "string");
      assert.ok(!String(htmlResult.html).includes("SECRET_TOKEN_VALUE"));
      assert.ok(String(htmlResult.html).length <= 2000);

      // KEY_B cannot use KEY_A's session through the agent tools.
      const foreign = await call(main!, "POST", "/v1/agent/execute", {
        key: KEY_B,
        payload: { sessionId: sid, tool: "browser_get_network", arguments: {} },
      });
      assert.equal(foreign.statusCode, 404);
      assert.equal(foreign.json.error.code, "SESSION_NOT_FOUND");

      // Unknown args are rejected: additionalProperties stays false.
      const extraArg = await call(main!, "POST", "/v1/agent/execute", {
        key: KEY_A,
        payload: { sessionId: sid, tool: "browser_get_network", arguments: { bogus: 1 } },
      });
      assert.equal(extraArg.statusCode, 400);
      assert.equal(extraArg.json.error.code, "INVALID_TOOL_ARGUMENTS");

      await execute("browser_close", {}, KEY_A, sid);
    });

    await t.test("17. maximum concurrent session limit is enforced", async () => {
      const first = await createSession(main!);
      const second = await createSession(main!);

      const rejected = await call(main!, "POST", "/v1/sessions", { payload: {} });
      assert.equal(rejected.statusCode, 429);
      assert.equal(rejected.json.error.code, "SESSION_LIMIT_REACHED");

      const list = await call(main!, "GET", "/v1/sessions");
      assert.equal(list.json.data.count, 2);

      const closedFirst = await call(main!, "DELETE", `/v1/sessions/${first.id}`);
      assert.equal(closedFirst.statusCode, 200);

      const third = await createSession(main!);
      const closedSecond = await call(main!, "DELETE", `/v1/sessions/${second.id}`);
      const closedThird = await call(main!, "DELETE", `/v1/sessions/${third.id}`);
      assert.equal(closedSecond.statusCode, 200);
      assert.equal(closedThird.statusCode, 200);

      const empty = await call(main!, "GET", "/v1/sessions");
      assert.equal(empty.json.data.count, 0);

      const metrics = await call(main!, "GET", "/v1/metrics");
      assert.equal(metrics.json.data.activeSessions, 0);
    });

    await t.test("18. idle sessions are cleaned up automatically", async () => {
      const idleSession = await createSession(main!);
      const expired = await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${idleSession.id}`);
        return response.statusCode === 404 && response.json.error.code === "SESSION_NOT_FOUND";
      }, 9_000, 250);

      assert.equal(expired, true, "idle session was not expired by the cleanup timer");
      const metrics = await call(main!, "GET", "/v1/metrics");
      assert.equal(metrics.json.data.activeSessions, 0);
    });

    await t.test("19. browser disconnection is handled safely and Chromium restarts", async () => {
      const victim = await createSession(main!);
      const nav = await call(main!, "POST", `/v1/sessions/${victim.id}/navigate`, {
        payload: { url: `${baseUrl}/test-page`, waitUntil: "domcontentloaded" },
      });
      assert.equal(nav.statusCode, 200, JSON.stringify(nav.json));

      await main!.browserManager.simulateDisconnectForTests();

      const invalidated = await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${victim.id}`);
        return response.statusCode === 404 && response.json.error.code === "SESSION_NOT_FOUND";
      }, 3_000, 100);
      assert.equal(invalidated, true, "session was not invalidated after browser disconnection");

      const restarted = await waitFor(async () => {
        const health = await call(main!, "GET", "/health", { key: null });
        return health.statusCode === 200 && health.json.browser === "connected";
      }, 10_000, 200);
      assert.equal(restarted, true, "Chromium did not reconnect after disconnection");

      const fresh = await createSession(main!);
      const freshNav = await call(main!, "POST", `/v1/sessions/${fresh.id}/navigate`, {
        payload: { url: `${baseUrl}/test-page`, waitUntil: "domcontentloaded" },
      });
      assert.equal(freshNav.statusCode, 200, JSON.stringify(freshNav.json));
      assert.equal(freshNav.json.title, "404Browser Test Page");

      const closed = await call(main!, "DELETE", `/v1/sessions/${fresh.id}`);
      assert.equal(closed.statusCode, 200);

      const metrics = await call(main!, "GET", "/v1/metrics");
      assert.equal(metrics.json.data.browser, "connected");
    });

    await t.test("20. blocked internal destinations are rejected before any connection", async () => {
      const secureSession = await createSession(secure!, { viewport: { width: 800, height: 600 } });
      const blockedUrls = [
        `${baseUrl}/secret`,
        `http://localhost:${fixturePort}/secret`,
        `http://[::1]:${fixturePort}/secret`,
        "http://169.254.169.254/latest/meta-data/",
        "http://2852039166/latest/meta-data/",
        "http://10.0.0.1/",
        "http://172.16.0.1/",
        "http://192.168.1.1/",
        "http://100.64.0.1/",
        "http://[::ffff:127.0.0.1]/",
        "http://[fd00::1]/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "file:///etc/passwd",
        "ftp://example.com/",
      ];

      for (const url of blockedUrls) {
        const response = await call(secure!, "POST", `/v1/sessions/${secureSession.id}/navigate`, {
          payload: { url },
        });
        assert.equal(response.statusCode, 403, `${url} returned ${response.statusCode}: ${JSON.stringify(response.json)}`);
        assert.equal(response.json.success, false);
        assert.equal(response.json.error.code, "DESTINATION_BLOCKED", url);
      }

      assert.equal(fixtureCounts.secret, 0, "a blocked destination was contacted");

      const invalidUrl = await call(secure!, "POST", `/v1/sessions/${secureSession.id}/navigate`, {
        payload: { url: "not a url" },
      });
      assert.equal(invalidUrl.statusCode, 400);
      assert.equal(invalidUrl.json.error.code, "INVALID_URL");

      const closed = await call(secure!, "DELETE", `/v1/sessions/${secureSession.id}`);
      assert.equal(closed.statusCode, 200);

      const metrics = await call(secure!, "GET", "/v1/metrics");
      assert.equal(metrics.json.data.activeSessions, 0);
      assert.equal(metrics.json.data.browser, "connected");
    });

    await t.test("21. unknown endpoints use the error envelope", async () => {
      const response = await call(main!, "GET", "/v1/does-not-exist");
      assert.equal(response.statusCode, 404);
      assert.equal(response.json.success, false);
      assert.equal(response.json.error.code, "NOT_FOUND");
      assert.equal(typeof response.json.error.message, "string");
    });

    await t.test("22. API rate limiting returns 429 and uses separate buckets per API key", async () => {
      const limitedConfig = loadConfig({
        ...sharedEnv,
        MAX_SESSIONS: "1",
        SESSION_IDLE_TIMEOUT: "60000",
        SCREENSHOT_DIR: path.join(tempDir, "screenshots-limited"),
        SCREENSHOT_MAX_AGE: "60000",
        RATE_LIMIT_MAX: "3",
      });
      const limited = await createApp({ config: limitedConfig, logger: false });

      try {
        const expectedRemaining = ["2", "1", "0"];
        for (const remaining of expectedRemaining) {
          const allowed = await call(limited, "GET", "/v1/metrics");
          assert.equal(allowed.statusCode, 200, JSON.stringify(allowed.json));
          assert.equal(allowed.headers["ratelimit-limit"], "3");
          assert.equal(allowed.headers["ratelimit-remaining"], remaining);
        }

        const rejected = await call(limited, "GET", "/v1/metrics");
        assert.equal(rejected.statusCode, 429);
        assert.equal(rejected.json.success, false);
        assert.equal(rejected.json.error.code, "RATE_LIMITED");
        assert.ok(Number(rejected.headers["retry-after"]) >= 1);

        // A different API key has its own bucket.
        const otherKey = await call(limited, "GET", "/v1/metrics", { key: KEY_B });
        assert.equal(otherKey.statusCode, 200);
        assert.equal(otherKey.headers["ratelimit-remaining"], "2");

        // Health never uses the API rate limiter.
        for (let index = 0; index < 5; index += 1) {
          const health = await call(limited, "GET", "/health", { key: null });
          assert.equal(health.statusCode, 200);
        }
      } finally {
        await limited.app.close().catch(() => undefined);
      }
    });
  } finally {
    if (main !== undefined) await main.app.close().catch(() => undefined);
    if (secure !== undefined) await secure.app.close().catch(() => undefined);
    fixtureServer.closeAllConnections();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
