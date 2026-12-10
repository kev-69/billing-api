/** A billing period is a calendar month written as "YYYY-MM". */
export type Period = string;

export interface LocalDate {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
}

const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function isPeriod(p: string): p is Period {
  return PERIOD_RE.test(p);
}

export function toPeriod(year: number, month: number): Period {
  return `${year}-${String(month).padStart(2, "0")}`;
}

function parse(p: Period): { year: number; month: number } {
  const m = PERIOD_RE.exec(p);
  if (!m) throw new Error(`Invalid period: ${p}`);
  return { year: Number(m[1]), month: Number(m[2]) };
}

export function addMonths(p: Period, n: number): Period {
  const { year, month } = parse(p);
  const idx = year * 12 + (month - 1) + n;
  return toPeriod(Math.floor(idx / 12), (idx % 12) + 1);
}

/** Periods compare correctly as strings because they are zero-padded. */
export function maxPeriod(a: Period, b: Period): Period {
  return a > b ? a : b;
}

/** The wall-clock date and hour in a time zone (Africa/Accra is UTC+0 all year). */
export function localDate(timeZone: string, now: Date = new Date()): LocalDate {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") };
}

export function isoDate(d: LocalDate): string {
  return `${toPeriod(d.year, d.month)}-${String(d.day).padStart(2, "0")}`;
}

/**
 * The most recent month whose bill should already have gone out.
 * With billing day 28: on 2026-12-28 it is 2026-12; on 2026-12-10 it is 2026-11.
 */
export function currentBillingPeriod(today: LocalDate, billingDay: number): Period {
  const thisMonth = toPeriod(today.year, today.month);
  return today.day >= billingDay ? thisMonth : addMonths(thisMonth, -1);
}

/** Whole days between the bill's issue time and now. */
export function daysSince(issuedAt: Date, now: Date = new Date()): number {
  return Math.floor((now.getTime() - issuedAt.getTime()) / 86_400_000);
}

export function periodLabel(p: Period): string {
  const { year, month } = parse(p);
  const name = new Date(Date.UTC(year, month - 1, 1)).toLocaleString("en-GB", {
    month: "long",
    timeZone: "UTC",
  });
  return `${name} ${year}`;
}

export function periodsLabel(periods: Period[]): string {
  if (periods.length === 0) return "";
  if (periods.length === 1) return periodLabel(periods[0]!);
  return `${periodLabel(periods[0]!)} – ${periodLabel(periods[periods.length - 1]!)}`;
}
