import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";
import { and, eq, sql } from "drizzle-orm";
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

const describeWithDb = testDbUrl ? describe : describe.skip;

describeWithDb("Run B1: Backend Idempotency, Normalized Unique Constraints, TRN Warning & Dedupe Tool", () => {
  let app: FastifyInstance;
  let db: AppDatabase;
  let adminHeaders: Record<string, string>;
  let hqBranchId: string;
  let secondBranchId: string;
  let productId: string;
  let customerId: string;
  let cashAccountId: string;
  let revenueAccountId: string;
  let prevIdempRequired: string | undefined;
  let prevInProgressTimeout: string | undefined;

  beforeAll(async () => {
    const { buildApp } = await import("../../src/app.ts");
    const { getDb } = await import("../../src/db/index.ts");
    const { assertTestDatabaseName } = await import("../helpers/db-reset.ts");
    db = getDb();
    await assertTestDatabaseName(db, testDbUrl);
    app = await buildApp({ logger: false, enableRateLimit: false });
    // Register a test-only 500 route to deterministically verify 5xx responses are never cached
    let failOnce = true;
    app.post("/api/_test/flaky-idemp", async (_req, reply) => {
      if (failOnce) {
        failOnce = false;
        return reply.status(500).send({ message: "Simulated transient 500 failure", code: "SIMULATED_500" });
      }
      return reply.status(201).send({ ok: true, createdId: "flaky-ok-1", secret: "must-not-be-stored" });
    });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    const { closeDatabase } = await import("../../src/db/index.ts");
    await closeDatabase();
  });

  beforeEach(async () => {
    prevIdempRequired = process.env.IDEMPOTENCY_REQUIRED;
    prevInProgressTimeout = process.env.IDEMPOTENCY_IN_PROGRESS_TIMEOUT_MS;
    delete process.env.IDEMPOTENCY_REQUIRED;
    delete process.env.IDEMPOTENCY_IN_PROGRESS_TIMEOUT_MS;

    const { resetTestDatabase } = await import("../helpers/db-reset.ts");
    await resetTestDatabase(db);

    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: { name: "B1 Admin", email: "b1-admin@test.local", password: "StrongPassword123!" },
    });
    expect(signup.statusCode).toBe(201);
    adminHeaders = authHeaders(signup);

    const branchesRes = await app.inject({ method: "GET", url: "/api/branches", headers: adminHeaders });
    hqBranchId = branchesRes.json().branches[0].id;

    const b2 = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: { ...adminHeaders, "idempotency-key": `setup-b2-${randomUUID()}` },
      payload: { name: "Alexandria Store", branchType: "retail", location: "Alex" },
    });
    expect(b2.statusCode).toBe(201);
    secondBranchId = b2.json().branch.id;

    const prod = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: { ...adminHeaders, "idempotency-key": `setup-prod-${randomUUID()}` },
      payload: {
        sku: "B1-ITEM-01",
        barcode: "6220000111222",
        name: "Idempotent Widget",
        costPrice: 50,
        sellingPrice: 100,
        initialStock: [{ branchId: hqBranchId, quantity: 200, unitCost: 50 }],
      },
    });
    expect(prod.statusCode).toBe(201);
    productId = prod.json().product.id;

    const cust = await app.inject({
      method: "POST",
      url: "/api/customers",
      headers: { ...adminHeaders, "idempotency-key": `setup-cust-${randomUUID()}` },
      payload: { name: "Nile Trading", taxNumber: "100-200-300" },
    });
    expect(cust.statusCode).toBe(201);
    customerId = cust.json().customer.id;

    const coaRes = await app.inject({ method: "GET", url: "/api/accounting/accounts", headers: adminHeaders });
    const accounts = coaRes.json().accounts as Array<{ id: string; code: string }>;
    cashAccountId = accounts.find((a) => a.code === "1000")!.id;
    revenueAccountId = accounts.find((a) => a.code === "4000")!.id;
  });

  afterEach(() => {
    if (prevIdempRequired === undefined) delete process.env.IDEMPOTENCY_REQUIRED;
    else process.env.IDEMPOTENCY_REQUIRED = prevIdempRequired;
    if (prevInProgressTimeout === undefined) delete process.env.IDEMPOTENCY_IN_PROGRESS_TIMEOUT_MS;
    else process.env.IDEMPOTENCY_IN_PROGRESS_TIMEOUT_MS = prevInProgressTimeout;
  });

  it("1. serializes 10 concurrent identical POST requests on branches, products, invoices, payments, POS checkout, journals, and transfers to exactly ONE record each", async () => {
    const {
      branches,
      journalEntries,
      posShifts,
      products,
      receivedPayments,
      salesInvoices,
      stockTransfers,
    } = await import("../../drizzle/schema.ts");

    // 1A. 10 concurrent POST /api/branches
    const branchKey = `br-${randomUUID()}`;
    const branchResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/api/branches",
          headers: { ...adminHeaders, "idempotency-key": branchKey },
          payload: { name: "New Cairo Hub", location: "5th Settlement", branchType: "retail" },
        })
      )
    );
    expect(branchResponses.every((r) => r.statusCode === 201)).toBe(true);
    const branchIds = new Set(branchResponses.map((r) => r.json().branch.id));
    expect(branchIds.size).toBe(1);
    const matchingBranches = await db
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.name, "New Cairo Hub"));
    expect(matchingBranches).toHaveLength(1);

    // 1B. 10 concurrent POST /api/products
    const prodKey = `prod-${randomUUID()}`;
    const prodResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/api/products",
          headers: { ...adminHeaders, "idempotency-key": prodKey },
          payload: { sku: "CONC-SKU-99", barcode: "6229999888777", name: "Concurrent Product", sellingPrice: 25 },
        })
      )
    );
    expect(prodResponses.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(prodResponses.map((r) => r.json().product.id)).size).toBe(1);
    const matchingProds = await db.select({ id: products.id }).from(products).where(eq(products.sku, "CONC-SKU-99"));
    expect(matchingProds).toHaveLength(1);

    // 1C. 10 concurrent POST /api/sales-invoices
    const invKey = `inv-${randomUUID()}`;
    const invPayload = {
      customerId,
      branchId: hqBranchId,
      dueDate: new Date(Date.now() + 7 * 86400_000).toISOString(),
      lines: [{ productId, description: "Widget", quantity: 2, unitPrice: 100, taxRate: 14 }],
    };
    const invResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/api/sales-invoices",
          headers: { ...adminHeaders, "idempotency-key": invKey },
          payload: invPayload,
        })
      )
    );
    expect(invResponses.every((r) => r.statusCode === 201)).toBe(true);
    const createdInvId = invResponses[0]!.json().invoice.id as string;
    expect(new Set(invResponses.map((r) => r.json().invoice.id)).size).toBe(1);
    const invRows = await db.select({ id: salesInvoices.id }).from(salesInvoices);
    expect(invRows).toHaveLength(1);

    // 1D. 10 concurrent POST /api/received-payments
    const payKey = `pay-${randomUUID()}`;
    const payPayload = {
      customerId,
      branchId: hqBranchId,
      amount: 228,
      paymentMethod: "Cash",
      allocations: [{ invoiceId: createdInvId, amount: 228 }],
    };
    const payResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/api/received-payments",
          headers: { ...adminHeaders, "idempotency-key": payKey },
          payload: payPayload,
        })
      )
    );
    expect(payResponses.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(payResponses.map((r) => r.json().payment.id)).size).toBe(1);
    const payRows = await db.select({ id: receivedPayments.id }).from(receivedPayments);
    expect(payRows).toHaveLength(1);

    // 1E. 10 concurrent POST /api/pos/checkout
    const termRes = await app.inject({
      method: "POST",
      url: "/api/pos/terminals",
      headers: { ...adminHeaders, "idempotency-key": `term-${randomUUID()}` },
      payload: { branchId: hqBranchId, code: "POS-B1", name: "Register B1" },
    });
    expect(termRes.statusCode).toBe(201);
    const terminalId = termRes.json().terminal.id as string;

    const shiftRes = await app.inject({
      method: "POST",
      url: "/api/pos/shifts/open",
      headers: { ...adminHeaders, "idempotency-key": `shift-${randomUUID()}` },
      payload: { terminalId, openingFloat: 500 },
    });
    expect(shiftRes.statusCode).toBe(201);
    const shiftId = shiftRes.json().shift.id as string;
    expect((await db.select({ id: posShifts.id }).from(posShifts)).length).toBe(1);

    const posKey = `pos-${randomUUID()}`;
    const posPayload = {
      terminalId,
      shiftId,
      lines: [{ productId, quantity: 1, unitPrice: 100, taxRate: 0 }],
      tenders: [{ method: "cash", amount: 100 }],
    };
    const posResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/api/pos/checkout",
          headers: { ...adminHeaders, "idempotency-key": posKey },
          payload: posPayload,
        })
      )
    );
    expect(posResponses.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(posResponses.map((r) => r.json().receipt.invoiceId)).size).toBe(1);
    // Total invoices should be 2 (1 B2B invoice + 1 POS checkout)
    expect((await db.select({ id: salesInvoices.id }).from(salesInvoices)).length).toBe(2);

    // 1F. 10 concurrent POST /api/accounting/journal-entries
    const jeKey = `je-${randomUUID()}`;
    const jePayload = {
      entryDate: new Date().toISOString().slice(0, 10),
      memo: "Concurrent manual JE",
      lines: [
        { accountId: cashAccountId, debit: 500, credit: 0 },
        { accountId: revenueAccountId, debit: 0, credit: 500 },
      ],
    };
    const jeResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/api/accounting/journal-entries",
          headers: { ...adminHeaders, "idempotency-key": jeKey },
          payload: jePayload,
        })
      )
    );
    expect(jeResponses.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(jeResponses.map((r) => r.json().entry.id)).size).toBe(1);
    const manualJes = await db
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(eq(journalEntries.memo, "Concurrent manual JE"));
    expect(manualJes).toHaveLength(1);

    // 1G. 10 concurrent POST /api/transfers
    const trfKey = `trf-${randomUUID()}`;
    const trfPayload = {
      fromBranchId: hqBranchId,
      toBranchId: secondBranchId,
      status: "Draft",
      lines: [{ productId, quantity: 5 }],
    };
    const trfResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: "POST",
          url: "/api/transfers",
          headers: { ...adminHeaders, "idempotency-key": trfKey },
          payload: trfPayload,
        })
      )
    );
    expect(trfResponses.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(trfResponses.map((r) => r.json().transfer.id)).size).toBe(1);
    expect((await db.select({ id: stockTransfers.id }).from(stockTransfers)).length).toBe(1);
  });

  it("2. enforces 422 payload mismatch, does not cache 5xx, scrubs secrets, recovers stale in_progress, and respects IDEMPOTENCY_REQUIRED", async () => {
    const { idempotencyKeys } = await import("../../drizzle/schema.ts");

    // 2A. 422 mismatch when same key is reused with different payload
    const key1 = `mismatch-${randomUUID()}`;
    const first = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: { ...adminHeaders, "idempotency-key": key1 },
      payload: { name: "Maadi Store", location: "Maadi" },
    });
    expect(first.statusCode).toBe(201);

    const mismatch = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: { ...adminHeaders, "idempotency-key": key1 },
      payload: { name: "Zamalek Store", location: "Zamalek" },
    });
    expect(mismatch.statusCode).toBe(422);
    expect(mismatch.json().code).toBe("IDEMPOTENCY_KEY_REUSE_MISMATCH");
    expect(mismatch.json().details.messageAr).toBeTruthy();

    // Verify 24-hour expiry was set on stored key
    const [stored] = await db
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.key, key1))
      .limit(1);
    expect(stored).toBeDefined();
    expect(stored!.state).toBe("completed");
    const ttlHours = (stored!.expiresAt!.getTime() - stored!.createdAt.getTime()) / 3_600_000;
    expect(ttlHours).toBeGreaterThan(23.5);
    expect(ttlHours).toBeLessThan(24.5);

    // 2B. 5xx failure is NOT cached; retry with the same key succeeds & scrubs secret fields
    const flakyKey = `flaky-${randomUUID()}`;
    const failRes = await app.inject({
      method: "POST",
      url: "/api/_test/flaky-idemp",
      headers: { ...adminHeaders, "idempotency-key": flakyKey },
      payload: { step: 1 },
    });
    expect(failRes.statusCode).toBe(500);
    const afterFailRows = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, flakyKey));
    expect(afterFailRows).toHaveLength(0);

    const retryOk = await app.inject({
      method: "POST",
      url: "/api/_test/flaky-idemp",
      headers: { ...adminHeaders, "idempotency-key": flakyKey },
      payload: { step: 1 },
    });
    expect(retryOk.statusCode).toBe(201);
    const [storedFlaky] = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, flakyKey)).limit(1);
    expect(storedFlaky!.state).toBe("completed");
    expect(JSON.stringify(storedFlaky!.responseBody)).not.toContain("must-not-be-stored");

    // 2C. Stale in_progress record is recovered cleanly after lockedUntil elapses
    const { computeIdempotencyRequestHash } = await import("../../src/middleware/idempotency.ts");
    const meRes = await app.inject({ method: "GET", url: "/api/auth/me", headers: adminHeaders });
    const me = meRes.json().user as { id: string; activeCompanyId: string };
    const staleKey = `stale-${randomUUID()}`;
    const stalePayload = { name: "Heliopolis Branch", location: "Heliopolis" };
    const reqHash = computeIdempotencyRequestHash({
      method: "POST",
      path: "/api/branches",
      query: {},
      body: stalePayload,
    });
    await db.insert(idempotencyKeys).values({
      companyId: me.activeCompanyId,
      userId: me.id,
      key: staleKey,
      method: "POST",
      path: "/api/branches",
      requestHash: reqHash,
      state: "in_progress",
      statusCode: null,
      responseBody: null,
      lockedUntil: new Date(Date.now() - 5_000), // already expired lock!
      expiresAt: new Date(Date.now() + 24 * 3600_000),
    });

    const recoveredRes = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: { ...adminHeaders, "idempotency-key": staleKey },
      payload: stalePayload,
    });
    expect(recoveredRes.statusCode).toBe(201);
    const replayedRes = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: { ...adminHeaders, "idempotency-key": staleKey },
      payload: stalePayload,
    });
    expect(replayedRes.statusCode).toBe(201);
    expect(replayedRes.headers["idempotency-replayed"]).toBe("true");
    expect(replayedRes.json().branch.id).toBe(recoveredRes.json().branch.id);

    // 2D. IDEMPOTENCY_REQUIRED=true enforces key on create/financial POSTs, excludes dryRun previews & auth
    process.env.IDEMPOTENCY_REQUIRED = "true";
    const missingKeyBranch = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: adminHeaders,
      payload: { name: "Should Fail Without Key", location: "Cairo" },
    });
    expect(missingKeyBranch.statusCode).toBe(400);
    expect(missingKeyBranch.json().code).toBe("IDEMPOTENCY_KEY_REQUIRED");

    // dryRun=true import preview still allowed without Idempotency-Key
    const dryRunRes = await app.inject({
      method: "POST",
      url: "/api/imports/customers",
      headers: adminHeaders,
      payload: { dryRun: true, csv: "code,name\nCUS-DRY-1,Dry Customer\n" },
    });
    expect(dryRunRes.statusCode).toBe(200);

    // dryRun=false import commit requires Idempotency-Key
    const commitNoKey = await app.inject({
      method: "POST",
      url: "/api/imports/customers",
      headers: adminHeaders,
      payload: { dryRun: false, csv: "code,name\nCUS-DRY-1,Dry Customer\n" },
    });
    expect(commitNoKey.statusCode).toBe(400);
    expect(commitNoKey.json().code).toBe("IDEMPOTENCY_KEY_REQUIRED");
  });

  it("3. enforces normalized natural-key unique constraints with EN/AR 409 errors and soft DUPLICATE_TAX_NUMBER_WARNING with confirmDuplicate override", async () => {
    const withKey = () => ({ ...adminHeaders, "idempotency-key": `t3-${randomUUID()}` });
    // 3A. Branch name normalized case/whitespace uniqueness -> 409 DUPLICATE_BRANCH_NAME
    const dupBranchName = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: withKey(),
      payload: { name: "  alexandria store  ", location: "Alex 2" },
    });
    expect(dupBranchName.statusCode).toBe(409);
    expect(dupBranchName.json().code).toBe("DUPLICATE_BRANCH_NAME");
    expect(dupBranchName.json().details.messageAr).toBeTruthy();

    // 3B. Product normalized SKU and non-empty barcode uniqueness -> 409
    const dupSku = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: withKey(),
      payload: { sku: "  b1-item-01 ", name: "Another Name" },
    });
    expect(dupSku.statusCode).toBe(409);

    const dupBarcode = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: withKey(),
      payload: { sku: "B1-ITEM-02", barcode: " 6220000111222 ", name: "Dup Barcode Product" },
    });
    expect(dupBarcode.statusCode).toBe(409);
    expect(dupBarcode.json().code).toBe("DUPLICATE_PRODUCT_BARCODE");
    expect(dupBarcode.json().details.messageAr).toBeTruthy();

    // Multiple products with empty/null barcode are allowed
    const emptyBc1 = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: withKey(),
      payload: { sku: "B1-NOBC-1", barcode: null, name: "No Barcode 1" },
    });
    const emptyBc2 = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: withKey(),
      payload: { sku: "B1-NOBC-2", barcode: "", name: "No Barcode 2" },
    });
    expect(emptyBc1.statusCode).toBe(201);
    expect(emptyBc2.statusCode).toBe(201);

    // 3C. Customer TRN soft warning -> 409 DUPLICATE_TAX_NUMBER_WARNING, overridable with confirmDuplicate=true
    const dupCustTax = await app.inject({
      method: "POST",
      url: "/api/customers",
      headers: withKey(),
      payload: { name: "Nile Trading Branch 2", taxNumber: " 100-200-300 " },
    });
    expect(dupCustTax.statusCode).toBe(409);
    expect(dupCustTax.json().code).toBe("DUPLICATE_TAX_NUMBER_WARNING");
    expect(dupCustTax.json().details.canOverride).toBe(true);
    expect(dupCustTax.json().details.messageAr).toBeTruthy();

    const overrideCust = await app.inject({
      method: "POST",
      url: "/api/customers",
      headers: withKey(),
      payload: { name: "Nile Trading Branch 2", taxNumber: "100-200-300", confirmDuplicate: true },
    });
    expect(overrideCust.statusCode).toBe(201);

    // 3D. Vendor TRN soft warning -> 409 DUPLICATE_TAX_NUMBER_WARNING, overridable with confirmDuplicate=true
    const v1 = await app.inject({
      method: "POST",
      url: "/api/vendors",
      headers: withKey(),
      payload: { name: "Delta Supply", taxNumber: "999-888-777" },
    });
    expect(v1.statusCode).toBe(201);

    const dupVendTax = await app.inject({
      method: "POST",
      url: "/api/vendors",
      headers: withKey(),
      payload: { name: "Delta Supply Division 2", taxNumber: "999-888-777" },
    });
    expect(dupVendTax.statusCode).toBe(409);
    expect(dupVendTax.json().code).toBe("DUPLICATE_TAX_NUMBER_WARNING");

    const overrideVend = await app.inject({
      method: "POST",
      url: "/api/vendors",
      headers: withKey(),
      payload: { name: "Delta Supply Division 2", taxNumber: "999-888-777", confirmDuplicate: true },
    });
    expect(overrideVend.statusCode).toBe(201);

    // 3E. Cost center & POS terminal normalized name uniqueness
    const cc1 = await app.inject({
      method: "POST",
      url: "/api/accounting/cost-centers",
      headers: withKey(),
      payload: { code: "CC-01", name: "Operations" },
    });
    expect(cc1.statusCode).toBe(201);
    const ccDup = await app.inject({
      method: "POST",
      url: "/api/accounting/cost-centers",
      headers: withKey(),
      payload: { code: "CC-02", name: " operations " },
    });
    expect(ccDup.statusCode).toBe(409);
    expect(ccDup.json().code).toBe("DUPLICATE_COST_CENTER_NAME");
  });

  it("4. scripts/deduplicate-records.mjs keeps oldest, deletes only zero-history duplicates, refuses referenced rows & prod without backup flag, and preserves audit hash chain", async () => {
    const dedupeUrl = pathToFileURL(path.resolve(__dirname, "../../../scripts/deduplicate-records.mjs")).href;
    const { runDeduplicate } = (await import(dedupeUrl)) as {
      runDeduplicate: (opts: Record<string, unknown>) => Promise<{
        clean: boolean;
        duplicateGroupCount: number;
        deleted: Array<{ id: string; code: string | null }>;
        refused: Array<{ id: string; blockers: Array<{ table: string }> }>;
      }>;
    };

    // Refuses --apply on remote/production URL without --i-have-a-backup
    await expect(
      runDeduplicate({
        databaseUrl: "postgresql://erp:pw@prod-db.example.com:5432/erp",
        apply: true,
        iHaveABackup: false,
      })
    ).rejects.toThrow(/--i-have-a-backup/);

    // Simulate legacy pre-0014 duplicates by temporarily dropping branches_company_name_norm_uq
    const { branches, branchProducts, DEFAULT_COMPANY_ID } = await import("../../drizzle/schema.ts");
    await db.execute(sql`DROP INDEX IF EXISTS "branches_company_name_norm_uq"`);
    try {
      const t1 = new Date("2026-01-01T10:00:00Z");
      const t2 = new Date("2026-01-01T10:00:02Z");
      const t3 = new Date("2026-01-01T10:00:04Z");

      const [oldest] = await db
        .insert(branches)
        .values({ companyId: DEFAULT_COMPANY_ID, code: "DUP-OLD", name: "التجمع", createdAt: t1 })
        .returning();
      const [unusedDup] = await db
        .insert(branches)
        .values({ companyId: DEFAULT_COMPANY_ID, code: "DUP-UNUSED", name: " التجمع ", createdAt: t2 })
        .returning();
      const [referencedDup] = await db
        .insert(branches)
        .values({ companyId: DEFAULT_COMPANY_ID, code: "DUP-USED", name: "التجمع", createdAt: t3 })
        .returning();

      // Give referencedDup real inventory history so dedupe MUST refuse to delete it
      await db.insert(branchProducts).values({
        companyId: DEFAULT_COMPANY_ID,
        branchId: referencedDup!.id,
        productId,
        qtyOnHand: "10",
        avgCost: "50",
      });

      // Dry-run finds the group and deletes nothing
      const dryReport = await runDeduplicate({ databaseUrl: testDbUrl, apply: false });
      expect(dryReport.clean).toBe(false);
      expect(dryReport.duplicateGroupCount).toBe(1);
      expect(dryReport.deleted).toHaveLength(0);

      // Apply deletes ONLY unusedDup, keeps oldest, and refuses referencedDup
      const applyReport = await runDeduplicate({ databaseUrl: testDbUrl, apply: true });
      expect(applyReport.deleted.map((d) => d.id)).toEqual([unusedDup!.id]);
      expect(applyReport.refused.map((r) => r.id)).toEqual([referencedDup!.id]);

      const remaining = await db
        .select({ id: branches.id })
        .from(branches)
        .where(and(eq(branches.companyId, DEFAULT_COMPANY_ID), sql`lower(btrim(${branches.name})) = 'التجمع'`));
      expect(remaining.map((r) => r.id).sort()).toEqual([oldest!.id, referencedDup!.id].sort());

      // Audit hash chain remains 100% valid after dedupe logged ops.duplicate_removed
      const verify = await app.inject({ method: "GET", url: "/api/audit-logs/verify", headers: adminHeaders });
      expect(verify.statusCode).toBe(200);
      expect(verify.json().valid).toBe(true);

      // Clean up test rows before restoring the unique index
      await db.delete(branchProducts).where(eq(branchProducts.branchId, referencedDup!.id));
      await db.delete(branches).where(eq(branches.id, referencedDup!.id));
    } finally {
      await db.execute(
        sql`CREATE UNIQUE INDEX IF NOT EXISTS "branches_company_name_norm_uq" ON "branches" USING btree ("company_id", lower(btrim("name")))`
      );
    }
  }, 30_000);

  it("5. admin can delete an unused branch that has audit_logs entries without modifying any audit row or breaking the hash chain", async () => {
    const { auditLogs, branches } = await import("../../drizzle/schema.ts");

    // Create a brand-new branch (writes branch.created to audit_logs with branch_id = created.id)
    const createRes = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: { ...adminHeaders, "idempotency-key": `t5-ephemeral-${randomUUID()}` },
      payload: { name: "Ephemeral Branch", branchType: "retail" },
    });
    expect(createRes.statusCode).toBe(201);
    const createdBranchId = createRes.json().branch.id as string;

    const [auditBefore] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, createdBranchId), eq(auditLogs.action, "branch.created")))
      .limit(1);
    expect(auditBefore).toBeDefined();
    expect(auditBefore!.branchId).toBe(createdBranchId);

    // Delete the unused branch via API
    const deleteRes = await app.inject({
      method: "DELETE",
      url: `/api/branches/${createdBranchId}`,
      headers: adminHeaders,
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json().ok).toBe(true);

    // Branch row is gone
    const remainingBranch = await db.select({ id: branches.id }).from(branches).where(eq(branches.id, createdBranchId));
    expect(remainingBranch).toHaveLength(0);

    // Original branch.created audit row is 100% untouched (branchId & entryHash unchanged)
    const [auditAfter] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.id, auditBefore!.id))
      .limit(1);
    expect(auditAfter).toBeDefined();
    expect(auditAfter!.branchId).toBe(createdBranchId);
    expect(auditAfter!.entryHash).toBe(auditBefore!.entryHash);

    // Audit hash chain verification passes cleanly
    const verifyRes = await app.inject({
      method: "GET",
      url: "/api/audit-logs/verify",
      headers: adminHeaders,
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().valid).toBe(true);
  });

  it("6. lost-response proof: commits invoice & payment + completed idempotency_keys in the SAME transaction so dropped HTTP responses replay identically with 1 document each", async () => {
    const { buildApp } = await import("../../src/app.ts");
    const { idempotencyKeys, receivedPayments, salesInvoices } = await import("../../drizzle/schema.ts");

    const liveApp = await buildApp({ logger: false, enableRateLimit: false });
    const dropOnceKeys = new Set<string>();
    const txCompletionObserved = new Map<string, boolean>();

    // Simulate a sudden network disconnect right as the server tries to send the HTTP response
    // AFTER the handler's PostgreSQL transaction has already committed.
    liveApp.addHook("onSend", async (req, reply, payload) => {
      const key = String(req.headers["idempotency-key"] ?? "");
      if (key && dropOnceKeys.has(key)) {
        dropOnceKeys.delete(key);
        txCompletionObserved.set(key, req.idempotencyCompletedInTx === true);
        reply.raw.destroy(new Error("Simulated dropped socket after DB commit"));
        return payload;
      }
      return payload;
    });

    const baseUrl = await liveApp.listen({ host: "127.0.0.1", port: 0 });
    try {
      // 6A. Lost response on POST /api/sales-invoices
      const invKey = `lost-inv-${randomUUID()}`;
      dropOnceKeys.add(invKey);
      const invPayload = {
        customerId,
        branchId: hqBranchId,
        dueDate: new Date(Date.now() + 7 * 86400_000).toISOString(),
        lines: [{ productId, description: "Lost-Response Widget", quantity: 3, unitPrice: 100, taxRate: 14 }],
      };

      await expect(
        fetch(`${baseUrl}/api/sales-invoices`, {
          method: "POST",
          headers: { ...adminHeaders, "content-type": "application/json", "idempotency-key": invKey },
          body: JSON.stringify(invPayload),
        })
      ).rejects.toThrow();

      // Prove the idempotency row was ALREADY marked 'completed' inside the SAME DB transaction
      // BEFORE onSend dropped the socket — never left stuck in 'in_progress'
      expect(txCompletionObserved.get(invKey)).toBe(true);
      const [invIdempRow] = await db
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, invKey))
        .limit(1);
      expect(invIdempRow).toBeDefined();
      expect(invIdempRow!.state).toBe("completed");
      expect(invIdempRow!.statusCode).toBe(201);

      const invRowsAfterDrop = await db.select().from(salesInvoices);
      expect(invRowsAfterDrop).toHaveLength(1);
      const committedInvoiceId = invRowsAfterDrop[0]!.id;
      const committedInvoiceNumber = invRowsAfterDrop[0]!.invoiceNumber;

      // Client retries with the exact same Idempotency-Key -> gets exact original 201 response
      const invRetry = await fetch(`${baseUrl}/api/sales-invoices`, {
        method: "POST",
        headers: { ...adminHeaders, "content-type": "application/json", "idempotency-key": invKey },
        body: JSON.stringify(invPayload),
      });
      expect(invRetry.status).toBe(201);
      expect(invRetry.headers.get("idempotency-replayed")).toBe("true");
      const invRetryJson = (await invRetry.json()) as { invoice: { id: string; invoiceNumber: string } };
      expect(invRetryJson.invoice.id).toBe(committedInvoiceId);
      expect(invRetryJson.invoice.invoiceNumber).toBe(committedInvoiceNumber);
      expect((await db.select({ id: salesInvoices.id }).from(salesInvoices)).length).toBe(1);

      // 6B. Lost response on POST /api/received-payments
      const payKey = `lost-pay-${randomUUID()}`;
      dropOnceKeys.add(payKey);
      const payPayload = {
        customerId,
        branchId: hqBranchId,
        amount: 342,
        paymentMethod: "Cash",
        allocations: [{ invoiceId: committedInvoiceId, amount: 342 }],
      };

      await expect(
        fetch(`${baseUrl}/api/received-payments`, {
          method: "POST",
          headers: { ...adminHeaders, "content-type": "application/json", "idempotency-key": payKey },
          body: JSON.stringify(payPayload),
        })
      ).rejects.toThrow();

      expect(txCompletionObserved.get(payKey)).toBe(true);
      const [payIdempRow] = await db
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, payKey))
        .limit(1);
      expect(payIdempRow).toBeDefined();
      expect(payIdempRow!.state).toBe("completed");
      expect(payIdempRow!.statusCode).toBe(201);

      const payRowsAfterDrop = await db.select().from(receivedPayments);
      expect(payRowsAfterDrop).toHaveLength(1);
      const committedPaymentId = payRowsAfterDrop[0]!.id;
      const committedPaymentNumber = payRowsAfterDrop[0]!.paymentNumber;

      // Retry with same Idempotency-Key -> gets exact original 201 payment response, still 1 payment
      const payRetry = await fetch(`${baseUrl}/api/received-payments`, {
        method: "POST",
        headers: { ...adminHeaders, "content-type": "application/json", "idempotency-key": payKey },
        body: JSON.stringify(payPayload),
      });
      expect(payRetry.status).toBe(201);
      expect(payRetry.headers.get("idempotency-replayed")).toBe("true");
      const payRetryJson = (await payRetry.json()) as { payment: { id: string; paymentNumber: string } };
      expect(payRetryJson.payment.id).toBe(committedPaymentId);
      expect(payRetryJson.payment.paymentNumber).toBe(committedPaymentNumber);
      expect((await db.select({ id: receivedPayments.id }).from(receivedPayments)).length).toBe(1);
    } finally {
      await liveApp.close();
    }
  });

  it("7. POS offline sync nested savepoints and HTTP Idempotency-Key work together without conflict (same key, different HTTP keys, and mixed valid/invalid batch)", async () => {
    const { salesInvoices } = await import("../../drizzle/schema.ts");

    const termRes = await app.inject({
      method: "POST",
      url: "/api/pos/terminals",
      headers: { ...adminHeaders, "idempotency-key": `term-${randomUUID()}` },
      payload: { branchId: hqBranchId, code: "POS-SYNC-1", name: "Sync Register 1" },
    });
    expect(termRes.statusCode).toBe(201);
    const terminalId = termRes.json().terminal.id as string;

    const shiftRes = await app.inject({
      method: "POST",
      url: "/api/pos/shifts/open",
      headers: { ...adminHeaders, "idempotency-key": `shift-${randomUUID()}` },
      payload: { terminalId, openingFloat: 200 },
    });
    expect(shiftRes.statusCode).toBe(201);
    const shiftId = shiftRes.json().shift.id as string;

    const offlineTxId = `offline-${randomUUID()}`;
    const syncPayload = {
      terminalId,
      sales: [
        {
          terminalId,
          shiftId,
          offlineClientTxId: offlineTxId,
          offlineCreatedAt: new Date().toISOString(),
          lines: [{ productId, quantity: 1, unitPrice: 100, taxRate: 0 }],
          tenders: [{ method: "cash", amount: 100 }],
        },
        // Second item intentionally references a non-existent terminal so its inner savepoint rolls back
        // without aborting item 1 or the enclosing idempotency transaction
        {
          terminalId: randomUUID(),
          shiftId,
          offlineClientTxId: `offline-bad-${randomUUID()}`,
          offlineCreatedAt: new Date().toISOString(),
          lines: [{ productId, quantity: 1, unitPrice: 50, taxRate: 0 }],
          tenders: [{ method: "cash", amount: 50 }],
        },
      ],
    };

    const syncHttpKey1 = `pos-sync-${randomUUID()}`;
    const firstSync = await app.inject({
      method: "POST",
      url: "/api/pos/sync",
      headers: { ...adminHeaders, "idempotency-key": syncHttpKey1 },
      payload: syncPayload,
    });
    expect(firstSync.statusCode).toBe(200);
    const firstResults = firstSync.json().results as Array<{ clientTxId: string; status: string; receipt?: { invoiceId: string } }>;
    expect(firstResults).toHaveLength(2);
    expect(firstResults[0]!.status).toBe("synced");
    expect(firstResults[1]!.status).toBe("failed");
    const syncedInvoiceId = firstResults[0]!.receipt!.invoiceId;
    expect((await db.select({ id: salesInvoices.id }).from(salesInvoices)).length).toBe(1);

    // Sync again with SAME HTTP Idempotency-Key -> replayed at HTTP middleware layer, still 1 sale
    const replaySameKey = await app.inject({
      method: "POST",
      url: "/api/pos/sync",
      headers: { ...adminHeaders, "idempotency-key": syncHttpKey1 },
      payload: syncPayload,
    });
    expect(replaySameKey.statusCode).toBe(200);
    expect(replaySameKey.headers["idempotency-replayed"]).toBe("true");
    expect(replaySameKey.json().results[0].receipt.invoiceId).toBe(syncedInvoiceId);
    expect((await db.select({ id: salesInvoices.id }).from(salesInvoices)).length).toBe(1);

    // Sync the same offline sale again with a DIFFERENT HTTP Idempotency-Key -> deduplicated by offlineClientTxId, still 1 sale
    const syncDifferentKey = await app.inject({
      method: "POST",
      url: "/api/pos/sync",
      headers: { ...adminHeaders, "idempotency-key": `pos-sync-${randomUUID()}` },
      payload: { terminalId, sales: [syncPayload.sales[0]] },
    });
    expect(syncDifferentKey.statusCode).toBe(200);
    expect(syncDifferentKey.headers["idempotency-replayed"]).toBeUndefined();
    expect(syncDifferentKey.json().results[0].status).toBe("deduplicated");
    expect(syncDifferentKey.json().results[0].receipt.invoiceId).toBe(syncedInvoiceId);
    expect((await db.select({ id: salesInvoices.id }).from(salesInvoices)).length).toBe(1);
  });

  it("8. enforces IDEMPOTENCY_REQUIRED ON by default across every category (financial post, auto-coded create, dryRun=false vs dryRun=true import) with EN/AR 400 IDEMPOTENCY_KEY_REQUIRED", async () => {
    // Explicitly unset env var to prove the CODE default is ON (true)
    delete process.env.IDEMPOTENCY_REQUIRED;

    const assertMissingKeyRejected = (res: { statusCode: number; json: () => Record<string, unknown> }) => {
      expect(res.statusCode).toBe(400);
      const body = res.json() as { code?: string; details?: { messageEn?: string; messageAr?: string } };
      expect(body.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
      expect(body.details?.messageEn).toContain("Idempotency-Key");
      expect(body.details?.messageAr).toBeTruthy();
    };

    // Category A: Financial posts
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/sales-invoices",
        headers: adminHeaders,
        payload: {
          customerId,
          branchId: hqBranchId,
          dueDate: new Date(Date.now() + 7 * 86400_000).toISOString(),
          lines: [{ productId, description: "No Key", quantity: 1, unitPrice: 100, taxRate: 14 }],
        },
      })
    );
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/received-payments",
        headers: adminHeaders,
        payload: { customerId, branchId: hqBranchId, amount: 100, paymentMethod: "Cash", allocations: [] },
      })
    );
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/accounting/journal-entries",
        headers: adminHeaders,
        payload: {
          entryDate: new Date().toISOString().slice(0, 10),
          memo: "Missing key JE",
          lines: [
            { accountId: cashAccountId, debit: 10, credit: 0 },
            { accountId: revenueAccountId, debit: 0, credit: 10 },
          ],
        },
      })
    );
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/pos/checkout",
        headers: adminHeaders,
        payload: {
          terminalId: randomUUID(),
          shiftId: randomUUID(),
          lines: [{ productId, quantity: 1, unitPrice: 100, taxRate: 0 }],
          tenders: [{ method: "cash", amount: 100 }],
        },
      })
    );

    // Category B: Auto-coded creates
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/branches",
        headers: adminHeaders,
        payload: { name: "No Key Branch", branchType: "retail" },
      })
    );
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/customers",
        headers: adminHeaders,
        payload: { name: "No Key Customer" },
      })
    );
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/vendors",
        headers: adminHeaders,
        payload: { name: "No Key Vendor" },
      })
    );
    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/products",
        headers: adminHeaders,
        payload: { sku: "NO-KEY-SKU", name: "No Key Product", sellingPrice: 10 },
      })
    );

    // Category C: Imports — dryRun=true allowed without key, dryRun=false rejected without key
    const custDryRun = await app.inject({
      method: "POST",
      url: "/api/imports/customers",
      headers: adminHeaders,
      payload: { dryRun: true, csv: "code,name\nCUS-CAT-1,Category Dry Customer\n" },
    });
    expect(custDryRun.statusCode).toBe(200);

    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/imports/customers",
        headers: adminHeaders,
        payload: { dryRun: false, csv: "code,name\nCUS-CAT-1,Category Dry Customer\n" },
      })
    );

    const obDryRun = await app.inject({
      method: "POST",
      url: "/api/imports/opening-balances",
      headers: adminHeaders,
      payload: {
        dryRun: true,
        cutoverDate: new Date().toISOString().slice(0, 10),
        trialBalanceCsv: "account_code,debit,credit,memo\n1000,100,0,OB\n3000,0,100,OB\n",
      },
    });
    expect(obDryRun.statusCode).toBe(200);

    assertMissingKeyRejected(
      await app.inject({
        method: "POST",
        url: "/api/imports/opening-balances",
        headers: adminHeaders,
        payload: {
          dryRun: false,
          cutoverDate: new Date().toISOString().slice(0, 10),
          trialBalanceCsv: "account_code,debit,credit,memo\n1000,100,0,OB\n3000,0,100,OB\n",
        },
      })
    );
  });

  it("9. detects cross-refresh POSSIBLE_DUPLICATE (409) within 5 minutes across sales invoices, received payments, vendor payments, and expense claims, with confirmDuplicate=true override", async () => {
    const withKey = () => ({ ...adminHeaders, "idempotency-key": `dup9-${randomUUID()}` });
    const todayStr = new Date().toISOString().slice(0, 10);
    const dueStr = new Date(Date.now() + 7 * 86400_000).toISOString();

    // 9A. Sales Invoice
    const invPayload = {
      customerId,
      branchId: hqBranchId,
      invoiceDate: todayStr,
      dueDate: dueStr,
      lines: [{ productId, description: "Dup Guard Item", quantity: 2, unitPrice: 100, taxRate: 14 }],
    };
    const inv1 = await app.inject({ method: "POST", url: "/api/sales-invoices", headers: withKey(), payload: invPayload });
    expect(inv1.statusCode).toBe(201);
    const inv1Data = inv1.json().invoice as { id: string; invoiceNumber: string };

    // Submitting identical invoice with a DIFFERENT Idempotency-Key (simulating page reload) -> 409 POSSIBLE_DUPLICATE
    const invDup = await app.inject({ method: "POST", url: "/api/sales-invoices", headers: withKey(), payload: invPayload });
    expect(invDup.statusCode).toBe(409);
    expect(invDup.json().code).toBe("POSSIBLE_DUPLICATE");
    expect(invDup.json().details.existingId).toBe(inv1Data.id);
    expect(invDup.json().details.existingNumber).toBe(inv1Data.invoiceNumber);
    expect(invDup.json().details.canOverride).toBe(true);
    expect(invDup.json().details.messageEn).toContain(inv1Data.invoiceNumber);
    expect(invDup.json().details.messageAr).toContain(inv1Data.invoiceNumber);

    // Confirming with confirmDuplicate=true succeeds with a 2nd invoice
    const invOverride = await app.inject({
      method: "POST",
      url: "/api/sales-invoices",
      headers: withKey(),
      payload: { ...invPayload, confirmDuplicate: true },
    });
    expect(invOverride.statusCode).toBe(201);
    expect(invOverride.json().invoice.id).not.toBe(inv1Data.id);

    // Voided/cancelled invoices do not trigger POSSIBLE_DUPLICATE
    const voidInv1 = await app.inject({
      method: "POST",
      url: `/api/sales-invoices/${inv1Data.id}/void`,
      headers: withKey(),
      payload: { reason: "test void" },
    });
    expect(voidInv1.statusCode).toBe(200);
    const voidInv2 = await app.inject({
      method: "POST",
      url: `/api/sales-invoices/${invOverride.json().invoice.id}/void`,
      headers: withKey(),
      payload: { reason: "test void 2" },
    });
    expect(voidInv2.statusCode).toBe(200);
    const invAfterVoid = await app.inject({ method: "POST", url: "/api/sales-invoices", headers: withKey(), payload: invPayload });
    expect(invAfterVoid.statusCode).toBe(201);

    // 9B. Received Payment
    const rpPayload = {
      customerId,
      branchId: hqBranchId,
      paymentDate: todayStr,
      amount: 150,
      paymentMethod: "Cash",
      allocations: [],
    };
    const rp1 = await app.inject({ method: "POST", url: "/api/received-payments", headers: withKey(), payload: rpPayload });
    expect(rp1.statusCode).toBe(201);
    const rpDup = await app.inject({ method: "POST", url: "/api/received-payments", headers: withKey(), payload: rpPayload });
    expect(rpDup.statusCode).toBe(409);
    expect(rpDup.json().code).toBe("POSSIBLE_DUPLICATE");
    expect(rpDup.json().details.existingId).toBe(rp1.json().payment.id);
    expect(rpDup.json().details.messageAr).toBeTruthy();
    const rpOverride = await app.inject({
      method: "POST",
      url: "/api/received-payments",
      headers: withKey(),
      payload: { ...rpPayload, confirmDuplicate: true },
    });
    expect(rpOverride.statusCode).toBe(201);

    // 9C. Vendor Payment (payments-made)
    const vendRes = await app.inject({
      method: "POST",
      url: "/api/vendors",
      headers: withKey(),
      payload: { name: "Cairo Supplies LLC" },
    });
    expect(vendRes.statusCode).toBe(201);
    const vendorId = vendRes.json().vendor.id as string;
    const pmPayload = {
      vendorId,
      branchId: hqBranchId,
      paymentDate: todayStr,
      amount: 275,
      paymentMethod: "bank",
      allocations: [],
    };
    const pm1 = await app.inject({ method: "POST", url: "/api/payments-made", headers: withKey(), payload: pmPayload });
    expect(pm1.statusCode).toBe(201);
    const pmDup = await app.inject({ method: "POST", url: "/api/payments-made", headers: withKey(), payload: pmPayload });
    expect(pmDup.statusCode).toBe(409);
    expect(pmDup.json().code).toBe("POSSIBLE_DUPLICATE");
    expect(pmDup.json().details.existingId).toBe(pm1.json().payment.id);
    const pmOverride = await app.inject({
      method: "POST",
      url: "/api/payments-made",
      headers: withKey(),
      payload: { ...pmPayload, confirmDuplicate: true },
    });
    expect(pmOverride.statusCode).toBe(201);

    // 9D. Expense Claim
    const coaRes = await app.inject({ method: "GET", url: "/api/accounting/accounts", headers: adminHeaders });
    const accounts = coaRes.json().accounts as Array<{ id: string; accountType: string }>;
    const expenseAccountId = accounts.find((a) => a.accountType === "expense")!.id;
    const expPayload = {
      claimDate: todayStr,
      branchId: hqBranchId,
      paymentMode: "employee_reimbursement",
      payeeName: "Ahmed Courier",
      lines: [{ expenseAccountId, description: "Delivery fuel", netAmount: 95, taxRate: 0 }],
    };
    const exp1 = await app.inject({ method: "POST", url: "/api/expenses", headers: withKey(), payload: expPayload });
    expect(exp1.statusCode).toBe(201);
    const expDup = await app.inject({ method: "POST", url: "/api/expenses", headers: withKey(), payload: expPayload });
    expect(expDup.statusCode).toBe(409);
    expect(expDup.json().code).toBe("POSSIBLE_DUPLICATE");
    expect(expDup.json().details.existingId).toBe(exp1.json().claim.id);
    const expOverride = await app.inject({
      method: "POST",
      url: "/api/expenses",
      headers: withKey(),
      payload: { ...expPayload, confirmDuplicate: true },
    });
    expect(expOverride.statusCode).toBe(201);
  });
});
