import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Cloudflare's published edge ranges (https://www.cloudflare.com/ips/). Update if Cloudflare adds ranges;
 * a missing range only means those visitors are throttled by edge IP, as before, never that a header is trusted.
 */
const CLOUDFLARE_RANGES: [string, number, "ipv4" | "ipv6"][] = [
  ["173.245.48.0", 20, "ipv4"], ["103.21.244.0", 22, "ipv4"], ["103.22.200.0", 22, "ipv4"], ["103.31.4.0", 22, "ipv4"],
  ["141.101.64.0", 18, "ipv4"], ["108.162.192.0", 18, "ipv4"], ["190.93.240.0", 20, "ipv4"], ["188.114.96.0", 20, "ipv4"],
  ["197.234.240.0", 22, "ipv4"], ["198.41.128.0", 17, "ipv4"], ["162.158.0.0", 15, "ipv4"], ["104.16.0.0", 13, "ipv4"],
  ["104.24.0.0", 14, "ipv4"], ["172.64.0.0", 13, "ipv4"], ["131.0.72.0", 22, "ipv4"],
  ["2400:cb00::", 32, "ipv6"], ["2606:4700::", 32, "ipv6"], ["2803:f800::", 32, "ipv6"], ["2405:b500::", 32, "ipv6"],
  ["2405:8100::", 32, "ipv6"], ["2a06:98c0::", 29, "ipv6"], ["2c0f:f248::", 32, "ipv6"],
];
const cloudflare = new BlockList();
for (const [net, prefix, type] of CLOUDFLARE_RANGES) cloudflare.addSubnet(net, prefix, type);

function isCloudflare(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return cloudflare.check(ip, "ipv4");
  if (v === 6) return cloudflare.check(ip, "ipv6");
  return false;
}

/**
 * The visitor's real IP, for rate limiting.
 *
 * Production runs visitor → Cloudflare → Traefik → app. With `trustProxy: 1`, `req.ip` is the address
 * Traefik saw connect to it: a Cloudflare edge, shared by many visitors. Cloudflare puts the visitor's
 * address in CF-Connecting-IP, but anyone who reaches the server directly can send that header too,
 * so it is only believed when the connection really came from a Cloudflare range.
 */
export function clientIp(req: FastifyRequest): string {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && isIP(cf.trim()) && isCloudflare(req.ip)) return cf.trim();
  return req.ip;
}

/** CSP source for an inline <script> body, so only our own inline script can run. */
export function scriptHash(js: string): string {
  return `'sha256-${createHash("sha256").update(js, "utf8").digest("base64")}'`;
}

/**
 * Headers for every HTML page. The CSP blocks injected scripts even if an escaping bug ever slipped through:
 * only the page's own inline script (by hash) runs, nothing loads from other origins, and forms can only post
 * back to us (plus Paystack, which the pay page redirects to after its form post).
 */
export function htmlSecurityHeaders(reply: FastifyReply, opts: { scriptHash: string; formAction?: string[] }) {
  const csp = [
    "default-src 'none'",
    `script-src ${opts.scriptHash}`,
    "style-src 'unsafe-inline'", // style="" attributes; styles can't run code
    "img-src 'self' data:",
    `form-action 'self' ${(opts.formAction ?? []).join(" ")}`.trim(),
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
  return reply
    .header("Content-Security-Policy", csp)
    .header("X-Content-Type-Options", "nosniff")
    .header("X-Frame-Options", "DENY");
}
