import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { clientIdFromDigest, digestApiKey, type AppConfig } from "../config/env.js";
import { failure } from "../utils/errors.js";

/** Authenticated caller identity. It contains no API key material. */
export interface ApiClient {
  id: string;
}

declare module "fastify" {
  interface FastifyRequest {
    apiClient?: ApiClient;
  }
}

/**
 * Validate an Authorization header without leaking key material.
 * Keys are compared as SHA-256 digests with a constant-time comparison.
 */
export function authenticateApiKey(authorization: string | undefined, config: AppConfig): ApiClient | null {
  if (typeof authorization !== "string") return null;

  const match = /^Bearer +(\S+)$/i.exec(authorization.trim());
  const token = match?.[1];
  if (token === undefined) return null;

  const candidate = Buffer.from(digestApiKey(token), "hex");
  let matchedDigest: string | null = null;

  // Compare against every configured key so a match position is not obvious
  // from timing.
  for (const digest of config.apiKeyDigests) {
    const expected = Buffer.from(digest, "hex");
    if (expected.length === candidate.length && timingSafeEqual(candidate, expected)) {
      matchedDigest = digest;
    }
  }

  return matchedDigest === null ? null : { id: clientIdFromDigest(matchedDigest) };
}

/**
 * Fastify preHandler for every /v1 route. On success it attaches the hashed
 * client identity to the request. The rate limiter runs before this hook.
 */
export function createAuthenticationHook(config: AppConfig) {
  return async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
    const client = authenticateApiKey(request.headers.authorization, config);
    if (client === null) {
      reply.header("WWW-Authenticate", 'Bearer realm="404Browser"');
      return reply.code(401).send(failure("UNAUTHORIZED", "A valid Bearer API key is required."));
    }
    request.apiClient = client;
  };
}

export function requireApiClient(request: FastifyRequest): ApiClient {
  if (request.apiClient === undefined) {
    // This is a programming error: the authentication hook must run first.
    throw new Error("Authenticated API client missing from request.");
  }
  return request.apiClient;
}
