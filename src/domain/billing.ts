import { addMonths, type Period } from "./period.js";

export interface UnpaidInvoice {
  id: string;
  period: Period;
  amountPesewas: number;
}

export interface AccountState {
  /** Unpaid invoices, oldest first. Payments always settle the oldest first, so these are consecutive months. */
  unpaid: UnpaidInvoice[];
  /** Latest period that has an invoice row (paid or not), or null if none. */
  lastInvoicedPeriod: Period | null;
  /** Number of already-paid months after the current billing period. */
  paidAheadCount: number;
  monthlyAmountPesewas: number;
  billingStartPeriod: Period;
}

/**
 * How many months a client may pay for right now: everything they owe, plus up to
 * `maxPrepaid` months ahead (minus months they have already prepaid).
 */
export function maxPayableMonths(state: AccountState, maxPrepaid: number): number {
  return state.unpaid.length + Math.max(0, maxPrepaid - state.paidAheadCount);
}

/** Price of paying `months` months: the oldest unpaid invoices at their billed amount, the rest at today's rate. */
export function quote(state: AccountState, months: number): number {
  let total = 0;
  for (let i = 0; i < months; i++) {
    total += state.unpaid[i]?.amountPesewas ?? state.monthlyAmountPesewas;
  }
  return total;
}

export interface AllocationPlan {
  /** Existing unpaid invoices to mark paid. */
  payInvoiceIds: string[];
  /** Future periods to create as already-paid invoices. */
  prepaidPeriods: Period[];
  /** Every period this payment covers, in order. */
  coveredPeriods: Period[];
}

/** Settles the oldest debt first, then extends into future months. */
export function planAllocation(state: AccountState, months: number): AllocationPlan {
  const settle = state.unpaid.slice(0, months);
  const remaining = months - settle.length;
  const firstFuture = state.lastInvoicedPeriod
    ? addMonths(state.lastInvoicedPeriod, 1)
    : state.billingStartPeriod;
  const prepaidPeriods = Array.from({ length: remaining }, (_, i) => addMonths(firstFuture, i));
  return {
    payInvoiceIds: settle.map((u) => u.id),
    prepaidPeriods,
    coveredPeriods: [...settle.map((u) => u.period), ...prepaidPeriods],
  };
}

/**
 * Which reminder (by day offset) is due, if any: the largest scheduled offset that has passed.
 * Earlier steps that were missed (e.g. server down) are skipped rather than sent in a burst.
 */
export function dueReminderStep(daysSinceIssue: number, schedule: readonly number[]): number | null {
  const passed = schedule.filter((d) => d <= daysSinceIssue);
  return passed.length ? Math.max(...passed) : null;
}

/** Retry delay after the Nth failed attempt: 1 min, 5 min, 30 min, 2 h, then 6 h. */
export function backoffSeconds(attempt: number): number {
  const steps = [60, 300, 1800, 7200, 21600];
  return steps[Math.min(Math.max(attempt, 1), steps.length) - 1]!;
}

export function formatCedis(pesewas: number): string {
  const cedis = pesewas / 100;
  return Number.isInteger(cedis) ? cedis.toLocaleString("en-GH") : cedis.toLocaleString("en-GH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Normalises Ghanaian numbers to 233XXXXXXXXX: "024 123 4567", "+233241234567" -> "233241234567". */
export function normalizePhone(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (/^0\d{9}$/.test(digits)) return `233${digits.slice(1)}`;
  if (/^233\d{9}$/.test(digits)) return digits;
  if (/^\d{10,15}$/.test(digits)) return digits; // other international numbers, already with country code
  throw new Error(`Invalid phone number: ${input}`);
}
