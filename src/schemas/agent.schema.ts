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

export type AgentExecuteRequest = z.infer<typeof agentExecuteSchema>;
