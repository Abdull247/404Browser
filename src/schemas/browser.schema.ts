import { z } from "zod";

export const waitUntilSchema = z.enum(["load", "domcontentloaded", "networkidle", "commit"]);

export const navigateSchema = z
  .object({
    url: z.string().min(1).max(2048),
    waitUntil: waitUntilSchema.optional(),
  })
  .strict();

export const selectorSchema = z.string().trim().min(1).max(1000);

export const clickActionSchema = z
  .object({
    action: z.literal("click"),
    selector: selectorSchema,
  })
  .strict();

export const fillActionSchema = z
  .object({
    action: z.literal("fill"),
    selector: selectorSchema,
    value: z.string().max(20_000),
  })
  .strict();

export const typeActionSchema = z
  .object({
    action: z.literal("type"),
    selector: selectorSchema,
    text: z.string().min(1).max(20_000),
  })
  .strict();

export const selectActionSchema = z
  .object({
    action: z.literal("select"),
    selector: selectorSchema,
    values: z.array(z.string().max(1_000)).min(1).max(20),
  })
  .strict();

export const pressActionSchema = z
  .object({
    action: z.literal("press"),
    key: z.string().min(1).max(50),
    selector: selectorSchema.optional(),
  })
  .strict();

export const scrollActionSchema = z
  .object({
    action: z.literal("scroll"),
    selector: selectorSchema.optional(),
    deltaX: z.number().int().min(-100_000).max(100_000).optional(),
    deltaY: z.number().int().min(-100_000).max(100_000).optional(),
  })
  .strict();

export const waitActionSchema = z
  .object({
    action: z.literal("wait"),
    selector: selectorSchema,
    state: z.enum(["attached", "detached", "visible", "hidden"]).optional(),
  })
  .strict();

export const interactionSchema = z.discriminatedUnion("action", [
  clickActionSchema,
  fillActionSchema,
  typeActionSchema,
  selectActionSchema,
  pressActionSchema,
  scrollActionSchema,
  waitActionSchema,
]);

export const screenshotSchema = z
  .object({
    fullPage: z.boolean().optional(),
    type: z.literal("png").optional(),
  })
  .strict();

export type NavigateRequest = z.infer<typeof navigateSchema>;
export type InteractionRequest = z.infer<typeof interactionSchema>;
export type ScreenshotRequest = z.infer<typeof screenshotSchema>;
