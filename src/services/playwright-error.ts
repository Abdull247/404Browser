/** Shared helpers to recognize Playwright error classes without importing internals. */

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

export function isPlaywrightTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || /Timeout \d+ms exceeded/i.test(error.message);
}

export function isTargetClosedError(error: unknown): boolean {
  const message = errorMessage(error);
  return /Target page, context or browser has been closed|Target closed|Browser has been closed|browser has disconnected/i.test(
    message,
  );
}

export function isStrictModeViolation(error: unknown): boolean {
  return /strict mode violation/i.test(errorMessage(error));
}
