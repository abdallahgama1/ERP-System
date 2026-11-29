import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_COMPANY_ID } from "../../drizzle/schema.ts";
import type { AppDatabase } from "../../src/db/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

const testDbUrl = (process.env.TEST_DATABASE_URL ?? "").trim().replace(/^['"]|['"]$/g, "");
if (testDbUrl) {
  process.env.DATABASE_URL = testDbUrl;
}
process.env.NODE_ENV = "test";
process.env.DISABLE_RATE_LIMIT = "true";

function extractCookie(res: { headers: Record<string, unknown> }, name = "erp_session"): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const prefix = `${name}=`;
  const match = list.find((c) => c.startsWith(prefix));
  return match ? match.split(";")[0]! : "";
}

function authHeaders(res: { headers: Record<string, unknown> }, extra: Record<string, string> = {}) {
  const session = extractCookie(res, "erp_session");
  const csrfPair = extractCookie(res, "erp_csrf");
  const csrf = csrfPair ? decodeURIComponent(csrfPair.slice("erp_csrf=".length)) : "";
  return {
    cookie: csrf ? `${session}; erp_csrf=${csrf}` : session,
    ...(csrf ? { "x-csrf-token": csrf } : {}),
    ...extra,
  };
}

const describeWithDb = testDbUrl ? describe : describe.skip;

describeWithDb("Run P2: Restore Cache Self-Heal, Chart-of-Accounts Cutover Paths & Fiscal Year Handling", () => {
  let app: FastifyInstance;
  let db: AppDatabase;
  let adminHeaders: Record<string, string>;

  beforeAll(async () => {
    const { buildApp } = await import("../../src/app.ts");
    const { getDb } = await import("../../src/db/index.ts");
    const { assertTestDatabaseName } = await import("../helpers/db-reset.ts");
    db = getDb();
    await assertTestDatabaseName(db, testDbUrl);
    app = await buildApp({ logger: false, enableRateLimit: false });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    const { closeDatabase } = await import("../../src/db/index.ts");
    await closeDatabase();
  });

  beforeEach(async () => {
    const { resetTestDatabase } = await import("../helpers/db-reset.ts");
    await resetTestDatabase(db);

    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        name: "P2 Cutover Admin",
        email: "p2-cutover@test.local",
        password: "StrongPassword123!",
      },
    });
    expect(signup.statusCode).toBe(201);
    adminHeaders = authHeaders(signup);
  });

  it("1. self-heals accounting defaults when cache is cleared after external DB mutation/reset", async () => {
    const { resetAccountingDefaultsCache } = await import("../../src/services/gl.service.ts");

    // Warm up defaults & confirm healthy
    const healthBefore = await app.inject({
      method: "GET",
      url: "/api/accounting/setup-health",
      headers: adminHeaders,
    });
    expect(healthBefore.statusCode).toBe(200);
    expect(healthBefore.json().healthy).toBe(true);
    expect(healthBefore.json().validMappings).toBe(28);

    // Simulate external restore/reset that drops GL mappings and some default accounts
    await db.execute(sql`DELETE FROM gl_account_mappings WHERE company_id = ${DEFAULT_COMPANY_ID}`);
    await db.execute(
      sql`DELETE FROM chart_of_accounts WHERE company_id = ${DEFAULT_COMPANY_ID} AND code IN ('1000', '1100', '4000')`
    );

    // Simulate process restart / cache clear
    resetAccountingDefaultsCache();

    // Next request self-heals missing accounts and all 28 mappings cleanly
    const accountsRes = await app.inject({
      method: "GET",
      url: "/api/accounting/accounts",
      headers: adminHeaders,
    });
    expect(accountsRes.statusCode).toBe(200);
    const codes = new Set((accountsRes.json().accounts as Array<{ code: string }>).map((a) => a.code));
    expect(codes.has("1000")).toBe(true);
    expect(codes.has("1100")).toBe(true);
    expect(codes.has("4000")).toBe(true);

    const healthAfter = await app.inject({
      method: "GET",
      url: "/api/accounting/setup-health",
      headers: adminHeaders,
    });
    expect(healthAfter.statusCode).toBe(200);
    expect(healthAfter.json().healthy).toBe(true);
    expect(healthAfter.json().validMappings).toBe(28);
  });

  it("2. supports Path (a): mapping company accounts onto default codes with updateExisting=true while keeping mappings healthy", async () => {
    const coaCsv = fs.readFileSync(
      path.resolve(repoRoot, "scripts/fixtures/cutover-update-coa/01-chart-of-accounts.csv"),
      "utf8"
    );

    // Default (updateExisting=false) refuses existing default codes 1000/1100/1200
    const rejectDry = await app.inject({
      method: "POST",
      url: "/api/imports/chart_of_accounts",
      headers: adminHeaders,
      payload: { csv: coaCsv, dryRun: true, updateExisting: false },
    });
    expect(rejectDry.statusCode).toBe(200);
    expect(rejectDry.json().valid).toBe(false);
    expect(rejectDry.json().errors.length).toBeGreaterThanOrEqual(3);

    // Path (a) updateExisting=true renames defaults + inserts 1030/1031 with healthy setup
    const dryOk = await app.inject({
      method: "POST",
      url: "/api/imports/chart_of_accounts",
      headers: adminHeaders,
      payload: { csv: coaCsv, dryRun: true, updateExisting: true },
    });
    expect(dryOk.statusCode).toBe(200);
    expect(dryOk.json().valid).toBe(true);
    expect(dryOk.json().updatedCount).toBe(3);
    expect(dryOk.json().createdCount).toBe(2);
    expect(dryOk.json().setupHealth.healthy).toBe(true);

    const commitRes = await app.inject({
      method: "POST",
      url: "/api/imports/chart_of_accounts",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: { csv: coaCsv, dryRun: false, updateExisting: true },
    });
    expect(commitRes.statusCode).toBe(200);
    expect(commitRes.json().valid).toBe(true);
    expect(commitRes.json().setupHealth.healthy).toBe(true);

    const accountsRes = await app.inject({
      method: "GET",
      url: "/api/accounting/accounts",
      headers: adminHeaders,
    });
    const byCode = new Map(
      (accountsRes.json().accounts as Array<{ code: string; name: string }>).map((a) => [a.code, a])
    );
    expect(byCode.get("1000")?.name).toBe("Cash & Bank Control (EGP)");
    expect(byCode.get("1100")?.name).toBe("Trade Accounts Receivable (EGP)");
    expect(byCode.get("1030")?.name).toBe("Main Operating Bank - CIB EGP");
  });

  it("3. supports Path (b): explicit audited replace-default COA, enforces zero-JE & setup-health guards, and survives restarts", async () => {
    const { resetAccountingDefaultsCache, ensureAccountingDefaults } = await import(
      "../../src/services/gl.service.ts"
    );

    const customCoaCsv = fs.readFileSync(
      path.resolve(repoRoot, "scripts/fixtures/cutover-custom-coa/01-chart-of-accounts.csv"),
      "utf8"
    );

    // Incomplete chart missing required mappings MUST fail dry-run and NOT alter existing chart
    const incompleteCsv = [
      "code,name,account_type,normal_balance,mapping_key",
      "11100,Only Cash Account,asset,debit,default_cash_bank",
    ].join("\n");
    const incompleteRes = await app.inject({
      method: "POST",
      url: "/api/imports/chart_of_accounts/replace-default",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        csv: incompleteCsv,
        reason: "Attempt incomplete replacement chart",
        dryRun: false,
      },
    });
    expect(incompleteRes.statusCode).toBe(200);
    expect(incompleteRes.json().valid).toBe(false);
    expect(incompleteRes.json().setupHealth.healthy).toBe(false);
    expect(incompleteRes.json().setupHealth.issues.length).toBe(27);

    // Dry-run of complete custom 5-digit chart passes with 28/28 projected setup health
    const dryRes = await app.inject({
      method: "POST",
      url: "/api/imports/chart_of_accounts/replace-default",
      headers: adminHeaders,
      payload: {
        csv: customCoaCsv,
        reason: "Adopt 5-digit IFRS chart prior to opening cutover",
        dryRun: true,
      },
    });
    expect(dryRes.statusCode).toBe(200);
    expect(dryRes.json().valid).toBe(true);
    expect(dryRes.json().removedCount).toBe(28);
    expect(dryRes.json().createdCount).toBe(30);
    expect(dryRes.json().remappedCount).toBe(28);
    expect(dryRes.json().setupHealth.healthy).toBe(true);

    // Commit replaces all 28 defaults with the 30 custom 5-digit accounts & re-points all 28 mappings
    const commitRes = await app.inject({
      method: "POST",
      url: "/api/imports/chart_of_accounts/replace-default",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        csv: customCoaCsv,
        reason: "Adopt 5-digit IFRS chart prior to opening cutover",
        dryRun: false,
      },
    });
    expect(commitRes.statusCode).toBe(200);
    expect(commitRes.json().valid).toBe(true);
    expect(commitRes.json().setupHealth.healthy).toBe(true);
    expect(commitRes.json().setupHealth.validMappings).toBe(28);

    // Verify old 1000..5900 accounts are gone and custom 11100..59100 exist
    const acctsAfter = await app.inject({
      method: "GET",
      url: "/api/accounting/accounts",
      headers: adminHeaders,
    });
    const codeSet = new Set((acctsAfter.json().accounts as Array<{ code: string }>).map((a) => a.code));
    expect(codeSet.has("1000")).toBe(false);
    expect(codeSet.has("11100")).toBe(true);
    expect(codeSet.has("11200")).toBe(true);
    expect(codeSet.has("59100")).toBe(true);
    expect(codeSet.size).toBe(30);

    // Simulate server restart / cache reset: ensureAccountingDefaults MUST NOT re-insert 1000..5900!
    resetAccountingDefaultsCache();
    await ensureAccountingDefaults(db, DEFAULT_COMPANY_ID);
    const acctsAfterRestart = await app.inject({
      method: "GET",
      url: "/api/accounting/accounts",
      headers: adminHeaders,
    });
    const restartCodes = new Set(
      (acctsAfterRestart.json().accounts as Array<{ code: string }>).map((a) => a.code)
    );
    expect(restartCodes.has("1000")).toBe(false);
    expect(restartCodes.size).toBe(30);

    // Audit chain contains accounting.chart_of_accounts_replaced and verifies cleanly
    const auditVerify = await app.inject({
      method: "GET",
      url: "/api/audit-logs/verify",
      headers: adminHeaders,
    });
    expect(auditVerify.statusCode).toBe(200);
    expect(auditVerify.json().valid).toBe(true);

    const auditLogsRes = await app.inject({
      method: "GET",
      url: "/api/audit-logs?limit=20",
      headers: adminHeaders,
    });
    const auditLogsBody = auditLogsRes.json();
    const auditRows = (auditLogsBody.auditLogs ?? auditLogsBody.items ?? auditLogsBody.logs ?? []) as Array<{
      action: string;
    }>;
    const actions = auditRows.map((l) => l.action);
    expect(actions).toContain("accounting.chart_of_accounts_replaced");

    // Post an opening journal entry against the custom chart -> then verify replace-default is BLOCKED (409)
    const nowYear = new Date().getUTCFullYear();
    const openingRes = await app.inject({
      method: "POST",
      url: "/api/imports/opening-balances",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        cutoverDate: `${nowYear}-01-01`,
        allowPnlAccounts: false,
        trialBalanceCsv: [
          "account_code,debit,credit,description",
          "11100,10000.00,0,Opening Cash",
          "31200,0,10000.00,Opening Retained Earnings",
        ].join("\n"),
        dryRun: false,
      },
    });
    expect(openingRes.statusCode).toBe(200);
    expect(openingRes.json().valid).toBe(true);

    const blockedRes = await app.inject({
      method: "POST",
      url: "/api/imports/chart_of_accounts/replace-default",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        csv: customCoaCsv,
        reason: "Should be rejected once journal entries exist",
        dryRun: false,
      },
    });
    expect(blockedRes.statusCode).toBe(409);
    expect(blockedRes.json().code).toBe("COA_REPLACE_BLOCKED");
  });

  it("4. verifies fiscal years seeded for fresh & existing companies and confirms opening cutover works against them", async () => {
    const nowYear = new Date().getUTCFullYear();
    const fyRes = await app.inject({
      method: "GET",
      url: "/api/accounting/fiscal-years",
      headers: adminHeaders,
    });
    expect(fyRes.statusCode).toBe(200);
    const years = fyRes.json().fiscalYears as Array<{ name: string; status: string; periods: Array<{ name: string; status: string }> }>;
    const yearNames = years.map((y) => y.name);
    expect(yearNames).toContain(`FY ${nowYear}`);
    expect(yearNames).toContain(`FY ${nowYear + 1}`);
    for (const fy of years) {
      expect(fy.status).toBe("open");
      expect(fy.periods).toHaveLength(12);
      expect(fy.periods.every((p) => p.status === "open")).toBe(true);
    }

    // Opening balance import against current UTC year's Jan 1 period succeeds directly
    const openCurrentRes = await app.inject({
      method: "POST",
      url: "/api/imports/opening-balances",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        cutoverDate: `${nowYear}-01-01`,
        allowPnlAccounts: false,
        trialBalanceCsv: [
          "account_code,debit,credit,description",
          "1000,25000.00,0,Opening Cash",
          "3100,0,25000.00,Opening Equity",
        ].join("\n"),
        dryRun: false,
      },
    });
    expect(openCurrentRes.statusCode).toBe(200);
    expect(openCurrentRes.json().valid).toBe(true);
    expect(openCurrentRes.json().isBalanced).toBe(true);
  });
});
