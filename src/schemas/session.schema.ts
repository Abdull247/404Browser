import { z } from "zod";

export const viewportSchema = z
  .object({
    width: z.number().int().min(320).max(3840),
    height: z.number().int().min(240).max(2160),
  })
  .strict();

export const localeSchema = z
  .string()
  .min(2)
  .max(35)
  .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/, "Invalid locale. Use a language tag such as en-US.");

export const timezoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((timezone) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
      return true;
    } catch {
      return false;
    }
  }, "Invalid IANA time zone. Use a value such as UTC or America/New_York.");

export const userAgentSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/[\r\n]/.test(value), "User agent must be a single line.");

export const createSessionSchema = z
  .object({
    viewport: viewportSchema.optional(),
    locale: localeSchema.optional(),
    timezone: timezoneSchema.optional(),
    userAgent: userAgentSchema.optional(),
    colorScheme: z.enum(["light", "dark"]).optional(),
    captureNetwork: z.boolean().optional(),
    captureConsole: z.boolean().optional(),
  })
  .strict();

export type CreateSessionRequestBody = z.infer<typeof createSessionSchema>;
