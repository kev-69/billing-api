import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../../config.js";

export const SESSION_COOKIE = "billing_session";
const SESSION_DAYS = 7;

export function dashboardPassword(cfg: Config): string {
  return cfg.DASHBOARD_PASSWORD || cfg.ADMIN_TOKEN;
}

/** Changing the password or the admin token invalidates every existing session. */
function sessionKey(cfg: Config): Buffer {
  return createHash("sha256").update(`dashboard-session|${dashboardPassword(cfg)}|${cfg.ADMIN_TOKEN}`).digest();
}

function sign(cfg: Config, payload: string): string {
  return createHmac("sha256", sessionKey(cfg)).update(payload).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function checkPassword(cfg: Config, attempt: string): boolean {
  return safeEqual(attempt, dashboardPassword(cfg));
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function isLoggedIn(cfg: Config, req: FastifyRequest, now = Date.now()): boolean {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return false;
  const [v, exp, sig] = token.split(".");
  if (v !== "v1" || !exp || !sig) return false;
  if (!safeEqual(sig, sign(cfg, `v1.${exp}`))) return false;
  return Number(exp) > now;
}

function cookieAttrs(cfg: Config): string {
  const secure = cfg.PUBLIC_BASE_URL.startsWith("https://") ? "; Secure" : "";
  return `Path=/dashboard; HttpOnly; SameSite=Strict${secure}`;
}

export function setSession(cfg: Config, reply: FastifyReply, now = Date.now()) {
  const exp = now + SESSION_DAYS * 86_400_000;
  const token = `v1.${exp}.${sign(cfg, `v1.${exp}`)}`;
  reply.header("Set-Cookie", `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_DAYS * 86_400}; ${cookieAttrs(cfg)}`);
}

export function clearSession(cfg: Config, reply: FastifyReply) {
  reply.header("Set-Cookie", `${SESSION_COOKIE}=; Max-Age=0; ${cookieAttrs(cfg)}`);
}

/**
 * Cross-site request check for form posts. The cookie is SameSite=Strict already;
 * this also rejects a POST whose Origin is some other site.
 */
export function sameOrigin(cfg: Config, req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const allowed = new Set([new URL(cfg.PUBLIC_BASE_URL).origin, `${req.protocol}://${req.host}`]);
  return allowed.has(origin);
}

/** Simple in-memory brute-force guard: 10 failed logins per IP per 15 minutes. */
export class LoginThrottle {
  private fails = new Map<string, { count: number; resetAt: number }>();
  constructor(private limit = 10, private windowMs = 15 * 60_000) {}

  blocked(ip: string, now = Date.now()): boolean {
    const e = this.fails.get(ip);
    if (!e || e.resetAt < now) return false;
    return e.count >= this.limit;
  }
  fail(ip: string, now = Date.now()) {
    const e = this.fails.get(ip);
    if (!e || e.resetAt < now) this.fails.set(ip, { count: 1, resetAt: now + this.windowMs });
    else e.count++;
    if (this.fails.size > 10_000) this.fails.clear();
  }
  succeed(ip: string) {
    this.fails.delete(ip);
  }
}
