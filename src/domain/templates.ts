import { renderEmailHtml } from "./email-html.js";

export type MessageKind = "bill" | "reminder" | "receipt" | "admin_overdue" | "admin_alert";

export type Vars = Record<string, string>;

/** Default texts for SMS and email. Placeholders: {{name}}, {{amount}}, ... Clients can override per kind. */
export const DEFAULT_TEMPLATES: Record<MessageKind, { subject: string; text: string }> = {
  bill: {
    subject: "{{business}}: your hosting bill for {{period}}",
    text:
      "Hi {{name}}, your hosting bill from {{business}} for {{period}} is GHS {{amount}}.{{arrears}}\n" +
      "Pay with MoMo or card: {{pay_url}}",
  },
  reminder: {
    subject: "{{business}}: payment reminder",
    text:
      "Hi {{name}}, a friendly reminder that GHS {{outstanding}} is outstanding for your hosting " +
      "({{unpaid_months}} month(s): {{unpaid_periods}}).\nPay here: {{pay_url}}",
  },
  receipt: {
    subject: "{{business}}: payment received, thank you",
    text: "Thank you {{name}}! We received GHS {{amount}} for your hosting, covering {{periods}}.",
  },
  admin_overdue: {
    subject: "[Billing] {{name}} has {{unpaid_months}} unpaid months",
    text:
      "{{name}} ({{code}}) has {{unpaid_months}} consecutive unpaid months ({{unpaid_periods}}), " +
      "GHS {{outstanding}} outstanding. Time to talk to them or take the site down.",
  },
  admin_alert: {
    subject: "[Billing] {{title}}",
    text: "{{text}}",
  },
};

/**
 * WhatsApp business-initiated messages must use templates pre-approved by Meta.
 * Create templates with these names and with body variables {{1}}, {{2}}, ... in this order.
 */
export const WHATSAPP_TEMPLATES: Record<MessageKind, { name: string; params: string[] }> = {
  bill: { name: "hosting_bill", params: ["name", "period", "amount", "pay_url"] },
  reminder: { name: "hosting_reminder", params: ["name", "outstanding", "unpaid_periods", "pay_url"] },
  receipt: { name: "hosting_receipt", params: ["name", "amount", "periods"] },
  admin_overdue: { name: "hosting_admin_alert", params: ["text"] },
  admin_alert: { name: "hosting_admin_alert", params: ["text"] },
};

export function render(template: string, vars: Vars): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) => vars[key] ?? "");
}

export interface Rendered {
  subject: string;
  /** Plain text: the SMS body, and the plain-text part of emails. */
  text: string;
  /** Designed HTML email body (client messages only). */
  html?: string;
  whatsapp: { template: string; params: string[] };
}

export function renderMessage(kind: MessageKind, vars: Vars, overrides: Partial<Record<string, string>> = {}): Rendered {
  const base = DEFAULT_TEMPLATES[kind];
  const text = render(overrides[kind] ?? base.text, vars);
  const wa = WHATSAPP_TEMPLATES[kind];
  // Admin WhatsApp alerts carry the full rendered text as a single parameter.
  const waVars: Vars = { ...vars, text };
  return {
    subject: render(overrides[`${kind}_subject`] ?? base.subject, vars),
    text,
    html: renderEmailHtml(kind, vars, overrides[kind] ? text : undefined),
    whatsapp: { template: wa.name, params: wa.params.map((p) => waVars[p] ?? "") },
  };
}
