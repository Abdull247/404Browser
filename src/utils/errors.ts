export interface ApiFailure {
  success: false;
  error: {
    code: string;
    message: string;
  };
}

/** An error that is safe to show to an API client. */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 500) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function failure(code: string, message: string): ApiFailure {
  return { success: false, error: { code, message } };
}

export const errors = {
  unauthorized(): AppError {
    return new AppError("UNAUTHORIZED", "A valid Bearer API key is required.", 401);
  },
  rateLimited(): AppError {
    return new AppError("RATE_LIMITED", "Too many requests. Try again later.", 429);
  },
  notFound(message = "The requested resource does not exist."): AppError {
    return new AppError("NOT_FOUND", message, 404);
  },
  sessionNotFound(): AppError {
    return new AppError("SESSION_NOT_FOUND", "The requested browser session does not exist.", 404);
  },
  sessionLimitReached(): AppError {
    return new AppError(
      "SESSION_LIMIT_REACHED",
      "The maximum number of concurrent browser sessions has been reached.",
      429,
    );
  },
  destinationBlocked(message = "The destination is not allowed."): AppError {
    return new AppError("DESTINATION_BLOCKED", message, 403);
  },
  invalidUrl(): AppError {
    return new AppError("INVALID_URL", "The URL is not valid. Include the http:// or https:// scheme.", 400);
  },
  invalidRequest(message: string): AppError {
    return new AppError("INVALID_REQUEST", message, 400);
  },
  browserUnavailable(message = "The browser is not available. Try again shortly."): AppError {
    return new AppError("BROWSER_UNAVAILABLE", message, 503);
  },
  navigationFailed(message = "The page could not be loaded."): AppError {
    return new AppError("NAVIGATION_FAILED", message, 502);
  },
  actionFailed(message: string, statusCode = 422): AppError {
    return new AppError("INTERACTION_FAILED", message, statusCode);
  },
  actionTimedOut(): AppError {
    return new AppError("ACTION_TIMEOUT", "The browser action timed out.", 504);
  },
  screenshotFailed(message = "The screenshot could not be captured."): AppError {
    return new AppError("SCREENSHOT_FAILED", message, 500);
  },
  screenshotNotFound(): AppError {
    return new AppError("SCREENSHOT_NOT_FOUND", "The requested screenshot does not exist.", 404);
  },
  screenshotTooLarge(message = "The screenshot exceeds the configured size limit."): AppError {
    return new AppError("SCREENSHOT_TOO_LARGE", message, 413);
  },
} as const;
