import { describe, expect, test } from "bun:test";
import { collectCursor, parseCursor } from "../src/adapters/cursor.ts";
import { evaluateAlerts } from "../src/alerts.ts";
import { worstPct, type HarnessReport } from "../src/types.ts";

const now = new Date("2026-10-10T03:00:00Z");
const summary = { individualUsage: { plan: { enabled: true, totalPercentUsed: 30 } } };
// Observed schema with synthetic amounts and identifiers, never account data.
const prepaid = {
  billingMode: "PREPAID_BILLING_MODE_PREPAID", eligible: true,
  availableCents: "2500", fundedCents: "5000", spentCents: "2500",
  topUps: [{ ticket: "fake-ticket", origin: "purchase", amountCents: "5000", status: "SUCCEEDED",
    createdAtMs: "1900000000000", succeededAtMs: "1900000001000" }],
  hasPaymentMethod: true, spentThisMonthCents: "0",
};
const grants = { grants: [{ totalCents: "1000", remainingCents: "250" }] };
const invalidAmounts = [-1, "-1", 1.5, "1.5", NaN, Infinity, true, null, {}, [], "", " 2500 ", "1e3",
  "9007199254740993", Number.MAX_SAFE_INTEGER + 1];

describe("Cursor purchased prepaid credits", () => {
  test("parses decimal int64 strings and JSON numbers from the prepaid response", () => {
    for (const balance of [prepaid, { ...prepaid, availableCents: 2500, fundedCents: 5000, spentCents: 2500 }]) {
      const report = parseCursor({ summary, period: {}, prepaid: balance });
      expect(report.windows).toEqual([
        { id: "plan", label: "Plan", usedPct: 30, resetsAt: undefined },
        { id: "credits", label: "Credits", usedPct: 50, creditBalance: true, detail: "$25.00/$50.00" },
      ]);
    }
  });

  test("keeps the meter consistent with available/funded despite missing, inconsistent, or malformed spend", () => {
    for (const spentCents of ["1000", undefined, "7000", 0, ...invalidAmounts]) {
      const report = parseCursor({ summary: {}, period: {}, prepaid: { ...prepaid, spentCents } });
      expect(report.windows[0]).toMatchObject({ usedPct: 50, detail: "$25.00/$50.00" });
    }
  });

  test("infers zero available only when valid spend confirms exhaustion", () => {
    for (const spentCents of ["5000", 5000, "7000", 7000]) {
      const report = parseCursor({ summary: {}, period: {}, prepaid: { ...prepaid, availableCents: undefined, spentCents } });
      expect(report.windows).toEqual([
        { id: "credits", label: "Credits", usedPct: 100, creditBalance: true, detail: "$0.00/$50.00" },
      ]);
    }
    for (const spentCents of [undefined, "4999", 0, ...invalidAmounts]) {
      const report = parseCursor({ summary, period: {}, prepaid: { ...prepaid, availableCents: undefined, spentCents } });
      expect(report.windows.map(w => w.id)).toEqual(["plan"]);
    }
    // An explicit malformed available value is never replaced using spend evidence.
    expect(parseCursor({ summary: {}, period: {}, prepaid: { ...prepaid, availableCents: null, spentCents: "5000" } }).windows)
      .toEqual([]);
  });

  test("keeps exhausted purchases visible, including when spend is omitted", () => {
    for (const spentCents of ["5000", 5000, undefined]) {
      const report = parseCursor({ summary: {}, period: {}, prepaid: { ...prepaid, availableCents: "0", spentCents } });
      expect(report.windows).toEqual([
        { id: "credits", label: "Credits", usedPct: 100, creditBalance: true, detail: "$0.00/$50.00" },
      ]);
    }
  });

  test("omits unfunded or missing balances, including ineligible accounts", () => {
    for (const balance of [undefined, null, [], {},
      { ...prepaid, fundedCents: undefined }, { ...prepaid, availableCents: undefined },
      { ...prepaid, fundedCents: 0, availableCents: 0, eligible: false },
      { ...prepaid, fundedCents: "0", availableCents: "0", eligible: false },
    ]) {
      expect(parseCursor({ summary, period: {}, prepaid: balance }).windows.map(w => w.id)).toEqual(["plan"]);
    }
    // Existing purchases stay visible even if new purchases are no longer eligible.
    expect(parseCursor({ summary: { isUnlimited: true }, period: {}, prepaid: { ...prepaid, eligible: false } }))
      .toMatchObject({ windows: [{ id: "credits", detail: "$25.00/$50.00" }] });
  });

  test("rejects malformed amounts without dropping valid grants or plan usage", () => {
    for (const field of ["fundedCents", "availableCents"]) {
      for (const value of invalidAmounts) {
        const balance = { ...prepaid, [field]: value };
        expect(parseCursor({ summary, period: {}, prepaid: balance }).windows.map(w => w.id)).toEqual(["plan"]);
        expect(parseCursor({ summary, period: {}, prepaid: balance, grants }).windows.at(-1))
          .toMatchObject({ id: "credits", usedPct: 75, detail: "$2.50/$10.00" });
      }
    }
    expect(parseCursor({ summary: {}, period: {}, prepaid: { ...prepaid, availableCents: "5001" } }).windows).toEqual([]);
  });

  test("sums prepaid and grant balances into a single Credits row", () => {
    const report = parseCursor({ summary: {}, period: {}, prepaid, grants, now });
    expect(report.windows).toHaveLength(1);
    expect(report.windows[0]).toMatchObject({ id: "credits", label: "Credits", creditBalance: true, detail: "$27.50/$60.00" });
    expect(report.windows[0]!.usedPct).toBeCloseTo(3250 / 6000 * 100);
    const explicitSpend = parseCursor({ summary: {}, period: {}, prepaid: { ...prepaid, spentCents: "1000" }, grants });
    expect(explicitSpend.windows[0]!.usedPct).toBeCloseTo((1 - 2750 / 6000) * 100);
    expect(parseCursor({ summary: {}, period: {}, prepaid, grants: { grants: [null] } }).windows[0])
      .toMatchObject({ usedPct: 50, detail: "$25.00/$50.00" });
  });

  test("keeps the purchased source if combining balances would overflow safe integers", () => {
    const balance = { ...prepaid, fundedCents: Number.MAX_SAFE_INTEGER, availableCents: 0, spentCents: Number.MAX_SAFE_INTEGER };
    expect(parseCursor({ summary: {}, period: {}, prepaid: balance, grants }).windows)
      .toEqual(parseCursor({ summary: {}, period: {}, prepaid: balance }).windows);
  });

  test("excludes purchased and combined balances from headline percentages and alerts", () => {
    for (const sourceGrants of [undefined, { grants: [{ totalCents: 1000, remainingCents: 0 }] }]) {
      const report: HarnessReport = {
        ...parseCursor({ summary, period: {}, prepaid: { ...prepaid, availableCents: 0, spentCents: 5000 }, grants: sourceGrants }),
        harness: "cursor", name: "Cursor", short: "CU",
      };
      expect(report.windows.at(-1)!.usedPct).toBe(100);
      expect(worstPct(report)).toBe(30);
      expect(evaluateAlerts([report], {}).alerts).toEqual([]);
      const creditsOnly = { ...report, windows: report.windows.filter(w => w.id === "credits") };
      expect(worstPct(creditsOnly)).toBeUndefined();
      expect(evaluateAlerts([creditsOnly], {})).toEqual({ alerts: [], next: {} });
    }
  });

  test("fetches each credit source safely and preserves the other source on failure", async () => {
    const realFetch = globalThis.fetch;
    try {
      for (const failed of ["prepaid", "grants", "both"] as const) {
        for (const failure of ["http", "redirect", "network", "json", "malformed"]) {
          const requests: string[] = [];
          globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            requests.push(url);
            const headers = new Headers(init?.headers);
            expect(init?.redirect).toBe("manual");
            expect(init?.signal).toBeInstanceOf(AbortSignal);
            if (url.startsWith("https://cursor.com/")) {
              expect(headers.get("Authorization")).toBeNull();
              expect(headers.get("Cookie")).toBe("fake-cookie");
              return Response.json(url.endsWith("usage-summary") ? summary : {});
            }
            expect(headers.get("Authorization")).toBe("Bearer fake-token");
            expect(headers.get("Cookie")).toBeNull();
            expect(headers.get("Content-Type")).toBe("application/json");
            expect(headers.get("Connect-Protocol-Version")).toBe("1");
            expect(init?.method).toBe("POST");
            expect(init?.body).toBe("{}");
            const source = url.endsWith("/GetUserPrepaidBilling") ? "prepaid" : "grants";
            if (failed === source || failed === "both") {
              if (failure === "network") throw new TypeError("offline");
              if (failure === "json") return new Response("invalid JSON");
              if (failure === "malformed") return Response.json({ invalid: true });
              return new Response(null, { status: failure === "http" ? 403 : 302 });
            }
            return Response.json(source === "prepaid" ? prepaid : grants);
          }) as typeof fetch;
          const report = await collectCursor("fake-cookie", "fake-token", now);
          expect(requests.sort()).toEqual([
            "https://cursor.com/api/usage-summary", "https://cursor.com/api/dashboard/get-current-period-usage",
            "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCreditGrantsBalance",
            "https://api2.cursor.sh/aiserver.v1.DashboardService/GetUserPrepaidBilling",
          ].sort());
          expect(report.windows).toEqual(parseCursor({ summary, period: {},
            prepaid: failed === "grants" ? prepaid : undefined,
            grants: failed === "prepaid" ? grants : undefined, now,
          }).windows);
        }
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
