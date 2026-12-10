import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const intList = z
  .string()
  .transform((s) => s.split(",").map((p) => Number(p.trim())))
  .pipe(z.array(z.number().int().positive()).nonempty());

const schema = z.object({
  NODE_ENV: z.string().default("production"),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
  PUBLIC_BASE_URL: z.string().url().transform((u) => u.replace(/\/+$/, "")),
  ADMIN_TOKEN: z.string().min(24, "ADMIN_TOKEN must be at least 24 characters"),
  BUSINESS_NAME: z.string().min(1),
  /** Password for the web dashboard at /dashboard. Falls back to ADMIN_TOKEN if unset. */
  DASHBOARD_PASSWORD: z.string().min(12, "DASHBOARD_PASSWORD must be at least 12 characters").optional(),

  TIMEZONE: z.string().default("Africa/Accra"),
  BILLING_DAY: z.coerce.number().int().min(1).max(28).default(28),
  DAILY_RUN_HOUR: z.coerce.number().int().min(0).max(23).default(9),
  REMINDER_DAYS: intList.prefault("3,7,14"),
  MAX_PREPAID_MONTHS: z.coerce.number().int().min(0).max(12).default(3),
  MAX_UNPAID_MONTHS: z.coerce.number().int().min(0).default(2),
  SCHEDULER_ENABLED: bool.prefault("true"),

  PAYSTACK_SECRET_KEY: z.string().min(1),
  PAYSTACK_FALLBACK_EMAIL_DOMAIN: z.string().default("billing.invalid"),

  MESSAGING_DRY_RUN: bool.prefault("false"),
  MESSAGE_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  /** all = send on every channel the client has (e.g. SMS and email); first = primary only, others as fallback. */
  DELIVERY_MODE: z.enum(["all", "first"]).default("all"),

  SMTP_URL: z.string().optional(),
  EMAIL_FROM: z.string().optional(),

  ARKESEL_API_KEY: z.string().optional(),
  ARKESEL_SENDER_ID: z.string().max(11).optional(),

  WHATSAPP_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_API_VERSION: z.string().default("v21.0"),
  WHATSAPP_LANGUAGE: z.string().default("en"),

  ADMIN_CHANNEL: z.enum(["whatsapp", "sms", "email", "console"]).default("console"),
  ADMIN_RECIPIENT: z.string().default("admin"),
});

export type Config = z.infer<typeof schema>;

export type ClientChannel = "whatsapp" | "sms" | "email";

/** Channels that can actually send right now. Unconfigured channels are skipped when choosing where to deliver. */
export function enabledChannels(cfg: Config): Set<ClientChannel> {
  if (cfg.MESSAGING_DRY_RUN) return new Set(["whatsapp", "sms", "email"]);
  const on = new Set<ClientChannel>();
  if (cfg.SMTP_URL && cfg.EMAIL_FROM) on.add("email");
  if (cfg.ARKESEL_API_KEY && cfg.ARKESEL_SENDER_ID) on.add("sms");
  if (cfg.WHATSAPP_TOKEN && cfg.WHATSAPP_PHONE_NUMBER_ID) on.add("whatsapp");
  return on;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
