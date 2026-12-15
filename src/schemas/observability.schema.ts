import { z } from "zod";

export const networkResourceTypeSchema = z.enum([
  "document",
  "stylesheet",
  "script",
  "image",
  "font",
  "xhr",
  "fetch",
  "media",
  "websocket",
  "other",
]);

export const consoleLevelSchema = z.enum(["log", "info", "warn", "error", "debug", "pageerror"]);
function splitCommaList(value: string): string[] {
  return value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** Comma-separated string that becomes a validated non-empty string array. */
function commaListEnum(values: readonly string[], label: string) {
  const valid = new Set(values);
  return z
    .string()
    .trim()
    .min(1)
    .max(500)
    .superRefine((value, ctx) => {
      const entries = splitCommaList(value);
      if (entries.length === 0 || entries.length > 10) {
        ctx.addIssue({ code: "custom", message: `${label} must contain 1 to 10 comma-separated values.` });
        return;
      }
      for (const entry of entries) {
        if (!valid.has(entry)) {
          ctx.addIssue({ code: "custom", message: `Invalid ${label} value "${entry}". Allowed: ${values.join(", ")}.` });
        }
      }
    })
    .transform(splitCommaList)
    .optional();
}

/** Comma-separated HTTP methods that becomes an uppercase string array. */
const commaListMethod = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .superRefine((value, ctx) => {
    const entries = splitCommaList(value);
    if (entries.length === 0 || entries.length > 10) {
      ctx.addIssue({ code: "custom", message: "method must contain 1 to 10 comma-separated values." });
      return;
    }
    for (const entry of entries) {
      if (!/^[A-Za-z]{3,8}$/.test(entry)) {
        ctx.addIssue({ code: "custom", message: `Invalid HTTP method "${entry}".` });
      }
    }
  })
  .transform((value) => splitCommaList(value).map((entry) => entry.toUpperCase()))
  .optional();

/** Comma-separated HTTP status codes that becomes a number array. */
const commaListStatus = z
  .string()
  .trim()
  .min(3)
  .max(100)
  .superRefine((value, ctx) => {
    const entries = splitCommaList(value);
    if (entries.length === 0 || entries.length > 10) {
      ctx.addIssue({ code: "custom", message: "status must contain 1 to 10 comma-separated values." });
      return;
    }
    for (const entry of entries) {
      if (!/^\d{3}$/.test(entry) || Number(entry) < 100 || Number(entry) > 599) {
        ctx.addIssue({ code: "custom", message: `Invalid HTTP status "${entry}". Use 100-599.` });
      }
    }
  })
  .transform((value) => splitCommaList(value).map((entry) => Number(entry)))
  .optional();

const booleanParam = z
  .enum(["true", "false"])
  .transform((value) => value === "true")
  .optional();

export const networkLogQuerySchema = z
  .object({
    type: commaListEnum(
      ["document", "stylesheet", "script", "image", "font", "xhr", "fetch", "media", "websocket", "other"],
      "resource type",
    ),
    method: commaListMethod,
    status: commaListStatus,
    failed: booleanParam,
    limit: z.coerce.number().int().min(1).max(1_000).optional(),
    since: z.coerce.number().int().min(0).optional(),
    clear: booleanParam,
  })
  .strict();

export const consoleLogQuerySchema = z
  .object({
    level: commaListEnum(["log", "info", "warn", "error", "debug", "pageerror"], "console level"),
    limit: z.coerce.number().int().min(1).max(1_000).optional(),
    since: z.coerce.number().int().min(0).optional(),
    clear: booleanParam,
  })
  .strict();

export const pageDetailsQuerySchema = z
  .object({
    details: booleanParam,
  })
  .strict();

export const contentFormatQuerySchema = z
  .object({
    format: z.enum(["text", "html"]).default("text"),
  })
  .strict();

export type NetworkLogQuery = z.infer<typeof networkLogQuerySchema>;
export type ConsoleLogQuery = z.infer<typeof consoleLogQuerySchema>;
export type PageDetailsQuery = z.infer<typeof pageDetailsQuerySchema>;
export type ContentFormatQuery = z.infer<typeof contentFormatQuerySchema>;
