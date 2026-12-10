/**
 * Designed HTML emails for client messages (bill, reminder, receipt).
 * Table layout and inline styles so it renders the same in Gmail, Outlook and phone mail apps.
 * Every email also carries a plain-text part (the SMS text), for clients that don't show HTML.
 */
import type { MessageKind, Vars } from "./templates.js";

// The dashboard's palette and type (src/http/dashboard/html.ts), so emails look like the same product.
const C = {
  page: "#000000",
  panel: "#0c0c0c",
  panel2: "#111111",
  text: "#f2f2f2",
  muted: "#8a8a8a",
  faint: "#5c5c5c",
  hair: "#1f1f1f",
  hair2: "#2c2c2c",
  bracket: "#5a5a5a",
  bracketHi: "#e6e6e6",
  accent: "#f26522",
  accentInk: "#ff8a4c",
  onAccent: "#0c0c0c",
  good: "#1fc77e",
};
const SANS = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "'JetBrains Mono','SFMono-Regular',ui-monospace,Menlo,Consolas,'Liberation Mono',monospace";
/** Monospace uppercase label, like the dashboard's eyebrows and table heads. */
const LABEL = `font-family:${MONO};font-size:11px;line-height:1.4;text-transform:uppercase;letter-spacing:.16em;color:${C.muted}`;

function esc(s: string | undefined): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
const p = (html: string, style = "") =>
  `<p style="margin:0 0 16px;font:15px/1.6 ${SANS};color:${C.text};${style}">${html}</p>`;

/**
 * A panel with the dashboard's corner brackets. Email clients can't draw the dashboard's ::before brackets,
 * so the box is a 3x3 table: the corner cells carry the bright L-shaped borders, the edges carry the hairline.
 */
function bracketBox(inner: string, opts: { bright?: boolean; bg?: string; pad?: string; margin?: string } = {}): string {
  const b = opts.bright ? C.bracketHi : C.bracket;
  const bg = opts.bg ?? C.panel;
  const L = 10;
  const cell = (style: string, content = "&nbsp;") =>
    `<td width="${L}" height="${L}" bgcolor="${bg}" style="width:${L}px;height:${L}px;font-size:0;line-height:0;${style}">${content}</td>`;
  const edge = (side: "top" | "bottom") =>
    `<td bgcolor="${bg}" style="height:${L}px;font-size:0;line-height:0;border-${side}:1px solid ${C.hair2}">&nbsp;</td>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;margin:${opts.margin ?? "0"}">
  <tr>${cell(`border-top:2px solid ${b};border-left:2px solid ${b}`)}${edge("top")}${cell(`border-top:2px solid ${b};border-right:2px solid ${b}`)}</tr>
  <tr><td bgcolor="${bg}" style="border-left:1px solid ${C.hair2};font-size:0">&nbsp;</td>
    <td bgcolor="${bg}" style="background:${bg};padding:${opts.pad ?? "4px 8px"}">${inner}</td>
    <td bgcolor="${bg}" style="border-right:1px solid ${C.hair2};font-size:0">&nbsp;</td></tr>
  <tr>${cell(`border-bottom:2px solid ${b};border-left:2px solid ${b}`)}${edge("bottom")}${cell(`border-bottom:2px solid ${b};border-right:2px solid ${b}`)}</tr>
</table>`;
}

function button(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px">
  <tr><td align="center" bgcolor="${C.accent}" style="background:${C.accent}">
    <a href="${esc(href)}" target="_blank" style="display:inline-block;padding:15px 26px;font-family:${MONO};font-size:13px;line-height:1;font-weight:700;text-transform:uppercase;letter-spacing:.12em;color:${C.onAccent};text-decoration:none">${esc(label)}&nbsp;&rarr;</a>
  </td></tr></table>`;
}

/** The dashboard's stat tile: mono label, big figure, muted note. A green status dot marks a paid amount. */
function amountBox(label: string, amount: string, sub: string, paid = false): string {
  const status = paid
    ? `<td align="right" style="${LABEL};color:${C.text};white-space:nowrap"><span style="color:${C.good};font-size:14px">&#9679;</span>&nbsp;Paid</td>`
    : "";
  return bracketBox(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td style="${LABEL}">${esc(label)}</td>${status}</tr></table>
    <div style="font:600 32px/1.2 ${SANS};color:${C.text};margin-top:10px;letter-spacing:-.01em">GHS ${esc(amount)}</div>
    ${sub ? `<div style="font:13px/1.5 ${SANS};color:${C.muted};margin-top:6px">${esc(sub)}</div>` : ""}`,
    { bright: true, bg: C.panel2, pad: "6px 10px 8px", margin: "4px 0 20px" },
  );
}

function fallbackLink(url: string): string {
  return `<p style="margin:0;font:12px/1.6 ${SANS};color:${C.muted}">Button not working? Open this link:<br>
  <a href="${esc(url)}" style="color:${C.accentInk};word-break:break-all">${esc(url)}</a></p>`;
}

function shell(business: string, preheader: string, eyebrow: string, body: string): string {
  const initial = esc(business.trim().slice(0, 1).toUpperCase());
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(business)}</title>
<style>:root{color-scheme:dark}</style></head>
<body style="margin:0;padding:0;background:${C.page}" bgcolor="${C.page}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page}">
<tr><td align="center" style="padding:28px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
    <tr><td style="padding:0 2px 18px">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td bgcolor="${C.accent}" width="30" height="30" align="center" style="background:${C.accent};width:30px;height:30px;font:700 14px/30px ${MONO};color:${C.onAccent}">${initial}</td>
        <td style="padding-left:11px;font:600 15px/1 ${SANS};color:${C.text}">${esc(business)}</td>
        <td style="padding-left:10px;${LABEL};letter-spacing:.18em">Billing</td>
      </tr></table>
    </td></tr>
    <tr><td>
      ${bracketBox(
        `<div style="${LABEL};padding:4px 0 13px;border-bottom:1px solid ${C.hair};margin:0 0 20px">${eyebrow}</div>${body}`,
        { pad: "4px 14px 10px" },
      )}
    </td></tr>
    <tr><td style="padding:16px 2px 0;font:12px/1.6 ${SANS};color:${C.faint}">
      You're receiving this because ${esc(business)} hosts your website.
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

const h1 = (text: string) =>
  `<h1 style="margin:0 0 14px;font:600 22px/1.3 ${SANS};color:${C.text};letter-spacing:-.01em">${text}</h1>`;

/**
 * Returns the HTML body for client emails, or undefined for kinds that stay plain text (alerts to you).
 * If the client has a custom message, it replaces the greeting paragraph; the layout and button stay.
 */
export function renderEmailHtml(kind: MessageKind, v: Vars, customText?: string): string | undefined {
  const business = v.business ?? "";
  const custom = customText ? p(esc(customText).replace(/\n/g, "<br>")) : null;

  if (kind === "bill") {
    const hasArrears = Boolean(v.arrears?.trim());
    return shell(business, `Your hosting bill for ${v.period} is GHS ${v.amount}.`, `Invoice // ${esc(v.period)}`, [
      h1(`Your hosting bill for ${esc(v.period)}`),
      custom ?? p(`Hi ${esc(v.name)}, here is your monthly hosting bill from ${esc(business)}.`),
      amountBox(`Amount due for ${v.period}`, v.amount ?? "", ""),
      hasArrears ? p(esc(v.arrears!.trim()), `font-size:14px;color:${C.muted}`) : "",
      button(v.pay_url ?? "", hasArrears ? "Pay now" : `Pay GHS ${v.amount} now`),
      p(`Pay with Mobile Money or card, processed securely by Paystack. You can also pay up to ${esc(v.max_prepaid ?? "3")} months ahead from the same page.`, `font-size:14px;color:${C.muted}`),
      fallbackLink(v.pay_url ?? ""),
    ].join("\n"));
  }

  if (kind === "reminder") {
    return shell(business, `Friendly reminder: GHS ${v.outstanding} is outstanding.`, "Reminder // Payment due", [
      h1("Friendly payment reminder"),
      custom ?? p(`Hi ${esc(v.name)}, just a reminder that your hosting payment is still outstanding.`),
      amountBox("Outstanding", v.outstanding ?? "", `For ${v.unpaid_periods}`),
      button(v.pay_url ?? "", "Pay now"),
      p("Already paid? Thank you, and please ignore this message.", `font-size:14px;color:${C.muted}`),
      fallbackLink(v.pay_url ?? ""),
    ].join("\n"));
  }

  if (kind === "receipt") {
    return shell(business, `Payment received: GHS ${v.amount}. Thank you!`, "Receipt // Payment received", [
      h1("Payment received, thank you!"),
      custom ?? p(`Hi ${esc(v.name)}, we've received your payment. Your hosting is all set.`),
      amountBox("Amount paid", v.amount ?? "", `Covers ${v.periods}`, true),
      p(`Thank you for choosing ${esc(business)}.`, `font-size:14px;color:${C.muted};margin:0`),
    ].join("\n"));
  }

  return undefined;
}
