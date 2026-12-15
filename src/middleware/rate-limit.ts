import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppConfig } from "../config/env.js";
import { failure } from "../utils/errors.js";
import { authenticateApiKey } from "./authentication.js";

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

/** Small in-memory fixed-window limiter. State is local to one process. */
export class FixedWindowRateLimiter {
  private static readonly PRUNE_THRESHOLD = 10_000;
  private static readonly MAX_BUCKETS = 50_000;
  private static readonly OVERFLOW_KEY = "__overflow__";

  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private lastPruneAt = 0;

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  consume(key: string, now: number = Date.now()): RateLimitDecision {
    // Prune expired buckets at most once per window, so many distinct keys
    // cannot turn every request into an O(n) scan.
    if (this.buckets.size >= FixedWindowRateLimiter.PRUNE_THRESHOLD && now - this.lastPruneAt >= this.windowMs) {
      this.prune(now);
      this.lastPruneAt = now;
    }

    let bucketKey = key;
    let bucket = this.buckets.get(bucketKey);
    if (bucket === undefined && this.buckets.size >= FixedWindowRateLimiter.MAX_BUCKETS) {
      // Bound memory under a flood of distinct keys. All excess keys share one
      // overflow bucket, which still enforces the request limit.
      bucketKey = FixedWindowRateLimiter.OVERFLOW_KEY;
      bucket = this.buckets.get(bucketKey);
    }

    if (bucket === undefined || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(bucketKey, bucket);
    }

    bucket.count += 1;
    return {
      allowed: bucket.count <= this.maxRequests,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - bucket.count),
      resetAt: bucket.resetAt,
    };
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now >= bucket.resetAt) this.buckets.delete(key);
    }
  }
}

/**
 * Rate limit by authenticated client. Missing or invalid credentials share a
 * bucket per source IP so rotating fake keys does not create new quotas.
 */
export function createRateLimitHook(config: AppConfig) {
  const limiter = new FixedWindowRateLimiter(config.rateLimitMax, config.rateLimitWindowMs);

  return async function rateLimit(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    const client = authenticateApiKey(request.headers.authorization, config);
    const bucketKey = client !== null ? `client:${client.id}` : `unauthenticated:${request.ip}`;

    const now = Date.now();
    const decision = limiter.consume(bucketKey, now);
    const retryAfterSeconds = Math.max(1, Math.ceil((decision.resetAt - now) / 1000));

    reply.header("RateLimit-Limit", String(decision.limit));
    reply.header("RateLimit-Remaining", String(decision.remaining));
    reply.header("RateLimit-Reset", String(retryAfterSeconds));

    if (!decision.allowed) {
      reply.header("Retry-After", String(retryAfterSeconds));
      return reply.code(429).send(failure("RATE_LIMITED", "Too many requests. Try again later."));
    }
  };
}
