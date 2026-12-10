import { describe, expect, it } from "vitest";
import {
  backoffSeconds, dueReminderStep, formatCedis, maxPayableMonths, normalizePhone, planAllocation, quote,
  type AccountState,
} from "../src/domain/billing.js";
import { addMonths, currentBillingPeriod, localDate, periodLabel, periodsLabel } from "../src/domain/period.js";
import { renderMessage } from "../src/domain/templates.js";

const state = (over: Partial<AccountState> = {}): AccountState => ({
  unpaid: [],
  lastInvoicedPeriod: "2026-11",
  paidAheadCount: 0,
  monthlyAmountPesewas: 25000,
  billingStartPeriod: "2026-01",
  ...over,
});

describe("periods", () => {
  it("adds months across years", () => {
    expect(addMonths("2026-11", 2)).toBe("2027-01");
    expect(addMonths("2027-01", -1)).toBe("2026-12");
    expect(addMonths("2026-12", 0)).toBe("2026-12");
  });

  it("current billing period switches on the billing day", () => {
    expect(currentBillingPeriod({ year: 2026, month: 12, day: 27, hour: 9 }, 28)).toBe("2026-11");
    expect(currentBillingPeriod({ year: 2026, month: 12, day: 28, hour: 9 }, 28)).toBe("2026-12");
    expect(currentBillingPeriod({ year: 2027, month: 1, day: 5, hour: 9 }, 28)).toBe("2026-12");
  });

  it("reads wall-clock time in Accra", () => {
    expect(localDate("Africa/Accra", new Date("2026-12-28T23:30:00Z"))).toEqual({ year: 2026, month: 12, day: 28, hour: 23 });
  });

  it("labels", () => {
    expect(periodLabel("2026-12")).toBe("December 2026");
    expect(periodsLabel(["2026-12", "2027-01", "2027-02"])).toBe("December 2026 – February 2027");
  });
});

describe("payments allocation", () => {
  const unpaid = [
    { id: "a", period: "2026-10", amountPesewas: 20000 },
    { id: "b", period: "2026-11", amountPesewas: 25000 },
  ];

  it("settles oldest debt first then prepays", () => {
    const plan = planAllocation(state({ unpaid }), 4);
    expect(plan.payInvoiceIds).toEqual(["a", "b"]);
    expect(plan.prepaidPeriods).toEqual(["2026-12", "2027-01"]);
    expect(plan.coveredPeriods).toEqual(["2026-10", "2026-11", "2026-12", "2027-01"]);
  });

  it("partial payment of arrears pays the oldest", () => {
    expect(planAllocation(state({ unpaid }), 1)).toMatchObject({ payInvoiceIds: ["a"], prepaidPeriods: [] });
  });

  it("starts at the billing start period for a brand-new client", () => {
    const plan = planAllocation(state({ lastInvoicedPeriod: null, billingStartPeriod: "2027-01" }), 2);
    expect(plan.prepaidPeriods).toEqual(["2027-01", "2027-02"]);
  });

  it("quotes arrears at billed amounts and future months at current rate", () => {
    expect(quote(state({ unpaid }), 3)).toBe(20000 + 25000 + 25000);
  });

  it("caps prepayment at 3 months ahead, net of months already prepaid", () => {
    expect(maxPayableMonths(state({ unpaid }), 3)).toBe(5);
    expect(maxPayableMonths(state({ paidAheadCount: 2 }), 3)).toBe(1);
    expect(maxPayableMonths(state({ paidAheadCount: 3 }), 3)).toBe(0);
  });
});

describe("reminders and retries", () => {
  it("picks the latest due reminder step, skipping missed ones", () => {
    expect(dueReminderStep(2, [3, 7, 14])).toBeNull();
    expect(dueReminderStep(3, [3, 7, 14])).toBe(3);
    expect(dueReminderStep(10, [3, 7, 14])).toBe(7);
    expect(dueReminderStep(40, [3, 7, 14])).toBe(14);
  });

  it("backs off", () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffSeconds)).toEqual([60, 300, 1800, 7200, 21600, 21600]);
  });
});

describe("formatting", () => {
  it("formats cedis", () => {
    expect(formatCedis(25000)).toBe("250");
    expect(formatCedis(25050)).toBe("250.50");
  });

  it("normalises Ghana phone numbers", () => {
    expect(normalizePhone("024 123 4567")).toBe("233241234567");
    expect(normalizePhone("+233 24 123 4567")).toBe("233241234567");
    expect(() => normalizePhone("12345")).toThrow();
  });

  it("renders templates with per-client overrides and WhatsApp params", () => {
    const vars = { name: "Ama", period: "December 2026", amount: "250", pay_url: "https://x/pay/t", business: "Acme", arrears: "", max_prepaid: "3" };
    const m = renderMessage("bill", vars, { bill: "Yo {{name}}, {{amount}} please: {{pay_url}}" });
    expect(m.text).toBe("Yo Ama, 250 please: https://x/pay/t");
    expect(m.subject).toBe("Acme: your hosting bill for December 2026");
    expect(m.whatsapp).toEqual({ template: "hosting_bill", params: ["Ama", "December 2026", "250", "https://x/pay/t"] });
  });
});
