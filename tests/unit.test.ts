import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadConfig, type AppConfig } from "../src/config/env.js";
import { authenticateApiKey } from "../src/middleware/authentication.js";
import { FixedWindowRateLimiter } from "../src/middleware/rate-limit.js";
import { AppError } from "../src/utils/errors.js";
import { NetworkGuard } from "../src/utils/network-security.js";

function configWith(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return loadConfig({ API_KEYS: "alpha-key,beta-key", ...overrides });
}

test("configuration loads defaults and hashes API keys", () => {
  const config = configWith();
  assert.equal(config.nodeEnv, "production");
  assert.equal(config.port, 3000);
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.maxSessions, 5);
  assert.equal(config.sessionIdleTimeoutMs, 900_000);
  assert.equal(config.navigationTimeoutMs, 30_000);
  assert.equal(config.actionTimeoutMs, 10_000);
  assert.equal(config.screenshotMaxAgeMs, 86_400_000);
  assert.equal(config.rateLimitMax, 120);
  assert.equal(config.chromiumNoSandbox, false);
  assert.equal(config.apiKeyDigests.length, 2);
  assert.equal(new Set(config.apiKeyDigests).size, 2);
  assert.ok(config.screenshotDir.endsWith("screenshots"));

  const serialized = JSON.stringify(config);
  assert.equal(serialized.includes("alpha-key"), false);
  assert.equal(serialized.includes("beta-key"), false);
  for (const digest of config.apiKeyDigests) {
    assert.match(digest, /^[0-9a-f]{64}$/);
  }

  const deduped = loadConfig({ API_KEYS: "same-key, same-key ,same-key" });
  assert.equal(deduped.apiKeyDigests.length, 1);
});

test("configuration rejects missing or invalid values with clear messages", () => {
  assert.throws(
    () => loadConfig({}),
    (error: unknown) => error instanceof ConfigError && /API_KEYS/.test(error.message),
  );
  assert.throws(
    () => loadConfig({ API_KEYS: " , " }),
    (error: unknown) => error instanceof ConfigError && /API_KEYS/.test(error.message),
  );
  assert.throws(
    () => loadConfig({ API_KEYS: "key with space" }),
    (error: unknown) => error instanceof ConfigError && /whitespace/.test(error.message),
  );
  assert.throws(
    () => loadConfig({ API_KEYS: "valid-key", PORT: "not-a-port" }),
    (error: unknown) => error instanceof ConfigError && /PORT/.test(error.message),
  );
  assert.throws(
    () => loadConfig({ API_KEYS: "valid-key", MAX_SESSIONS: "0" }),
    (error: unknown) => error instanceof ConfigError && /MAX_SESSIONS/.test(error.message),
  );
  assert.throws(
    () => loadConfig({ API_KEYS: "valid-key", LOG_LEVEL: "verbose" }),
    (error: unknown) => error instanceof ConfigError && /LOG_LEVEL/.test(error.message),
  );
  assert.throws(
    () => loadConfig({ API_KEYS: "valid-key", TRUST_PROXY: "maybe" }),
    (error: unknown) => error instanceof ConfigError && /TRUST_PROXY/.test(error.message),
  );
  // Error messages never contain the supplied key.
  try {
    loadConfig({ API_KEYS: "valid-key", PORT: "bad" });
    assert.fail("Expected ConfigError");
  } catch (error) {
    assert.equal(String(error).includes("valid-key"), false);
  }
});

test("authentication accepts only configured Bearer keys and returns a non-secret identity", () => {
  const config = configWith();
  const alpha = authenticateApiKey("Bearer alpha-key", config);
  assert.ok(alpha);
  assert.match(alpha.id, /^client_[0-9a-f]{16}$/);
  assert.equal(alpha.id.includes("alpha-key"), false);

  const alphaLower = authenticateApiKey("bearer alpha-key", config);
  assert.equal(alphaLower?.id, alpha.id);
  assert.equal(authenticateApiKey("Bearer   alpha-key", config)?.id, alpha.id);

  const beta = authenticateApiKey("Bearer beta-key", config);
  assert.ok(beta);
  assert.notEqual(beta.id, alpha.id);

  assert.equal(authenticateApiKey("Bearer wrong-key", config), null);
  assert.equal(authenticateApiKey("Basic alpha-key", config), null);
  assert.equal(authenticateApiKey("Bearer", config), null);
  assert.equal(authenticateApiKey("Bearer alpha-key extra", config), null);
  assert.equal(authenticateApiKey(undefined, config), null);
  assert.equal(authenticateApiKey("", config), null);
});

test("fixed-window rate limiter allows up to the limit and resets", () => {
  const limiter = new FixedWindowRateLimiter(2, 1_000);
  const start = 100_000;

  const first = limiter.consume("client:a", start);
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 1);
  assert.equal(first.limit, 2);

  const second = limiter.consume("client:a", start + 10);
  assert.equal(second.allowed, true);
  assert.equal(second.remaining, 0);

  const third = limiter.consume("client:a", start + 20);
  assert.equal(third.allowed, false);
  assert.equal(third.remaining, 0);
  assert.equal(third.resetAt, start + 1_000);

  const otherClient = limiter.consume("client:b", start + 20);
  assert.equal(otherClient.allowed, true);

  const afterReset = limiter.consume("client:a", start + 1_001);
  assert.equal(afterReset.allowed, true);
  assert.equal(afterReset.remaining, 1);
});

test("network guard blocks loopback, private, link-local, reserved and malformed destinations", async () => {
  const guard = new NetworkGuard();
  const blockedUrls = [
    "http://127.0.0.1/",
    "http://127.1/",
    "http://localhost/",
    "http://localhost./",
    "http://api.localhost/",
    "http://0.0.0.0/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://100.64.0.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://2852039166/latest/meta-data/",
    "http://2130706433/",
    "http://0x7f000001/",
    "http://[::1]/",
    "http://[::]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[2002:7f00:1::]/",
    "http://[2001:db8::1]/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://printer.local/",
    "http://service.home.arpa/",
    "http://intranet/",
    "file:///etc/passwd",
    "ftp://example.com/",
    "javascript:alert(1)",
    "http://user:password@8.8.8.8/",
    "not a url",
  ];

  for (const url of blockedUrls) {
    await assert.rejects(
      guard.assertUrlAllowed(url),
      (error: unknown) => error instanceof AppError && error.code === "DESTINATION_BLOCKED",
      `Expected blocked: ${url}`,
    );
  }
});

test("network guard allows public IP literals and only relaxes rules for the test option", async () => {
  const guard = new NetworkGuard();
  assert.deepEqual((await guard.assertUrlAllowed("https://8.8.8.8/path")).addresses, ["8.8.8.8"]);
  assert.deepEqual((await guard.assertUrlAllowed("http://1.1.1.1:8080/")).addresses, ["1.1.1.1"]);
  assert.deepEqual((await guard.assertUrlAllowed("https://[2606:4700:4700::1111]/")).addresses, [
    "2606:4700:4700::1111",
  ]);
  assert.equal(guard.isBlockedAddress("8.8.8.8"), false);
  assert.equal(guard.isBlockedAddress("127.0.0.1"), true);

  const testGuard = new NetworkGuard({ allowPrivateNetwork: true });
  const local = await testGuard.assertUrlAllowed("http://127.0.0.1:8080/test-page");
  assert.deepEqual(local.addresses, ["127.0.0.1"]);
  await assert.rejects(
    testGuard.assertUrlAllowed("file:///etc/passwd"),
    (error: unknown) => error instanceof AppError && error.code === "DESTINATION_BLOCKED",
  );
});
