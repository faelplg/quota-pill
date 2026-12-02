import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotPath } from "../plugins/quota-pill/hooks/snapshot.ts";
import { Database } from "bun:sqlite";
import { parseAntigravity } from "../src/adapters/antigravity.ts";
import { parseClaude } from "../src/adapters/claude.ts";
import { findLatestSnapshot, parseCodex } from "../src/adapters/codex.ts";
import { billingFailureMessage, parseCopilot } from "../src/adapters/copilot.ts";
import {
  normalizeAccessToken,
  collectCursor,
  parseCursor,
  readIdeAccessToken,
  sessionCookie,
} from "../src/adapters/cursor.ts";
import { evaluateAlerts } from "../src/alerts.ts";
import { worstPct, type HarnessReport } from "../src/types.ts";

const now = new Date("2026-10-10T03:00:00Z");

describe("claude", () => {
  test("resets windows whose recorded reset time has passed", () => {
    const { windows, dataAsOf } = parseClaude(
      {
        capturedAt: "2026-10-10T01:00:00.000Z",
        rateLimits: [
          { kind: "seven_day", percentUsed: 17, resetsAt: "2026-10-16T14:00:00Z" },
          { kind: "five_hour", percentUsed: 77, resetsAt: "2026-10-10T02:30:00Z" },
        ],
      },
      now,
    );
    expect(windows.map((w) => [w.id, w.label, w.usedPct, w.resetsAt !== undefined])).toEqual([
      ["five_hour", "5h", 0, false],
      ["seven_day", "Week", 17, true],
    ]);
    expect(dataAsOf).toEqual(new Date("2026-10-10T01:00:00Z"));
  });

  test("clamps an exceeded spend limit and keeps unknown windows last", () => {
    const { windows } = parseClaude(
      {
        capturedAt: "2026-10-10T02:59:00.000Z",
        rateLimits: [
          { kind: "future_window", percentUsed: 5 },
          { kind: "spend_limit", percentUsed: 112.5, resetsAt: "2026-11-01T00:00:00Z" },
        ],
      },
      now,
    );
    expect(windows.map((w) => [w.label, w.usedPct])).toEqual([
      ["Spend limit", 100],
      ["future_window", 5],
    ]);
  });

  test("the collector reads the snapshot under HOME and explains an empty one", async () => {
    const home = await mkdtemp(join(tmpdir(), "quota-pill-home-"));
    const collect = async () => {
      const cli = join(import.meta.dir, "..", "src", "cli.ts");
      const child = Bun.spawn([process.execPath, cli, "--only", "claude", "--no-alerts"], {
        // A different XDG_CACHE_HOME must not move the snapshot the plugin writes.
        env: { ...Bun.env, HOME: home, XDG_CACHE_HOME: join(home, "elsewhere") },
        stdout: "pipe",
      });
      const [report] = JSON.parse(await new Response(child.stdout).text()) as HarnessReport[];
      return report!;
    };
    const write = (rateLimits: unknown[]) =>
      Bun.write(snapshotPath(home), JSON.stringify({ capturedAt: now.toISOString(), rateLimits }));
    try {
      expect((await collect()).message).toStartWith("No Claude Code usage recorded yet");
      await write([]);
      expect((await collect()).message).toContain("only on Pro and Max plans");
      await write([{ kind: "five_hour", percentUsed: 12 }]);
      expect((await collect()).windows.map((w) => w.usedPct)).toEqual([12]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

});

describe("antigravity", () => {
  test("treats an omitted remainingFraction as exhausted", () => {
    const { windows } = parseAntigravity({
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: "Claude Opus 5.5 (High)", quotaInfo: { resetTime: "2026-10-10T07:00:00Z" } },
            { label: "Gemini 3.1 Pro (Low)", quotaInfo: { remainingFraction: 0.75 } },
          ],
        },
      },
    });
    expect(windows.map((w) => [w.label, w.usedPct])).toEqual([
      ["Claude Opus 5.5 (High)", 100],
      ["Gemini 3.1 Pro (Low)", 25],
    ]);
  });

  test("keeps variants with identical quota readings separate", () => {
    const quotaInfo = { remainingFraction: 0.5, resetTime: "2026-10-10T07:00:00Z" };
    const { windows } = parseAntigravity({
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: "Gemini 3.8 Flash (Low)", modelId: "gemini-3.8-flash-low", quotaInfo },
            { label: "Gemini 3.8 Flash (XHigh)", modelId: "gemini-3.8-flash-xhigh", quotaInfo },
            { label: "Claude Opus 5.5 (Low)", quotaInfo },
          ],
        },
      },
    });
    expect(windows.map(({ id, label, usedPct }) => [id, label, usedPct])).toEqual([
      ["Claude Opus 5.5 (Low)", "Claude Opus 5.5 (Low)", 50],
      ["gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)", 50],
      ["gemini-3.8-flash-xhigh", "Gemini 3.8 Flash (XHigh)", 50],
    ]);
  });

  test("preserves independent resets and skips disabled models", () => {
    const { windows } = parseAntigravity({
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: "Gemini 4 Carbon", disabled: true, quotaInfo: {} },
            { label: "Gemini 4 Hydrogen (Low)", quotaInfo: { remainingFraction: 0.25, resetTime: "2026-10-10T07:00:00Z" } },
            { label: "Gemini 4 Hydrogen (XHigh)", quotaInfo: { remainingFraction: 0.25, resetTime: "2026-10-17T07:00:00Z" } },
            { label: "Gemini 4 Argon", quotaInfo: { remainingFraction: 0.75 } },
          ],
        },
      },
    });
    expect(windows.map(({ label, usedPct, resetsAt }) => [label, usedPct, resetsAt?.toISOString()])).toEqual([
      ["Gemini 4 Hydrogen (Low)", 75, "2026-10-10T07:00:00.000Z"],
      ["Gemini 4 Hydrogen (XHigh)", 75, "2026-10-17T07:00:00.000Z"],
      ["Gemini 4 Argon", 25, undefined],
    ]);
  });
});

describe("copilot", () => {
  const user = (premium: Record<string, unknown>) => ({
    quota_reset_date_utc: "2026-11-01T00:00:00.000Z",
    quota_snapshots: {
      chat: { unlimited: true, percent_remaining: 100 },
      premium_interactions: {
        unlimited: false,
        percent_remaining: 0,
        entitlement: 7000,
        remaining: -336,
        ...premium,
      },
    },
  });
  const overage = { overage_permitted: true, overage_count: 335, overage_entitlement: 500 };
  const summary = {
    usageItems: [
      { product: "Actions", sku: "actions_linux", netAmount: 0, pricePerUnit: 0.006 },
      { product: "Copilot", sku: "coding_agent_ai_unit", netAmount: 0, pricePerUnit: 0.01 },
      { product: "Copilot", sku: "copilot_ai_unit", netAmount: 3.355698134, pricePerUnit: 0.01 },
    ],
  };

  for (const [model, tokenBasedBilling, endpoint] of [
    ["AI credits", true, "ai_credit/usage"],
    ["legacy requests", false, "usage/summary"],
  ] as const) {
    test(`requests the current UTC billing month for ${model}`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "quota-pill-copilot-"));
      const calls = join(directory, "gh-calls");
      const quota = {
        ...user({ ...overage, token_based_billing: tokenBasedBilling }),
        login: "example-user",
        quota_reset_date_utc: "2027-02-01T00:00:00Z",
      };
      const billing = { usageItems: [{
        product: "Copilot",
        unitType: tokenBasedBilling ? "ai-credits" : "requests",
        pricePerUnit: tokenBasedBilling ? 0.01 : 0.04,
        netAmount: 2.25,
      }] };
      try {
        await writeFile(join(directory, "gh"), String.raw`#!/bin/sh
printf '%s\n' "$@" >> "$QUOTA_PILL_GH_CALLS"
if [ "$2" = /copilot_internal/user ]; then
  printf '%s\n' '${JSON.stringify(quota)}'
else
  printf '%s\n' '${JSON.stringify(billing)}'
fi
`, { mode: 0o755 });
        const child = Bun.spawn([process.execPath, "--eval", `
          import { copilot } from "./src/adapters/copilot.ts";
          console.log(JSON.stringify(await copilot.collect(new Date("2027-01-01T00:15:00Z"), {})));
        `], {
          cwd: join(import.meta.dir, ".."),
          env: { PATH: directory, QUOTA_PILL_GH_CALLS: calls, TZ: "America/Los_Angeles" },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        expect((await Bun.file(calls).text()).trimEnd().split("\n")).toEqual([
          "api", "/copilot_internal/user",
          "api", `/users/example-user/settings/billing/${endpoint}?year=2027&month=1`,
        ]);
        const report = JSON.parse(stdout) as Pick<HarnessReport, "windows">;
        expect(report.windows.find((window) => window.id === "extra")?.detail)
          .toBe(tokenBasedBilling ? "$2.25/$5.00" : "$2.25/$20.00");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }

  test("labels the current credit allowance and recognizes the Pro+ subscription SKU", () => {
    const current = {
      ...user({ token_based_billing: true, percent_remaining: 72.4, entitlement: 5000, remaining: 3620 }),
      copilot_plan: "individual_pro",
      access_type_sku: "plus_monthly_subscriber_quota",
    };
    const { plan, windows } = parseCopilot(current);
    expect(plan).toBe("Pro+");
    expect(windows).toEqual([{
      id: "premium_interactions",
      label: "AI credits (month)",
      usedPct: 100 - 72.4,
      resetsAt: new Date("2026-11-01T00:00:00.000Z"),
      detail: "1380/5000",
    }]);
  });

  test("calculates AI credit budget progress from paid usage in the billing report", () => {
    const current = { ...user(overage), token_based_billing: true };
    const { windows } = parseCopilot(current, {
      usageItems: [
        { product: "Copilot", unitType: "ai-credits", netAmount: 2 },
        { product: "Copilot AI Credits", unitType: "credits", netAmount: 0.25 },
        { product: "Copilot", unitType: "requests", netAmount: 8 },
        { product: "GitHub Secret Protection", unitType: "ai-credits", netAmount: 10 },
      ],
    });
    expect(windows.find((w) => w.id === "premium_interactions"))
      .toMatchObject({ usedPct: 100, detail: "7000/7000" });
    expect(windows.find((w) => w.id === "extra")).toMatchObject({ usedPct: 45, detail: "$2.25/$5.00" });
  });

  test("uses reported credits when paid usage has not reached the billing report", () => {
    const current = { ...user(overage), token_based_billing: true };
    const pending = { usageItems: [{ product: "Copilot", unitType: "ai-credits", netAmount: 0 }] };
    for (const report of [undefined, pending]) {
      expect(parseCopilot(current, report).windows.find((w) => w.id === "extra"))
        .toMatchObject({ usedPct: 67, detail: "335/500 AI credits" });
    }
    const noOverage = { ...user({ ...overage, overage_count: 0 }), token_based_billing: true };
    expect(parseCopilot(noOverage, pending).windows.find((w) => w.id === "extra"))
      .toMatchObject({ usedPct: 0, detail: "$0.00/$5.00" });
  });

  test("shows the extra budget in dollars from the billing summary", () => {
    const { windows } = parseCopilot(user(overage), summary);
    expect(windows.find((w) => w.id === "extra")).toEqual({
      id: "extra",
      label: "Extra (month)",
      usedPct: 67,
      resetsAt: new Date("2026-11-01T00:00:00.000Z"),
      detail: "$3.36/$5.00",
    });
  });

  test("falls back to units when the billing summary is unavailable", () => {
    const { windows } = parseCopilot(user(overage));
    expect(windows.find((w) => w.id === "extra")?.detail).toBe("335/500");
  });

  test("omits the extra window when overage is not permitted", () => {
    const { windows } = parseCopilot(user({ ...overage, overage_permitted: false }), summary);
    expect(windows.map((w) => [w.id, w.label])).toEqual([["premium_interactions", "Premium (month)"]]);
  });

  test("suggests a scope refresh only when the user scope is missing", () => {
    const missingScope = [
      "gh: Not Found (HTTP 404)",
      'gh: This API operation needs the "user" scope. To request it, run:  gh auth refresh -h github.com -s user',
    ].join("\n");
    expect(billingFailureMessage(missingScope, 1)).toBe(
      "Run `gh auth refresh -h github.com -s user` to see extra spend in dollars.",
    );
    expect(billingFailureMessage("gh: Server Error (HTTP 502)\n", 1)).toBe(
      "Extra spend shown in units. Billing request failed: gh: Server Error (HTTP 502)",
    );
    expect(billingFailureMessage("", 143)).toBe(
      "Extra spend shown in units. Billing request failed: gh exited with code 143",
    );
  });
});

describe("codex", () => {
  const event = (ts: string, rateLimits: unknown) =>
    JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count", rate_limits: rateLimits } });

  test("uses the last complete event with rate limits", () => {
    const jsonl = [
      event("2026-10-09T10:00:00Z", { primary: { used_percent: 10, window_minutes: 300 } }),
      event("2026-10-09T11:00:00Z", { primary: { used_percent: 20, window_minutes: 300 } }),
      event("2026-10-09T12:00:00Z", null),
      '{"timestamp":"2026-10-09T13:00:00Z","payload":{"rate_limits":{"primary"',
    ].join("\n");
    const snapshot = findLatestSnapshot(jsonl);
    expect(snapshot?.timestamp.toISOString()).toBe("2026-10-09T11:00:00.000Z");
    expect(snapshot?.rateLimits.primary?.used_percent).toBe(20);
  });

  test("reports a window whose reset already passed as empty", () => {
    const past = Math.floor(now.getTime() / 1000) - 60;
    const future = past + 3600;
    const { windows } = parseCodex(
      {
        timestamp: new Date("2026-10-09T12:00:00Z"),
        rateLimits: {
          primary: { used_percent: 90, window_minutes: 300, resets_at: past },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: future },
        },
      },
      now,
    );
    expect(windows.map((w) => [w.label, w.usedPct])).toEqual([["5h", 0], ["Week", 40]]);
  });
});

describe("cursor", () => {
  const jwtFor = (sub: string) => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ sub, aud: "https://cursor.com", type: "session" })).toString(
      "base64url",
    );
    return `${header}.${payload}.sig`;
  };

  test("reads the plan from the current period, which may be weekly", () => {
    const { windows, plan } = parseCursor({
      summary: {
        billingCycleEnd: "2026-11-01T00:00:00.000Z",
        membershipType: "premium",
        individualUsage: {
          // Calendar-month snapshot that lags behind the weekly included usage.
          plan: { enabled: true, used: 0, limit: 4615, remaining: 4615, totalPercentUsed: 0 },
          onDemand: { enabled: false, used: 0, limit: null, remaining: null },
        },
      },
      period: {
        billingCycleStart: "1792264450278",
        billingCycleEnd: "1792869250278",
        enabled: true,
        planUsage: { autoPercentUsed: 15.9, apiPercentUsed: 0, totalPercentUsed: 15.9 },
      },
    });
    expect(plan).toBe("Premium");
    expect(windows).toEqual([
      {
        id: "plan",
        label: "Week",
        usedPct: 15.9,
        resetsAt: new Date("2026-10-24T19:14:10.278Z"),
      },
    ]);
  });

  test("labels a monthly current period as Plan and keeps on-demand remaining", () => {
    const { windows, plan } = parseCursor({
      summary: {
        billingCycleEnd: "2026-11-01T00:00:00.000Z",
        membershipType: "pro",
        individualUsage: {
          plan: { enabled: true, used: 600, limit: 2000, remaining: 1400, totalPercentUsed: 30 },
          onDemand: { enabled: true, used: 2309, limit: 5000, remaining: 2691 },
        },
      },
      period: {
        billingCycleStart: String(Date.parse("2026-10-01T00:00:00.000Z")),
        billingCycleEnd: String(Date.parse("2026-11-01T00:00:00.000Z")),
        enabled: true,
        planUsage: { totalPercentUsed: 30 },
      },
    });
    expect(plan).toBe("Pro");
    expect(windows).toHaveLength(2);
    expect(windows[0]).toEqual({
      id: "plan",
      label: "Plan",
      usedPct: 30,
      resetsAt: new Date("2026-11-01T00:00:00.000Z"),
    });
    expect(windows[1]).toMatchObject({
      id: "extra",
      label: "Extra",
      resetsAt: new Date("2026-11-01T00:00:00.000Z"),
      detail: "$26.91/$50.00",
    });
    expect(windows[1]!.usedPct).toBeCloseTo(46.18, 2);
  });

  test("falls back to the summary plan, in dollars, when the period has no usage", () => {
    const { windows } = parseCursor({
      summary: {
        billingCycleEnd: "2026-11-01T00:00:00.000Z",
        individualUsage: {
          plan: { enabled: true, used: 600, limit: 2000, remaining: 1400, totalPercentUsed: 30 },
        },
      },
      period: { enabled: false },
    });
    expect(windows).toEqual([
      {
        id: "plan",
        label: "Plan",
        usedPct: 30,
        resetsAt: new Date("2026-11-01T00:00:00.000Z"),
        detail: "$14.00/$20.00",
      },
    ]);
  });

  test("shows individual unlimited spend instead of the pooled budget", () => {
    const { windows } = parseCursor({
      summary: {
        membershipType: "enterprise",
        individualUsage: {
          plan: { enabled: true, used: 100, limit: 100, remaining: 0, totalPercentUsed: 100 },
          onDemand: { enabled: true, used: 10, limit: null, remaining: null },
        },
        teamUsage: {
          onDemand: { enabled: true, used: 1000, limit: 4000, remaining: 3000 },
        },
      },
      period: {},
    });
    expect(windows.map((w) => [w.id, w.detail, w.usedPct === null ? null : Math.round(w.usedPct)])).toEqual([
      ["plan", "$0.00/$1.00", 100],
      ["extra", "$0.10 spent - no limit", null],
    ]);
  });

  test("uses individual period budget before pooled summary and period values", () => {
    const report = parseCursor({
      summary: { teamUsage: { onDemand: { enabled: true, limit: 10000, used: 100 } } },
      period: { spendLimitUsage: {
        individualLimit: 5000, individualUsed: 2000, individualRemaining: 3000,
        pooledLimit: 10000, pooledUsed: 100, pooledRemaining: 9900, limitType: "individual",
      } },
    });
    expect(report.windows).toEqual([
      { id: "extra", label: "Extra", usedPct: 40,
        detail: "$30.00/$50.00", resetsAt: undefined },
    ]);
  });

  test("keeps usable summary values and falls back for malformed buckets", () => {
    const period = { spendLimitUsage: { individualLimit: 5000, individualRemaining: 3000 } };
    expect(parseCursor({ summary: { individualUsage: {
      onDemand: { enabled: true, limit: 1000, used: 100 },
    } }, period }).windows[0]?.detail).toBe("$9.00/$10.00");
    for (const limit of [undefined, -1, NaN, Infinity]) {
      expect(parseCursor({ summary: { individualUsage: {
        onDemand: { enabled: true, limit, used: 100 },
      } }, period }).windows[0]?.detail).toBe("$30.00/$50.00");
    }
  });

  test("supports unlimited period spend, zero caps and pooled fallback", () => {
    expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
      individualLimit: null, individualUsed: 750, limit: 10000, used: 5000,
    } } }).windows[0]).toMatchObject({ usedPct: null, detail: "$7.50 spent - no limit" });
    expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
      individualLimit: 0, individualUsed: 0, individualRemaining: 0,
      limit: 10000, used: 5000,
    } } }).windows).toEqual([]);
    expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
      pooledLimit: 10000, pooledUsed: 2500, pooledRemaining: 7500,
    } } }).windows[0]).toMatchObject({ usedPct: 25, detail: "$75.00/$100.00" });
  });

  test("never resurrects explicitly disabled or zero-cap summary budgets", () => {
    for (const bucket of [
      { enabled: false, limit: null, used: 0 },
      { enabled: false, limit: 5000, used: 0 },
      { enabled: true, limit: 0, used: 0 },
    ]) {
      for (const individualLimit of [null, 5000]) {
        expect(parseCursor({ summary: { individualUsage: { onDemand: bucket } },
          period: { spendLimitUsage: { individualLimit, individualUsed: 0 } },
        }).windows).toEqual([]);
      }
    }
    expect(parseCursor({ summary: { teamUsage: { onDemand: { enabled: false } } },
      period: { spendLimitUsage: { limitType: "team", pooledLimit: 5000, pooledUsed: 1000 } },
    }).windows).toEqual([]);
  });

  test("selects pooled period budgets using limitType instead of individual placeholders", () => {
    for (const limitType of ["team", "pooled"]) {
      for (const individualLimit of [0, null]) {
        expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
          limitType, individualLimit, individualUsed: 0,
          pooledLimit: 5000, pooledUsed: 1000, pooledRemaining: 4000,
        } } }).windows[0]).toMatchObject({ usedPct: 20, detail: "$40.00/$50.00" });
      }
    }
  });

  test("restores team summary fallback when individual on-demand is unavailable", () => {
    const report = parseCursor({ summary: {
      individualUsage: { onDemand: { enabled: false, limit: null, used: 0 } },
      teamUsage: { onDemand: { enabled: true, limit: 4000, used: 1000 } },
    }, period: { spendLimitUsage: { individualLimit: 5000, individualUsed: 0 } } });
    expect(report.windows[0]).toMatchObject({ usedPct: 25, detail: "$30.00/$40.00" });
  });

  test("keeps period namespaces coherent and routes generic fields by limitType", () => {
    expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
      pooledLimit: null, limit: 5000, used: 1000, remaining: 4000,
    } } }).windows[0]).toMatchObject({ usedPct: 20, detail: "$40.00/$50.00" });
    expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
      pooledLimit: 10000, pooledUsed: 2000, remaining: 3000,
    } } }).windows[0]).toMatchObject({ usedPct: 20, detail: "$80.00/$100.00" });
    const summary = { teamUsage: { onDemand: { enabled: true, limit: 10000, used: 100 } } };
    expect(parseCursor({ summary, period: { spendLimitUsage: {
      limitType: "individual", limit: 5000, used: 1000,
    } } }).windows[0]).toMatchObject({ usedPct: 20, detail: "$40.00/$50.00" });
    expect(parseCursor({ summary, period: { spendLimitUsage: {
      limitType: "team", limit: 5000, used: 1000,
    } } }).windows[0]).toMatchObject({ usedPct: 1, detail: "$99.00/$100.00" });
  });

  test("does not infer unlimited period spend from a remaining field alone", () => {
    expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
      individualLimit: null, individualRemaining: 0,
    } } }).windows).toEqual([]);
    expect(parseCursor({ summary: {}, period: { spendLimitUsage: {
      limitType: "unknown", limit: 5000, used: 1000,
    } } }).windows[0]).toMatchObject({ usedPct: 20, detail: "$40.00/$50.00" });
  });

  test("defaults omitted summary spend to zero but requires period usage evidence", () => {
    for (const limit of [null, 5000]) {
      const report = parseCursor({ summary: { individualUsage: {
        onDemand: { enabled: true, limit },
      } }, period: {} });
      expect(report.windows[0]).toMatchObject(limit === null
        ? { usedPct: null, detail: "$0.00 spent - no limit" }
        : { usedPct: 0, detail: "$50.00/$50.00" });
      expect(parseCursor({ summary: {}, period: { spendLimitUsage: { individualLimit: limit } } })
        .windows).toEqual([]);
      for (const used of [NaN, Infinity, -1]) {
        expect(parseCursor({ summary: { individualUsage: { onDemand: { enabled: true, limit, used } } },
          period: {},
        }).windows).toEqual([]);
      }
    }
  });

  const grant = { totalCents: "1000", remainingCents: "250", expiresAtMs: "1893456000000", displayName: "Promo" };

  test("aggregates active grants and drops invalid siblings individually", () => {
    const report = parseCursor({ summary: {}, period: {}, now, grants: { grants: [
      grant, { ...grant, totalCents: 2000, remainingCents: 1000 },
      null, {}, { ...grant, expiresAtMs: now.getTime() },
      { ...grant, totalCents: "NaN" }, { ...grant, remainingCents: -1 },
      { ...grant, remainingCents: 1001 }, { ...grant, totalCents: true },
      { ...grant, expiresAtMs: "" }, { ...grant, totalCents: "9007199254740993" },
    ] } });
    expect(report.windows).toEqual([
      { id: "credits", label: "Credits", usedPct: (1 - 1250 / 3000) * 100,
        creditBalance: true, detail: "$12.50/$30.00" },
    ]);
  });

  test("includes non-expiring grants and defaults omitted proto3 remainingCents to zero", () => {
    const report = parseCursor({ summary: {}, period: {}, now, grants: { grants: [
      { totalCents: "1000", remainingCents: "250" },
      { totalCents: 1000, remainingCents: 500, expiresAtMs: null },
      { totalCents: 1000, expiresAtMs: grant.expiresAtMs },
    ] } });
    expect(report.windows[0]).toMatchObject({ usedPct: 75, detail: "$7.50/$30.00" });
    for (const expiresAtMs of ["", "NaN", -1, 0, now.getTime(), 8.64e15 + 1]) {
      expect(parseCursor({ summary: {}, period: {}, now,
        grants: { grants: [{ ...grant, expiresAtMs }] },
      }).windows).toEqual([]);
    }
    expect(parseCursor({ summary: {}, period: {}, now,
      grants: { grants: [{ ...grant, remainingCents: null }] },
    }).windows).toEqual([]);
  });

  test("omits missing and malformed grants while preserving usage", () => {
    for (const grants of [undefined, null, [], {}, { grants: null }, { grants: {} }, { grants: [null] }]) {
      const report = parseCursor({ summary: { individualUsage: {
        plan: { enabled: true, totalPercentUsed: 30 },
      } }, period: {}, grants, now });
      expect(report.status).toBe("ok");
      expect(report.windows.map(w => w.id)).toEqual(["plan"]);
    }
  });

  test("keeps capped Extra in the headline and alerts but excludes Credits", () => {
    const parsed = parseCursor({ summary: { individualUsage: {
      plan: { enabled: true, totalPercentUsed: 30 },
      onDemand: { enabled: true, limit: 1000, used: 990 },
    } }, period: {}, grants: { grants: [{ ...grant, remainingCents: 0 }] }, now });
    const report: HarnessReport = { ...parsed, harness: "cursor", name: "Cursor", short: "CU" };
    expect(worstPct(report)).toBe(99);
    expect(evaluateAlerts([report], {}).alerts.map(a => a.body)).toEqual(["Extra crossed 95%."]);
    const onlyExtra = { ...report, windows: report.windows.filter(w => w.id !== "plan") };
    expect(worstPct(onlyExtra)).toBe(99);
    const onlyCredits = { ...report, windows: report.windows.filter(w => w.id === "credits") };
    expect(worstPct(onlyCredits)).toBeUndefined();
    expect(evaluateAlerts([onlyCredits], {}).alerts).toEqual([]);
    expect(evaluateAlerts([{ ...report, windows: [{ id: "extra", label: "Extra", usedPct: null }] }], {}).alerts).toEqual([]);
    expect(evaluateAlerts([{ ...report, windows: [{ id: "plan", label: "Plan", usedPct: 96 }] }], {}).alerts).toHaveLength(1);
  });

  test("keeps capped Extra threshold alerts and cycle deduplication", () => {
    const report = (used: number): HarnessReport => ({
      ...parseCursor({ summary: { individualUsage: {
        onDemand: { enabled: true, limit: 1000, used },
      } }, period: {} }), harness: "cursor", name: "Cursor", short: "CU",
    });
    const first = evaluateAlerts([report(800)], {});
    expect(worstPct(report(800))).toBe(80);
    expect(first.alerts.map(a => a.body)).toEqual(["Extra crossed 80%."]);
    const repeated = evaluateAlerts([report(900)], first.next);
    expect(repeated.alerts).toEqual([]);
    expect(evaluateAlerts([report(950)], repeated.next).alerts.map(a => a.body)).toEqual(["Extra crossed 95%."]);
    expect(worstPct({ ...report(0), windows: [{ id: "extra", label: "Extra", usedPct: null }] })).toBeUndefined();
  });

  test("fetches grants with bearer authentication and fails softly", async () => {
    const realFetch = globalThis.fetch;
    try {
      for (const result of ["ok", "http", "redirect", "network", "json", "malformed"]) {
        const requests: { url: string; init?: RequestInit }[] = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          if (url.startsWith("https://cursor.com/")) {
            expect(headers.get("Authorization")).toBeNull();
            return Response.json(url.endsWith("usage-summary")
              ? { individualUsage: { plan: { enabled: true, totalPercentUsed: 30 } } } : {});
          }
          if (url.endsWith("/GetUserPrepaidBilling")) return Response.json({});
          requests.push({ url, init });
          if (result === "network") throw new Error("offline");
          if (result === "http") return new Response(null, { status: 403 });
          if (result === "redirect") return new Response(null, { status: 302, headers: { Location: "https://example.com" } });
          if (result === "json") return new Response("not json");
          return Response.json(result === "ok" ? { grants: [grant] } : { grants: "invalid" });
        }) as typeof fetch;
        const report = await collectCursor("fixture-cookie", "fixture-token", now);
        expect(requests).toHaveLength(1);
        const { url, init } = requests[0]!;
        const headers = new Headers(init?.headers);
        expect(url).toBe("https://api2.cursor.sh/aiserver.v1.DashboardService/GetCreditGrantsBalance");
        expect(headers.get("Authorization")).toBe("Bearer fixture-token");
        expect(headers.get("Cookie")).toBeNull();
        expect(headers.get("Content-Type")).toBe("application/json");
        expect(headers.get("Connect-Protocol-Version")).toBe("1");
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe("{}");
        expect(init?.redirect).toBe("manual");
        expect(report.status).toBe("ok");
        expect(report.windows.map(w => w.id)).toEqual(result === "ok" ? ["plan", "credits"] : ["plan"]);
        if (result === "ok") {
          const expired = await collectCursor("fixture-cookie", "fixture-token", new Date("2031-01-01"));
          expect(expired.windows.map(w => w.id)).toEqual(["plan"]);
        }
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("prefers included spend over the weighted model percentage", () => {
    const { windows } = parseCursor({
      summary: {},
      period: {
        billingCycleEnd: "1792869250278",
        enabled: true,
        planUsage: { includedSpend: 1516, limit: 2000, remaining: 484, totalPercentUsed: 3.06 },
      },
    });
    expect(windows).toEqual([
      {
        id: "plan",
        label: "Plan",
        usedPct: 75.8,
        resetsAt: new Date("2026-10-24T19:14:10.278Z"),
        detail: "$4.84/$20.00",
      },
    ]);
  });

  test("keeps the summary when the current-period request fails", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/api/usage-summary")) {
        return Response.json({
          membershipType: "pro",
          individualUsage: {
            plan: { enabled: true, used: 600, limit: 2000, remaining: 1400, totalPercentUsed: 30 },
          },
        });
      }
      return new Response("bad request", { status: 400 });
    }) as typeof fetch;
    try {
      const report = await collectCursor("WorkosCursorSessionToken=x", "fixture-token", now);
      expect(report.windows.map((w) => [w.id, w.usedPct, w.detail])).toEqual([["plan", 30, "$14.00/$20.00"]]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("omits windows when the plan is unlimited", () => {
    const report = parseCursor({ summary: { isUnlimited: true, membershipType: "ultra" }, period: {} });
    expect(report).toMatchObject({ plan: "Ultra", windows: [], message: "Unlimited plan." });
  });

  test("keeps credit grants on unlimited plans", () => {
    const report = parseCursor({ summary: { isUnlimited: true }, period: {}, grants: { grants: [grant] }, now });
    expect(report.windows.map(w => w.id)).toEqual(["credits"]);
    expect(report.message).toBe("Unlimited plan.");
  });

  test("builds the WorkosCursorSessionToken cookie from the JWT sub", () => {
    const prefixed = jwtFor("auth0|user_01ABC");
    expect(sessionCookie(prefixed)).toBe(
      `WorkosCursorSessionToken=${encodeURIComponent(`user_01ABC::${prefixed}`)}`,
    );
    const bare = jwtFor("user_01DEF");
    expect(sessionCookie(bare)).toBe(
      `WorkosCursorSessionToken=${encodeURIComponent(`user_01DEF::${bare}`)}`,
    );
    const nested = jwtFor("github|auth0|user_01GHI");
    expect(sessionCookie(nested)).toBe(
      `WorkosCursorSessionToken=${encodeURIComponent(`user_01GHI::${nested}`)}`,
    );
  });

  test("normalizes a UTF-16LE access token blob", () => {
    const token = jwtFor("user_01XYZ");
    const utf16 = Buffer.from(token, "utf16le");
    expect(normalizeAccessToken(utf16)).toBe(token);
    expect(normalizeAccessToken(Buffer.from(token, "utf8").toString("utf8"))).toBe(token);
  });

  test("reads the IDE access token from state.vscdb", async () => {
    const home = await mkdtemp(join(tmpdir(), "quota-pill-cursor-home-"));
    const token = jwtFor("github|user_01TEST");
    // CI often sets XDG_CONFIG_HOME; an overridden home must still win on Linux.
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(tmpdir(), "quota-pill-xdg-elsewhere");
    try {
      // Match ideStatePaths: Darwin → Application Support; else → home/.config
      // (XDG_CONFIG_HOME is ignored when `home` is overridden).
      const dir =
        platform() === "darwin"
          ? join(home, "Library", "Application Support", "Cursor", "User", "globalStorage")
          : join(home, ".config", "Cursor", "User", "globalStorage");
      await mkdir(dir, { recursive: true });
      const dbPath = join(dir, "state.vscdb");
      {
        using db = new Database(dbPath);
        db.run("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
        db.run("INSERT INTO ItemTable (key, value) VALUES (?, ?)", ["cursorAuth/accessToken", token]);
      }

      expect(await readIdeAccessToken(home)).toBe(token);
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      await rm(home, { recursive: true, force: true });
    }
  });

  test("the collector fails soft when no Cursor session exists", async () => {
    const home = await mkdtemp(join(tmpdir(), "quota-pill-cursor-empty-"));
    try {
      // HOME does not isolate the macOS Keychain. Stub security as well.
      const tools = join(home, "tools");
      await mkdir(tools);
      await writeFile(join(tools, "security"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const cli = join(import.meta.dir, "..", "src", "cli.ts");
      const child = Bun.spawn([process.execPath, cli, "--only", "cursor", "--no-alerts"], {
        env: {
          ...Bun.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, "xdg-config"),
          APPDATA: join(home, "appdata"),
          PATH: tools,
        },
        stdout: "pipe",
      });
      const [report] = JSON.parse(await new Response(child.stdout).text()) as HarnessReport[];
      expect(report).toMatchObject({
        harness: "cursor",
        short: "CU",
        status: "unavailable",
        windows: [],
      });
      expect(report!.message).toContain("No Cursor session found");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("alerts", () => {
  const report = (usedPct: number, resetsAt = new Date("2026-10-10T05:30:00.112Z")): HarnessReport => ({
    harness: "claude",
    name: "Claude Code",
    short: "CC",
    status: "ok",
    windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt }],
  });

  test("notifies once per threshold and re-arms on a new reset cycle", () => {
    const first = evaluateAlerts([report(82)], {});
    expect(first.alerts.map((a) => a.body)).toEqual(["5h crossed 80%."]);

    const jittered = evaluateAlerts([report(85, new Date("2026-10-10T05:30:00.301Z"))], first.next);
    expect(jittered.alerts).toEqual([]);

    const critical = evaluateAlerts([report(96)], jittered.next);
    expect(critical.alerts.map((a) => a.body)).toEqual(["5h crossed 95%."]);

    const nextCycle = evaluateAlerts([report(81, new Date("2026-10-10T10:30:00Z"))], critical.next);
    expect(nextCycle.alerts).toHaveLength(1);
  });

  test("keeps state for sources left out of a partial refresh", () => {
    const { next } = evaluateAlerts([report(90)], {});
    const partial = evaluateAlerts([{ ...report(10), harness: "codex" }], next);
    expect(evaluateAlerts([report(90)], partial.next).alerts).toEqual([]);
  });

  test("keeps state while a source is unreachable", () => {
    const { next } = evaluateAlerts([report(90)], {});
    const offline = evaluateAlerts([{ ...report(0), status: "error", windows: [] }], next);
    expect(evaluateAlerts([report(90)], offline.next).alerts).toEqual([]);
  });
});
