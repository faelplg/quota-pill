import { describe, expect, test } from "bun:test";
import { parseCursor } from "../src/adapters/cursor.ts";

const summary = { individualUsage: { plan: { enabled: true, totalPercentUsed: 30 } } };
const prepaid = { availableCents: "2500", fundedCents: "5000", spentCents: "2500" };
const extraPeriod = { spendLimitUsage: { individualLimit: 5000, individualUsed: 1000, individualRemaining: 4000 } };
const nonObjectPeriods = { "period-null": null, "period-array": [], "period-string": "fake-period",
  "period-number": 42, "period-boolean": true };
const secrets = [
  "fake-access-token", "WorkosCursorSessionToken=fake-cookie", "private@example.invalid",
  "user_private_fixture", "fake-error-name", "987654321", "2500", "5000",
];

// Separate pipes verify that diagnostics cannot contaminate the collector's JSON.
async function collect(debug: string, scenario = "ok") {
  const child = Bun.spawn([process.execPath, "--eval", `
    import { strict as assert } from "node:assert";
    import { collectCursor } from ${JSON.stringify(new URL("../src/adapters/cursor.ts", import.meta.url).pathname)};
    const scenario = ${JSON.stringify(scenario)};
    const secrets = ${JSON.stringify(secrets)};
    const counts = new Map();
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      counts.set(url, (counts.get(url) ?? 0) + 1);
      const headers = new Headers(init.headers);
      assert.equal(init.redirect, "manual");
      if (url.startsWith("https://api2.cursor.sh/")) {
        assert.equal(headers.get("Authorization"), "Bearer " + secrets[0]);
        assert.equal(headers.get("Cookie"), null);
        assert.equal(headers.get("Content-Type"), "application/json");
        assert.equal(headers.get("Connect-Protocol-Version"), "1");
        assert.equal(init.method, "POST");
        assert.equal(init.body, "{}");
      } else {
        assert.equal(headers.get("Cookie"), secrets[1]);
        assert.equal(headers.get("Authorization"), null);
      }
      if (url.endsWith("usage-summary")) return Response.json(${JSON.stringify(summary)});
      if (url.endsWith("get-current-period-usage")) {
        const bodies = ${JSON.stringify(nonObjectPeriods)};
        if (Object.hasOwn(bodies, scenario)) return Response.json(bodies[scenario]);
        if (scenario === "extra-only") return Response.json(${JSON.stringify(extraPeriod)});
      }
      if (scenario === "http" || scenario === "redirect" || scenario === "stderr-throws-http") {
        return Response.json({ message: secrets.join(" "), status: secrets[0] },
          { status: scenario === "redirect" ? 302 : 403, headers: { Location: secrets[2] } });
      }
      if (scenario === "network") {
        const error = new TypeError(secrets.join(" "));
        error.name = secrets[4];
        throw error;
      }
      if (scenario === "timeout") throw new DOMException(secrets.join(" "), "TimeoutError");
      if (scenario === "json") return new Response(secrets.join(" "));
      if (scenario === "empty") return Response.json({});
      const privateFields = { token: secrets[0], cookie: secrets[1], email: secrets[2], userId: secrets[3],
        billingMode: secrets[0], status: secrets[1], type: secrets[2], currency: secrets[3],
        amountCents: 987654321, [secrets[0]]: secrets[1] };
      if (url.endsWith("/GetUserPrepaidBilling")) return Response.json({
        ...privateFields, ...${JSON.stringify(prepaid)},
        ...(scenario === "malformed" ? { availableCents: secrets[0] } : {}),
      });
      return Response.json({ ...privateFields, grants: [{ totalCents: secrets[0], userId: secrets[3] }] });
    };
    let diagnosticWrites = 0;
    if (scenario.startsWith("stderr-throws")) process.stderr.write = () => {
      diagnosticWrites++;
      throw new Error(secrets.join(" "));
    };
    const report = await collectCursor(secrets[1], secrets[0]);
    if (scenario.startsWith("stderr-throws")) assert.equal(diagnosticWrites, 3);
    assert.deepEqual([...counts.keys()].sort(), [
      "https://cursor.com/api/usage-summary", "https://cursor.com/api/dashboard/get-current-period-usage",
      "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCreditGrantsBalance",
      "https://api2.cursor.sh/aiserver.v1.DashboardService/GetUserPrepaidBilling",
    ].sort());
    for (const count of counts.values()) assert.equal(count, 1);
    process.stdout.write(JSON.stringify(report));
  `], {
    env: { ...process.env, QUOTA_PILL_DEBUG: debug },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  expect(code).toBe(0);
  const hasPrepaid = ["ok", "extra-only", "stderr-throws", ...Object.keys(nonObjectPeriods)].includes(scenario);
  expect(stdout).toBe(JSON.stringify(parseCursor({ summary, period: scenario === "extra-only" ? extraPeriod : {},
    prepaid: hasPrepaid ? prepaid : undefined })));
  for (const secret of secrets) expect(stderr).not.toContain(secret);
  return stderr;
}

function diagnostics(stderr: string) {
  return stderr.trim().split("\n").map(line => {
    expect(line).toStartWith("[quota-pill:cursor] ");
    return JSON.parse(line.slice("[quota-pill:cursor] ".length));
  });
}

describe("Cursor supplemental diagnostics", () => {
  test("redacts all response values and credentials, preserves stdout, and makes no extra requests", async () => {
    const rows = diagnostics(await collect("1"));
    expect(rows).toHaveLength(3);
    expect(rows.find(row => row.request === "GetUserPrepaidBilling")).toEqual({
      request: "GetUserPrepaidBilling", status: 200, errorClass: null, outcome: "row:credits",
    });
    expect(rows.find(row => row.request === "GetCreditGrantsBalance").outcome).toBe("no-row:no-valid-active-grants");
    expect(rows.find(row => row.request === "current-period").outcome).toBe("no-row:no-usable-period-usage");
  });

  test("normalizes non-object current-period responses without losing summary or credits", async () => {
    for (const scenario of Object.keys(nonObjectPeriods)) {
      const rows = diagnostics(await collect("1", scenario));
      expect(rows.find(row => row.request === "current-period")).toEqual({
        request: "current-period", status: 200, errorClass: null, outcome: "no-row:invalid-period",
      });
      expect(await collect("", scenario)).toBe("");
    }
  });

  test("recognizes current-period Extra usage when there is no period plan", async () => {
    const rows = diagnostics(await collect("1", "extra-only"));
    expect(rows.find(row => row.request === "current-period")).toEqual({
      request: "current-period", status: 200, errorClass: null, outcome: "row:extra",
    });
    expect(await collect("", "extra-only")).toBe("");
  });

  test("keeps valid responses and failed-request fallbacks when diagnostic writes throw", async () => {
    expect(await collect("1", "stderr-throws")).toBe("");
    expect(await collect("1", "stderr-throws-http")).toBe("");
  });

  test("stays silent unless debug is exactly 1, with the same requests and report", async () => {
    expect(await collect("")).toBe("");
    expect(await collect("true")).toBe("");
  });

  test("diagnoses HTTP, redirects, network, timeout, and JSON failures without leaking errors", async () => {
    for (const [scenario, status, errorClass] of [
      ["http", 403, "HttpError"], ["redirect", 302, "HttpError"],
      ["network", null, "TypeError"], ["timeout", null, "TimeoutError"], ["json", 200, "SyntaxError"],
    ] as const) {
      const rows = diagnostics(await collect("1", scenario));
      expect(rows).toHaveLength(3);
      for (const row of rows) expect(row).toMatchObject({ status, errorClass, outcome: "dropped" });
    }
  });

  test("explains missing and malformed prepaid balances", async () => {
    for (const scenario of ["empty", "malformed"]) {
      const rows = diagnostics(await collect("1", scenario));
      expect(rows.find(row => row.request === "GetUserPrepaidBilling").outcome).toBe("no-row:no-valid-prepaid-balance");
    }
  });
});
