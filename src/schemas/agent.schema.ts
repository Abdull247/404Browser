import { z } from "zod";
import { navigateSchema, screenshotSchema, selectorSchema } from "./browser.schema.js";
import { createSessionSchema } from "./session.schema.js";

export const agentExecuteSchema = z
  .object({
    sessionId: z.string().min(1).max(100).optional(),
    tool: z.string().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const agentCreateSessionArgsSchema = createSessionSchema;
export const agentNavigateArgsSchema = navigateSchema;
export const agentInspectArgsSchema = z.object({}).strict();
export const agentClickArgsSchema = z.object({ selector: selectorSchema }).strict();
export const agentFillArgsSchema = z
  .object({ selector: selectorSchema, value: z.string().max(20_000) })
  .strict();
export const agentScreenshotArgsSchema = screenshotSchema;
export const agentCloseArgsSchema = z.object({}).strict();

export const agentGetNetworkArgsSchema = z
  .object({
    type: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .transform((value) => value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0))
      .optional(),
    method: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .transform((value) => value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0))
      .optional(),
    failed: z.boolean().optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
    clear: z.boolean().optional(),
  })
  .strict();

export const agentGetConsoleArgsSchema = z
  .object({
    level: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .transform((value) => value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0))
      .optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
    clear: z.boolean().optional(),
  })
  .strict();

export const agentInspectDetailsArgsSchema = z.object({}).strict();
export const agentGetHtmlArgsSchema = z.object({}).strict();

export type AgentExecuteRequest = z.infer<typeof agentExecuteSchema>;
