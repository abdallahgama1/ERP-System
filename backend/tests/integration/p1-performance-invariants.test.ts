import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeRolePermissionsMap } from "@erp/shared";
import dotenv from "dotenv";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppDatabase } from "../../src/db/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

function parseQueryCountFromServerTiming(res: { headers: Record<string, unknown> }): number {
  const header = String(res.headers["server-timing"] ?? "");
  const m = /db;dur=[\d.]+;desc="queries=(\d+)"/.exec(header);
  if (!m) {
    throw new Error(`Expected Server-Timing header with db query count, got: "${header}"`);
  }
  return Number.parseInt(m[1]!, 10);
}

const describeWithDb = testDbUrl ? describe : describe.skip;

describe("Run P1: Pool & Prepared Statement Configuration", () => {
  it("defaults PG_POOL_MAX to 20, enables prepare on direct URLs, and auto-disables prepare on PgBouncer pooled URLs", async () => {
    const { resolvePostgresPoolConfig } = await import("../../src/config.ts");
    const directDefault = resolvePostgresPoolConfig("postgresql://erp:pass@127.0.0.1:5432/erp", {
      poolMax: undefined,
      prepare: "auto",
    });
    expect(directDefault.max).toBe(20);
    expect(directDefault.prepare).toBe(true);
    expect(directDefault.isPooledUrl).toBe(false);

    const directExplicit = resolvePostgresPoolConfig("postgresql://erp:pass@db.prod.internal:5432/erp", {
      poolMax: "32",
      prepare: "true",
    });
    expect(directExplicit.max).toBe(32);
    expect(directExplicit.prepare).toBe(true);

    const directDisabled = resolvePostgresPoolConfig("postgresql://erp:pass@db.prod.internal:5432/erp", {
      poolMax: "15",
      prepare: "false",
    });
    expect(directDisabled.max).toBe(15);
    expect(directDisabled.prepare).toBe(false);

    const neonPooled = resolvePostgresPoolConfig(
      "postgresql://user:pass@ep-cool-1234-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require",
      { poolMax: "25", prepare: "true" }
    );
    expect(neonPooled.max).toBe(25);
    expect(neonPooled.isPooledUrl).toBe(true);
    expect(neonPooled.prepare).toBe(false);

    const pgbouncerQuery = resolvePostgresPoolConfig(
      "postgresql://user:pass@db.example.com:6432/erp?pgbouncer=true",
      { poolMax: "20", prepare: "true" }
    );
    expect(pgbouncerQuery.isPooledUrl).toBe(true);
    expect(pgbouncerQuery.prepare).toBe(false);
  });
});

describeWithDb("Run P1: Query Reduction, Live Auth Invariants, Gapless Sequences & Query-Count Budgets", () => {
  let app: FastifyInstance;
  let db: AppDatabase;
  let adminHeaders: Record<string, string>;
  let hqBranchId: string;
  let productId1: string;
  let productId2: string;
  let customerId: string;
  let prevPerfTiming: string | undefined;

  beforeAll(async () => {
    prevPerfTiming = process.env.PERF_TIMING_ENABLED;
    process.env.PERF_TIMING_ENABLED = "true";

    const { buildApp } = await import("../../src/app.ts");
    const { getDb } = await import("../../src/db/index.ts");
    const { assertTestDatabaseName } = await import("../helpers/db-reset.ts");
    db = getDb();
    await assertTestDatabaseName(db, testDbUrl);
    app = await buildApp({ logger: false, enableRateLimit: false });
    await app.ready();
  });

  afterAll(async () => {
    if (prevPerfTiming === undefined) delete process.env.PERF_TIMING_ENABLED;
    else process.env.PERF_TIMING_ENABLED = prevPerfTiming;

    if (app) await app.close();
    const { closeDatabase } = await import("../../src/db/index.ts");
    await closeDatabase();
  });

  beforeEach(async () => {
    process.env.PERF_TIMING_ENABLED = "true";
    const { resetTestDatabase } = await import("../helpers/db-reset.ts");
    await resetTestDatabase(db);

    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: { name: "P1 Admin", email: "p1-admin@test.local", password: "StrongPassword123!" },
    });
    expect(signup.statusCode).toBe(201);
    adminHeaders = authHeaders(signup);

    const brRes = await app.inject({ method: "GET", url: "/api/branches", headers: adminHeaders });
    hqBranchId = brRes.json().branches[0].id;

    const p1 = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        sku: "P1-SKU-01",
        name: "P1 Widget Alpha",
        costPrice: 40,
        sellingPrice: 100,
        initialStock: [{ branchId: hqBranchId, quantity: 500, unitCost: 40 }],
      },
    });
    expect(p1.statusCode).toBe(201);
    productId1 = p1.json().product.id;

    const p2 = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        sku: "P1-SKU-02",
        name: "P1 Widget Beta",
        costPrice: 25,
        sellingPrice: 60,
        initialStock: [{ branchId: hqBranchId, quantity: 500, unitCost: 25 }],
      },
    });
    expect(p2.statusCode).toBe(201);
    productId2 = p2.json().product.id;

    const cust = await app.inject({
      method: "POST",
      url: "/api/customers",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: { name: "P1 Benchmark Customer" },
    });
    expect(cust.statusCode).toBe(201);
    customerId = cust.json().customer.id;
  });

  afterEach(() => {
    process.env.PERF_TIMING_ENABLED = "true";
  });

  it("1. enforces live zero-cache auth: revocation, role/custom-role edits, deactivation, company switch, MFA & lockouts take effect on the very next request", async () => {
    const { userMfa, userSessions, users } = await import("../../drizzle/schema.ts");

    // Create a dedicated user
    const createUserRes = await app.inject({
      method: "POST",
      url: "/api/users",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        name: "Live Auth User",
        email: "live-auth@test.local",
        password: "UserPassword123!",
        role: "manager",
        branchScopeMode: "all",
      },
    });
    expect(createUserRes.statusCode).toBe(201);
    const userId = createUserRes.json().user.id as string;

    // Login as the user
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "live-auth@test.local", password: "UserPassword123!" },
    });
    expect(loginRes.statusCode).toBe(200);
    const userHeaders = authHeaders(loginRes);

    // 1A. Baseline: user sees role='manager' and GET /api/auth/me takes <= 2 queries
    const me1 = await app.inject({ method: "GET", url: "/api/auth/me", headers: userHeaders });
    expect(me1.statusCode).toBe(200);
    expect(me1.json().user.role).toBe("manager");
    expect(parseQueryCountFromServerTiming(me1)).toBeLessThanOrEqual(2);

    // 1B. Role change takes effect on the VERY NEXT request (manager -> user)
    const downgradeRes = await app.inject({
      method: "PUT",
      url: `/api/users/${userId}/role`,
      headers: adminHeaders,
      payload: { role: "user" },
    });
    expect(downgradeRes.statusCode).toBe(200);

    const meAfterRole = await app.inject({ method: "GET", url: "/api/auth/me", headers: userHeaders });
    expect(meAfterRole.statusCode).toBe(200);
    expect(meAfterRole.json().user.role).toBe("user");
    expect(meAfterRole.json().user.permissions.branches.create).toBe(false);

    // 1C. Custom role permission change takes effect on the VERY NEXT request
    const crRes = await app.inject({
      method: "POST",
      url: "/api/custom-roles",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        name: "Temp Auditor",
        baseRole: "user",
        permissions: normalizeRolePermissionsMap({
          accounting: { view: true, create: false, edit: false, delete: false, approve: false },
          branches: { view: true, create: false, edit: false, delete: false, approve: false },
        }),
      },
    });
    expect(crRes.statusCode).toBe(201);
    const customRoleId = crRes.json().role.id as string;

    const assignCrRes = await app.inject({
      method: "PUT",
      url: `/api/users/${userId}/role`,
      headers: adminHeaders,
      payload: { role: "user", customRoleId },
    });
    expect(assignCrRes.statusCode).toBe(200);

    // Immediately allowed to view accounting
    const acctOk = await app.inject({ method: "GET", url: "/api/accounting/accounts", headers: userHeaders });
    expect(acctOk.statusCode).toBe(200);

    // Revoke accounting.view on the custom role -> VERY NEXT request returns 403!
    const revokePermRes = await app.inject({
      method: "PUT",
      url: `/api/custom-roles/${customRoleId}`,
      headers: adminHeaders,
      payload: {
        permissions: normalizeRolePermissionsMap({
          accounting: { view: false, create: false, edit: false, delete: false, approve: false },
          branches: { view: true, create: false, edit: false, delete: false, approve: false },
        }),
      },
    });
    expect(revokePermRes.statusCode).toBe(200);

    const acctDenied = await app.inject({ method: "GET", url: "/api/accounting/accounts", headers: userHeaders });
    expect(acctDenied.statusCode).toBe(403);

    // 1D. Company switch takes effect on the VERY NEXT request
    const comp2Res = await app.inject({
      method: "POST",
      url: "/api/companies",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: { name: "Subsidiary Beta", baseCurrency: "EGP" },
    });
    expect(comp2Res.statusCode).toBe(201);
    const comp2Id = comp2Res.json().company.id as string;

    const switchRes = await app.inject({
      method: "POST",
      url: "/api/auth/switch-company",
      headers: adminHeaders,
      payload: { companyId: comp2Id },
    });
    expect(switchRes.statusCode).toBe(200);
    const adminMeComp2 = await app.inject({ method: "GET", url: "/api/auth/me", headers: adminHeaders });
    expect(adminMeComp2.statusCode).toBe(200);
    expect(adminMeComp2.json().user.activeCompanyId).toBe(comp2Id);

    // 1E. MFA enable flag takes effect on the VERY NEXT request
    await db
      .insert(userMfa)
      .values({ userId, totpSecretEncrypted: "enc:test", isEnabled: true })
      .onConflictDoUpdate({
        target: userMfa.userId,
        set: { isEnabled: true, updatedAt: new Date() },
      });
    const meMfa = await app.inject({ method: "GET", url: "/api/auth/me", headers: userHeaders });
    expect(meMfa.statusCode).toBe(200);
    expect(meMfa.json().user.mfaEnabled).toBe(true);
    // Clean up MFA row before lockout login test
    await db.delete(userMfa).where(eq(userMfa.userId, userId));

    // 1F. User deactivation takes effect on the VERY NEXT request
    await db.update(users).set({ isActive: false }).where(eq(users.id, userId));
    const meDeactivated = await app.inject({ method: "GET", url: "/api/auth/me", headers: userHeaders });
    expect(meDeactivated.statusCode).toBe(200);
    expect(meDeactivated.json().user).toBeNull();
    const brDeactivated = await app.inject({ method: "GET", url: "/api/branches", headers: userHeaders });
    expect(brDeactivated.statusCode).toBe(401);

    // Reactivate, verify session works again, then revoke session -> VERY NEXT request is unauthenticated
    await db.update(users).set({ isActive: true }).where(eq(users.id, userId));
    const meReactivated = await app.inject({ method: "GET", url: "/api/auth/me", headers: userHeaders });
    expect(meReactivated.statusCode).toBe(200);
    expect(meReactivated.json().user?.id).toBe(userId);

    await db.update(userSessions).set({ revokedAt: new Date() }).where(eq(userSessions.userId, userId));
    const meRevoked = await app.inject({ method: "GET", url: "/api/auth/me", headers: userHeaders });
    expect(meRevoked.statusCode).toBe(200);
    expect(meRevoked.json().user).toBeNull();
    const brRevoked = await app.inject({ method: "GET", url: "/api/branches", headers: userHeaders });
    expect(brRevoked.statusCode).toBe(401);

    // 1G. Account lockout takes effect on the very next login attempt
    for (let i = 0; i < 5; i++) {
      const badLogin = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "live-auth@test.local", password: "WrongPassword999!" },
      });
      expect([401, 423, 429]).toContain(badLogin.statusCode);
    }
    const lockedLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "live-auth@test.local", password: "UserPassword123!" },
    });
    expect([423, 429]).toContain(lockedLogin.statusCode);
  });

  it("2. guarantees gapless document numbers under concurrent creates and leaves zero gaps on rollback", async () => {
    const { nextDocNumber } = await import("../../src/db/helpers.ts");

    // 2A. 10 concurrent auto-coded branch creates -> zero duplicates, strictly consecutive BR-0001..BR-0010
    const branchReqs = Array.from({ length: 10 }, (_, idx) =>
      app.inject({
        method: "POST",
        url: "/api/branches",
        headers: { ...adminHeaders, "idempotency-key": randomUUID() },
        payload: { name: `Concurrent Branch ${idx + 1}`, branchType: "retail", location: "Cairo" },
      })
    );
    const branchRes = await Promise.all(branchReqs);
    expect(branchRes.every((r) => r.statusCode === 201)).toBe(true);
    const branchNums = branchRes
      .map((r) => Number.parseInt(String(r.json().branch.code).replace("BR-", ""), 10))
      .sort((a, b) => a - b);
    expect(branchNums).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // 2B. 10 concurrent sales invoices -> zero duplicates, strictly consecutive INV-0001..INV-0010
    const dueDate = new Date(Date.now() + 14 * 86400_000).toISOString();
    const invReqs = Array.from({ length: 10 }, (_, idx) =>
      app.inject({
        method: "POST",
        url: "/api/sales-invoices",
        headers: { ...adminHeaders, "idempotency-key": randomUUID() },
        payload: {
          customerId,
          branchId: hqBranchId,
          status: "Sent",
          dueDate,
          confirmDuplicate: true,
          lines: [{ productId: productId1, description: `Line ${idx + 1}`, quantity: 1, unitPrice: 100 + idx, taxRate: 14 }],
        },
      })
    );
    const invRes = await Promise.all(invReqs);
    expect(invRes.every((r) => r.statusCode === 201)).toBe(true);
    const invNums = invRes
      .map((r) => Number.parseInt(String(r.json().invoice.invoiceNumber).replace("INV-", ""), 10))
      .sort((a, b) => a - b);
    expect(invNums).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // 2C. Rolled-back transaction that allocates INV-0011 leaves ZERO gap -> next real invoice gets INV-0011!
    await expect(
      db.transaction(async (tx) => {
        const allocated = await nextDocNumber(tx, "INV", "INV-", null);
        expect(allocated).toBe("INV-0011");
        throw new Error("Simulated mid-transaction rollback");
      })
    ).rejects.toThrow("Simulated mid-transaction rollback");

    // Also test a failing HTTP invoice create (insufficient stock) leaves ZERO gap
    const failedInv = await app.inject({
      method: "POST",
      url: "/api/sales-invoices",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        customerId,
        branchId: hqBranchId,
        status: "Sent",
        dueDate,
        confirmDuplicate: true,
        lines: [{ productId: productId1, description: "Oversell", quantity: 999999, unitPrice: 100, taxRate: 14 }],
      },
    });
    expect(failedInv.statusCode).toBe(400);

    const nextInv = await app.inject({
      method: "POST",
      url: "/api/sales-invoices",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        customerId,
        branchId: hqBranchId,
        status: "Sent",
        dueDate,
        confirmDuplicate: true,
        lines: [{ productId: productId1, description: "After rollback", quantity: 1, unitPrice: 120, taxRate: 14 }],
      },
    });
    expect(nextInv.statusCode).toBe(201);
    expect(nextInv.json().invoice.invoiceNumber).toBe("INV-0011");
  });

  it("3. satisfies strict deterministic query-count budgets across key read and write endpoints", async () => {
    // Warm up POS terminal & shift for POS checkout budget check
    const termRes = await app.inject({
      method: "POST",
      url: "/api/pos/terminals",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: { branchId: hqBranchId, code: "POS-BUDGET", name: "Budget POS" },
    });
    expect(termRes.statusCode).toBe(201);
    const terminalId = termRes.json().terminal.id as string;

    const shiftRes = await app.inject({
      method: "POST",
      url: "/api/pos/shifts/open",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: { terminalId, openingFloat: 100 },
    });
    expect(shiftRes.statusCode).toBe(201);
    const shiftId = shiftRes.json().shift.id as string;

    // Seed 1 invoice so lists and reports have real rows
    const dueDate = new Date(Date.now() + 7 * 86400_000).toISOString();
    const invCreate = await app.inject({
      method: "POST",
      url: "/api/sales-invoices",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        customerId,
        branchId: hqBranchId,
        status: "Sent",
        dueDate,
        lines: [
          { productId: productId1, description: "Alpha", quantity: 2, unitPrice: 100, taxRate: 14 },
          { productId: productId2, description: "Beta", quantity: 3, unitPrice: 60, taxRate: 14 },
        ],
      },
    });
    expect(invCreate.statusCode).toBe(201);

    const posCheckout = await app.inject({
      method: "POST",
      url: "/api/pos/checkout",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: {
        terminalId,
        shiftId,
        lines: [
          { productId: productId1, quantity: 1, unitPrice: 100, taxRate: 14 },
          { productId: productId2, quantity: 2, unitPrice: 60, taxRate: 14 },
        ],
        tenders: [{ method: "cash", amount: 250.8, tenderedAmount: 300 }],
      },
    });
    expect(posCheckout.statusCode).toBe(201);

    const branchCreate = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: { ...adminHeaders, "idempotency-key": randomUUID() },
      payload: { name: "Budget Branch", branchType: "retail", location: "Giza" },
    });
    expect(branchCreate.statusCode).toBe(201);

    // Measure warm read endpoints
    const [
      meRes,
      branchesRes,
      accountsRes,
      tbRes,
      pnlRes,
      bsRes,
      cfRes,
      reconRes,
      invoicesRes,
      jeRes,
    ] = await Promise.all([
      app.inject({ method: "GET", url: "/api/auth/me", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/branches", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/accounting/accounts", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/accounting/reports/trial-balance", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/accounting/reports/profit-loss", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/accounting/reports/balance-sheet", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/accounting/reports/cash-flow", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/accounting/reports/reconciliation", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/sales-invoices?page=1&pageSize=25", headers: adminHeaders }),
      app.inject({ method: "GET", url: "/api/accounting/journal-entries?page=1&pageSize=50", headers: adminHeaders }),
    ]);

    const budgets: Array<[string, { statusCode: number; headers: Record<string, unknown> }, number]> = [
      ["GET /api/auth/me", meRes, 2],
      ["GET /api/branches", branchesRes, 3],
      ["GET /api/accounting/accounts", accountsRes, 3],
      ["GET /api/accounting/reports/trial-balance", tbRes, 4],
      ["GET /api/accounting/reports/profit-loss", pnlRes, 4],
      ["GET /api/accounting/reports/balance-sheet", bsRes, 4],
      ["GET /api/accounting/reports/cash-flow", cfRes, 7],
      ["GET /api/accounting/reports/reconciliation", reconRes, 24],
      ["GET /api/sales-invoices", invoicesRes, 5],
      ["GET /api/accounting/journal-entries", jeRes, 5],
      ["POST /api/branches", branchCreate, 12],
      ["POST /api/sales-invoices (2 lines)", invCreate, 32],
      ["POST /api/pos/checkout (2 lines)", posCheckout, 35],
    ];

    for (const [label, res, maxQueries] of budgets) {
      expect(res.statusCode, `${label} status`).toBeLessThan(300);
      const qCount = parseQueryCountFromServerTiming(res);
      expect(qCount, `${label} query count (${qCount}) exceeded budget (${maxQueries})`).toBeLessThanOrEqual(maxQueries);
    }

    // Verify ensureAccountingDefaults cache invalidates on COA mutation and resets cleanly
    const { invalidateAccountingDefaultsCache, resetAccountingDefaultsCache } = await import(
      "../../src/services/gl.service.ts"
    );
    invalidateAccountingDefaultsCache();
    const afterInvalidate = await app.inject({
      method: "GET",
      url: "/api/accounting/accounts",
      headers: adminHeaders,
    });
    expect(afterInvalidate.statusCode).toBe(200);
    // Re-seeding is now set-based (<= 8 queries instead of 67!)
    expect(parseQueryCountFromServerTiming(afterInvalidate)).toBeLessThanOrEqual(8);

    // Next call hits warm cache again (<= 3 queries)
    const warmAgain = await app.inject({
      method: "GET",
      url: "/api/accounting/accounts",
      headers: adminHeaders,
    });
    expect(warmAgain.statusCode).toBe(200);
    expect(parseQueryCountFromServerTiming(warmAgain)).toBeLessThanOrEqual(3);

    resetAccountingDefaultsCache();
    // Smoke-check SQL sanity on sequence counter
    const seqCheck = await db.execute<{ next_number: number }>(
      sql`SELECT next_number FROM document_sequences WHERE doc_type = 'INV' AND scope_key = 'company' LIMIT 1`
    );
    expect(Number(seqCheck[0]?.next_number)).toBeGreaterThanOrEqual(2);
  });
});
