import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";

export type NodeEnvironment = "development" | "test" | "production";

export interface AppConfig {
  readonly nodeEnv: NodeEnvironment;
  readonly host: string;
  readonly port: number;
  /** SHA-256 hex digests of the configured API keys. Raw keys are never stored. */
  readonly apiKeyDigests: readonly string[];
  readonly maxSessions: number;
  readonly sessionIdleTimeoutMs: number;
  readonly navigationTimeoutMs: number;
  readonly actionTimeoutMs: number;
  readonly screenshotDir: string;
  readonly screenshotMaxAgeMs: number;
  readonly screenshotMaxBytes: number;
  readonly contentMaxChars: number;
  readonly networkEventBufferCapacity: number;
  readonly consoleEventBufferCapacity: number;
  readonly detailCollectionLimits: DetailCollectionLimits;
  readonly htmlMaxChars: number;
  readonly maxSettleMs: number;
  readonly rateLimitMax: number;
  readonly rateLimitWindowMs: number;
  readonly logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  readonly trustProxy: boolean;
  readonly chromiumNoSandbox: boolean;
}

export interface DetailCollectionLimits {
  readonly links: number;
  readonly images: number;
  readonly scripts: number;
  readonly forms: number;
  readonly formInputs: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const integerFromEnv = (fallback: number, min: number, max: number) =>
  z.preprocess(
    (value) => (value === undefined || value === "" ? fallback : value),
    z.coerce.number().int().min(min).max(max),
  );

const booleanFromEnv = (fallback: boolean) =>
  z.preprocess((value) => {
    if (value === undefined || value === "") return fallback;
    if (typeof value === "boolean") return value;
    const text = String(value).trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(text)) return true;
    if (["0", "false", "no", "off"].includes(text)) return false;
    return value;
  }, z.boolean());

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
  PORT: integerFromEnv(3000, 1, 65_535),
  HOST: z.string().trim().min(1).max(255).default("0.0.0.0"),
  API_KEYS: z.string().optional(),
  MAX_SESSIONS: integerFromEnv(5, 1, 1_000),
  SESSION_IDLE_TIMEOUT: integerFromEnv(900_000, 100, 86_400_000),
  NAVIGATION_TIMEOUT: integerFromEnv(30_000, 100, 300_000),
  ACTION_TIMEOUT: integerFromEnv(10_000, 50, 300_000),
  SCREENSHOT_DIR: z.string().trim().min(1).max(1_000).default("./screenshots"),
  SCREENSHOT_MAX_AGE: integerFromEnv(86_400_000, 100, 31_536_000_000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  RATE_LIMIT_MAX: integerFromEnv(120, 1, 1_000_000),
  RATE_LIMIT_WINDOW_MS: integerFromEnv(60_000, 1_000, 86_400_000),
  CONTENT_MAX_CHARS: integerFromEnv(20_000, 100, 1_000_000),
  NETWORK_BUFFER_CAPACITY: integerFromEnv(500, 10, 10_000),
  CONSOLE_BUFFER_CAPACITY: integerFromEnv(500, 10, 10_000),
  HTML_MAX_CHARS: integerFromEnv(100_000, 500, 1_000_000),
  MAX_SETTLE_MS: integerFromEnv(3_000, 0, 30_000),
  SCREENSHOT_MAX_BYTES: integerFromEnv(5 * 1024 * 1024, 1_024, 50 * 1024 * 1024),
  TRUST_PROXY: booleanFromEnv(false),
  CHROMIUM_NO_SANDBOX: booleanFromEnv(false),
});

export function digestApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

export function clientIdFromDigest(digest: string): string {
  return `client_${digest.slice(0, 16)}`;
}

/**
 * Load and validate configuration from an environment object.
 * Error messages list variable names and rules, never variable values.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid environment configuration: ${details}`);
  }

  const rawKeys = (parsed.data.API_KEYS ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter((key) => key.length > 0);

  if (rawKeys.length === 0) {
    throw new ConfigError("Invalid environment configuration: API_KEYS must contain at least one key.");
  }
  if (rawKeys.some((key) => /\s/.test(key))) {
    throw new ConfigError("Invalid environment configuration: API_KEYS entries must not contain whitespace.");
  }

  const uniqueKeys = [...new Set(rawKeys)];
  const apiKeyDigests = uniqueKeys.map(digestApiKey);

  return Object.freeze({
    nodeEnv: parsed.data.NODE_ENV,
    host: parsed.data.HOST,
    port: parsed.data.PORT,
    apiKeyDigests,
    maxSessions: parsed.data.MAX_SESSIONS,
    sessionIdleTimeoutMs: parsed.data.SESSION_IDLE_TIMEOUT,
    navigationTimeoutMs: parsed.data.NAVIGATION_TIMEOUT,
    actionTimeoutMs: parsed.data.ACTION_TIMEOUT,
    screenshotDir: path.resolve(parsed.data.SCREENSHOT_DIR),
    screenshotMaxAgeMs: parsed.data.SCREENSHOT_MAX_AGE,
    screenshotMaxBytes: parsed.data.SCREENSHOT_MAX_BYTES,
    contentMaxChars: parsed.data.CONTENT_MAX_CHARS,
    networkEventBufferCapacity: parsed.data.NETWORK_BUFFER_CAPACITY,
    consoleEventBufferCapacity: parsed.data.CONSOLE_BUFFER_CAPACITY,
    detailCollectionLimits: Object.freeze({
      links: 100,
      images: 100,
      scripts: 100,
      forms: 50,
      formInputs: 50,
    }),
    htmlMaxChars: parsed.data.HTML_MAX_CHARS,
    maxSettleMs: parsed.data.MAX_SETTLE_MS,
    rateLimitMax: parsed.data.RATE_LIMIT_MAX,
    rateLimitWindowMs: parsed.data.RATE_LIMIT_WINDOW_MS,
    logLevel: parsed.data.LOG_LEVEL,
    trustProxy: parsed.data.TRUST_PROXY,
    chromiumNoSandbox: parsed.data.CHROMIUM_NO_SANDBOX,
  });
}
