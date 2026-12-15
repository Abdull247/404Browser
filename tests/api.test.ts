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

    await t.test("11. maximum concurrent session limit is enforced", async () => {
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

    await t.test("12. idle sessions are cleaned up automatically", async () => {
      const idleSession = await createSession(main!);
      const expired = await waitFor(async () => {
        const response = await call(main!, "GET", `/v1/sessions/${idleSession.id}`);
        return response.statusCode === 404 && response.json.error.code === "SESSION_NOT_FOUND";
      }, 9_000, 250);

      assert.equal(expired, true, "idle session was not expired by the cleanup timer");
      const metrics = await call(main!, "GET", "/v1/metrics");
      assert.equal(metrics.json.data.activeSessions, 0);
    });

    await t.test("13. browser disconnection is handled safely and Chromium restarts", async () => {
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

    await t.test("14. blocked internal destinations are rejected before any connection", async () => {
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

    await t.test("15. unknown endpoints use the error envelope", async () => {
      const response = await call(main!, "GET", "/v1/does-not-exist");
      assert.equal(response.statusCode, 404);
      assert.equal(response.json.success, false);
      assert.equal(response.json.error.code, "NOT_FOUND");
      assert.equal(typeof response.json.error.message, "string");
    });

    await t.test("16. API rate limiting returns 429 and uses separate buckets per API key", async () => {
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
