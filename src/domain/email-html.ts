/**
 * Designed HTML emails for client messages (bill, reminder, receipt).
 * Table layout and inline styles so it renders the same in Gmail, Outlook and phone mail apps.
 * Every email also carries a plain-text part (the SMS text), for clients that don't show HTML.
 */
import type { MessageKind, Vars } from "./templates.js";

const C = {
  page: "#f4f4f2",
  card: "#ffffff",
  text: "#191919",
  muted: "#666666",
  hair: "#e7e7e7",
  accent: "#1b64be",
  soft: "#f0f6fe",
  good: "#0a7d1c",
  goodSoft: "#eaf7ec",
};
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

function esc(s: string | undefined): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
const p = (html: string, style = "") =>
  `<p style="margin:0 0 16px;font:16px/1.55 ${FONT};color:${C.text};${style}">${html}</p>`;

function button(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px">
  <tr><td align="center" bgcolor="${C.accent}" style="border-radius:8px">
    <a href="${esc(href)}" target="_blank" style="display:inline-block;padding:14px 28px;font:600 16px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:8px">${esc(label)}</a>
  </td></tr></table>`;
}

function amountBox(label: string, amount: string, sub: string, tone: "accent" | "good" = "accent"): string {
  const bg = tone === "good" ? C.goodSoft : C.soft;
  const fg = tone === "good" ? C.good : C.text;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px">
  <tr><td bgcolor="${bg}" style="background:${bg};border-radius:10px;padding:18px 20px">
    <div style="font:13px/1.4 ${FONT};color:${C.muted}">${esc(label)}</div>
    <div style="font:700 30px/1.25 ${FONT};color:${fg};margin-top:2px">GHS ${esc(amount)}</div>
    ${sub ? `<div style="font:14px/1.45 ${FONT};color:${C.muted};margin-top:4px">${esc(sub)}</div>` : ""}
  </td></tr></table>`;
}

function fallbackLink(url: string): string {
  return `<p style="margin:0;font:13px/1.5 ${FONT};color:${C.muted}">Button not working? Open this link:<br>
  <a href="${esc(url)}" style="color:${C.accent};word-break:break-all">${esc(url)}</a></p>`;
}

function shell(business: string, preheader: string, body: string): string {
  const initial = esc(business.trim().slice(0, 1).toUpperCase());
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${esc(business)}</title></head>
<body style="margin:0;padding:0;background:${C.page}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page}">
<tr><td align="center" style="padding:28px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
    <tr><td style="padding:0 4px 16px">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td bgcolor="${C.accent}" width="32" height="32" align="center" style="border-radius:8px;font:700 16px/32px ${FONT};color:#ffffff">${initial}</td>
        <td style="padding-left:10px;font:700 16px/1 ${FONT};color:${C.text}">${esc(business)}</td>
      </tr></table>
    </td></tr>
    <tr><td bgcolor="${C.card}" style="background:${C.card};border:1px solid ${C.hair};border-radius:12px;padding:28px 28px 24px">
      ${body}
    </td></tr>
    <tr><td style="padding:16px 4px 0;font:12px/1.5 ${FONT};color:${C.muted}">
      You're receiving this because ${esc(business)} hosts your website.
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

const h1 = (text: string) => `<h1 style="margin:0 0 16px;font:700 22px/1.3 ${FONT};color:${C.text}">${text}</h1>`;

/**
 * Returns the HTML body for client emails, or undefined for kinds that stay plain text (alerts to you).
 * If the client has a custom message, it replaces the greeting paragraph; the layout and button stay.
 */
export function renderEmailHtml(kind: MessageKind, v: Vars, customText?: string): string | undefined {
  const business = v.business ?? "";
  const custom = customText ? p(esc(customText).replace(/\n/g, "<br>")) : null;

  if (kind === "bill") {
    const hasArrears = Boolean(v.arrears?.trim());
    return shell(business, `Your hosting bill for ${v.period} is GHS ${v.amount}.`, [
      h1(`Your hosting bill for ${esc(v.period)}`),
      custom ?? p(`Hi ${esc(v.name)}, here is your monthly hosting bill from ${esc(business)}.`),
      amountBox(`Amount due for ${v.period}`, v.amount ?? "", ""),
      hasArrears ? p(esc(v.arrears!.trim()), `font-size:15px;color:${C.muted}`) : "",
      button(v.pay_url ?? "", hasArrears ? "Pay now" : `Pay GHS ${v.amount} now`),
      p(`Pay with Mobile Money or card, processed securely by Paystack. You can also pay up to ${esc(v.max_prepaid ?? "3")} months ahead from the same page.`, `font-size:14px;color:${C.muted}`),
      fallbackLink(v.pay_url ?? ""),
    ].join("\n"));
  }

  if (kind === "reminder") {
    return shell(business, `Friendly reminder: GHS ${v.outstanding} is outstanding.`, [
      h1("Friendly payment reminder"),
      custom ?? p(`Hi ${esc(v.name)}, just a reminder that your hosting payment is still outstanding.`),
      amountBox("Outstanding", v.outstanding ?? "", `For ${v.unpaid_periods}`),
      button(v.pay_url ?? "", "Pay now"),
      p("Already paid? Thank you, and please ignore this message.", `font-size:14px;color:${C.muted}`),
      fallbackLink(v.pay_url ?? ""),
    ].join("\n"));
  }

  if (kind === "receipt") {
    return shell(business, `Payment received: GHS ${v.amount}. Thank you!`, [
      h1("Payment received, thank you!"),
      custom ?? p(`Hi ${esc(v.name)}, we've received your payment. Your hosting is all set.`),
      amountBox("Amount paid", v.amount ?? "", `Covers ${v.periods}`, "good"),
      p(`Thank you for choosing ${esc(business)}.`, `font-size:15px;color:${C.muted};margin:0`),
    ].join("\n"));
  }

  return undefined;
}
