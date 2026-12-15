import type { FastifyError, FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { AppError, failure } from "../utils/errors.js";

const MAX_ISSUE_SUMMARY_LENGTH = 500;

export function summarizeZodIssues(error: ZodError, maxIssues = 5): string {
  const summary = error.issues
    .slice(0, maxIssues)
    .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
    .join("; ");
  return summary.length > MAX_ISSUE_SUMMARY_LENGTH ? `${summary.slice(0, MAX_ISSUE_SUMMARY_LENGTH - 3)}...` : summary;
}

export function buildZodError(code: string, prefix: string, error: ZodError): AppError {
  return new AppError(code, `${prefix}: ${summarizeZodIssues(error)}`, 400);
}

/**
 * Convert every failure to the stable error envelope. Unknown errors never
 * expose stack traces, file paths or infrastructure details.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send(failure("NOT_FOUND", "The requested endpoint does not exist."));
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode >= 500) {
        request.log.warn({ code: error.code, statusCode: error.statusCode }, "Request failed");
      }
      void reply.code(error.statusCode).send(failure(error.code, error.message));
      return;
    }

    if (error instanceof ZodError) {
      void reply
        .code(400)
        .send(failure("VALIDATION_ERROR", `Invalid request: ${summarizeZodIssues(error)}`));
      return;
    }

    const statusCode = typeof error.statusCode === "number" ? error.statusCode : 500;

    if (statusCode === 413) {
      void reply.code(413).send(failure("PAYLOAD_TOO_LARGE", "The request body is too large."));
      return;
    }
    if (statusCode === 415) {
      void reply
        .code(415)
        .send(failure("UNSUPPORTED_MEDIA_TYPE", "Use Content-Type: application/json for request bodies."));
      return;
    }
    if (statusCode === 400) {
      void reply.code(400).send(failure("INVALID_REQUEST", "The request body or parameters are invalid."));
      return;
    }
    if (statusCode >= 400 && statusCode < 500) {
      void reply.code(statusCode).send(failure("INVALID_REQUEST", "The request is invalid."));
      return;
    }

    request.log.error({ err: error }, "Unhandled request error");
    void reply.code(500).send(failure("INTERNAL_ERROR", "An internal server error occurred."));
  });
}
