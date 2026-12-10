import nodemailer from "nodemailer";
import type { Config } from "../config.js";
import type { Rendered } from "../domain/templates.js";

export type Channel = "whatsapp" | "sms" | "email" | "console";

export interface Provider {
  send(recipient: string, msg: Rendered): Promise<{ id?: string }>;
}

/** Thrown for failures that retrying cannot fix (bad number, rejected template, missing config). */
export class PermanentError extends Error {}

/** Turns a non-2xx HTTP response into a retryable or permanent error. */
async function httpError(provider: string, res: Response): Promise<Error> {
  const body = (await res.text().catch(() => "")).slice(0, 500);
  const msg = `${provider} HTTP ${res.status}: ${body}`;
  const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
  return retryable ? new Error(msg) : new PermanentError(msg);
}

export class ConsoleProvider implements Provider {
  constructor(private log: (msg: string) => void = console.log) {}
  async send(recipient: string, msg: Rendered) {
    this.log(`[console message] to=${recipient} subject="${msg.subject}"\n${msg.text}`);
    return { id: `console-${Date.now()}` };
  }
}

export class EmailProvider implements Provider {
  private transport;
  constructor(smtpUrl: string, private from: string) {
    this.transport = nodemailer.createTransport(smtpUrl);
  }
  async send(recipient: string, msg: Rendered) {
    const info = await this.transport.sendMail({
      from: this.from,
      to: recipient,
      subject: msg.subject,
      text: msg.text,
      ...(msg.html ? { html: msg.html } : {}),
    });
    return { id: info.messageId };
  }
}

/**
 * Replaces typographic characters with plain ones. A single character outside the GSM SMS alphabet
 * (an en dash, curly quote, ...) turns the whole SMS into Unicode: 70 chars per part instead of 160.
 */
export function toGsmText(text: string): string {
  return text
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/[\u00A0\u2009\u202F]/g, " ")
    .replace(/\u00B7/g, "-");
}

/** Arkesel SMS (Ghana). https://developers.arkesel.com */
export class ArkeselSmsProvider implements Provider {
  constructor(private apiKey: string, private sender: string) {}
  async send(recipient: string, msg: Rendered) {
    const res = await fetch("https://sms.arkesel.com/api/v2/sms/send", {
      method: "POST",
      headers: { "api-key": this.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ sender: this.sender, message: toGsmText(msg.text), recipients: [recipient] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw await httpError("Arkesel", res);
    const json = (await res.json()) as { status?: string; message?: string; data?: { id?: string }[] };
    if (json.status !== "success") throw new Error(`Arkesel: ${json.message ?? JSON.stringify(json)}`);
    return { id: json.data?.[0]?.id };
  }
}

/** WhatsApp Cloud API (Meta). Sends an approved template message. */
export class WhatsAppProvider implements Provider {
  constructor(
    private token: string,
    private phoneNumberId: string,
    private apiVersion: string,
    private language: string,
  ) {}
  async send(recipient: string, msg: Rendered) {
    const res = await fetch(`https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: recipient,
        type: "template",
        template: {
          name: msg.whatsapp.template,
          language: { code: this.language },
          components: [
            { type: "body", parameters: msg.whatsapp.params.map((text) => ({ type: "text", text })) },
          ],
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw await httpError("WhatsApp", res);
    const json = (await res.json()) as { messages?: { id: string }[] };
    return { id: json.messages?.[0]?.id };
  }
}

class Unconfigured implements Provider {
  constructor(private channel: string) {}
  async send(): Promise<never> {
    throw new PermanentError(`${this.channel} provider is not configured`);
  }
}

export function createProviders(cfg: Config, log?: (msg: string) => void): Record<Channel, Provider> {
  const console_ = new ConsoleProvider(log);
  if (cfg.MESSAGING_DRY_RUN) {
    return { whatsapp: console_, sms: console_, email: console_, console: console_ };
  }
  return {
    console: console_,
    email: cfg.SMTP_URL && cfg.EMAIL_FROM ? new EmailProvider(cfg.SMTP_URL, cfg.EMAIL_FROM) : new Unconfigured("email"),
    sms:
      cfg.ARKESEL_API_KEY && cfg.ARKESEL_SENDER_ID
        ? new ArkeselSmsProvider(cfg.ARKESEL_API_KEY, cfg.ARKESEL_SENDER_ID)
        : new Unconfigured("sms"),
    whatsapp:
      cfg.WHATSAPP_TOKEN && cfg.WHATSAPP_PHONE_NUMBER_ID
        ? new WhatsAppProvider(cfg.WHATSAPP_TOKEN, cfg.WHATSAPP_PHONE_NUMBER_ID, cfg.WHATSAPP_API_VERSION, cfg.WHATSAPP_LANGUAGE)
        : new Unconfigured("whatsapp"),
  };
}
