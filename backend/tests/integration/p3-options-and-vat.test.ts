import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PERMISSION_MATRIX,
  calculateLineAmounts,
  roundCurrency,
  type VatReturnReportDto,
} from "@erp/shared";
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

function postHeaders(base: Record<string, string>) {
  return { ...base, "idempotency-key": randomUUID() };
}

const describeWithDb = testDbUrl ? describe : describe.skip;

describeWithDb("Run P3: RBAC Options Endpoints & VAT Return Half-Cent Rounding", () => {
  let app: FastifyInstance;
  let db: AppDatabase;
  let adminHeaders: Record<string, string>;
  let hqBranchId: string;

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
        name: "P3 Admin",
        email: "p3-admin@test.local",
        password: "StrongPassword123!",
      },
    });
    expect(signup.statusCode).toBe(201);
    adminHeaders = authHeaders(signup);

    const brRes = await app.inject({ method: "GET", url: "/api/branches", headers: adminHeaders });
    hqBranchId = (brRes.json().branches as Array<{ id: string }>)[0]!.id;
  });

  it("1. Options endpoints enforce RBAC, limited fields, hard row limits, search, and company/branch isolation", async () => {
    // Add second branch for branch-scope checks
    const br2Res = await app.inject({
      method: "POST",
      url: "/api/branches",
      headers: postHeaders(adminHeaders),
      payload: {
        name: "Branch Two",
        location: "Alexandria",
        phone: "+201001112222",
        branchType: "retail",
        code: "BR-OPT-2",
      },
    });
    expect(br2Res.statusCode).toBe(201);
    const branch2Id = br2Res.json().branch.id as string;

    // Seed customer, vendor, product, sales order (in branch 2), purchase order (in branch 2)
    const custRes = await app.inject({
      method: "POST",
      url: "/api/customers",
      headers: postHeaders(adminHeaders),
      payload: {
        name: "Alpha Secret Customer",
        company: "Alpha LLC",
        email: "secret-cust@alpha.test",
        phone: "+201099998888",
        taxNumber: "999-888-777",
        creditLimit: 50000,
        currency: "EGP",
        paymentTermsDays: 15,
        notes: "Private credit memo",
      },
    });
    expect(custRes.statusCode).toBe(201);
    const customerId = custRes.json().customer.id as string;

    const vendRes = await app.inject({
      method: "POST",
      url: "/api/vendors",
      headers: postHeaders(adminHeaders),
      payload: {
        name: "Beta Secret Vendor",
        company: "Beta Supply",
        email: "secret-vend@beta.test",
        phone: "+201199998888",
        taxNumber: "111-222-333",
        address: "Private Warehouse",
        currency: "EGP",
        paymentTermsDays: 30,
      },
    });
    expect(vendRes.statusCode).toBe(201);
    const vendorId = vendRes.json().vendor.id as string;

    const prodRes = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: postHeaders(adminHeaders),
      payload: {
        sku: "OPT-SKU-01",
        barcode: "6221234567890",
        name: "Options Test Widget",
        category: "General",
        brand: "BrandA",
        unit: "pcs",
        costPrice: 42.5,
        sellingPrice: 99.0,
        minStockLevel: 10,
        initialStock: [
          { branchId: hqBranchId, quantity: 25, unitCost: 42.5 },
          { branchId: branch2Id, quantity: 10, unitCost: 42.5 },
        ],
      },
    });
    expect(prodRes.statusCode).toBe(201);
    const productId = prodRes.json().product.id as string;

    const today = new Date().toISOString().slice(0, 10);
    const soHqRes = await app.inject({
      method: "POST",
      url: "/api/sales-orders",
      headers: postHeaders(adminHeaders),
      payload: {
        customerId,
        branchId: hqBranchId,
        status: "Confirmed",
        orderDate: today,
        lines: [{ productId, description: "Widget", quantity: 1, unitPrice: 99, taxRate: 14 }],
      },
    });
    expect(soHqRes.statusCode).toBe(201);

    const soBr2Res = await app.inject({
      method: "POST",
      url: "/api/sales-orders",
      headers: postHeaders(adminHeaders),
      payload: {
        customerId,
        branchId: branch2Id,
        status: "Confirmed",
        orderDate: today,
        lines: [{ productId, description: "Widget", quantity: 1, unitPrice: 99, taxRate: 14 }],
      },
    });
    expect(soBr2Res.statusCode).toBe(201);
    const soBr2Id = soBr2Res.json().salesOrder.id as string;

    const poBr2Res = await app.inject({
      method: "POST",
      url: "/api/purchase-orders",
      headers: postHeaders(adminHeaders),
      payload: {
        vendorId,
        branchId: branch2Id,
        status: "Issued",
        orderDate: today,
        lines: [{ productId, description: "Widget", quantity: 2, unitCost: 42.5, taxRate: 14 }],
      },
    });
    expect(poBr2Res.statusCode).toBe(201);
    const poBr2Id = poBr2Res.json().purchaseOrder.id as string;

    // --- 1a. Verify limited fields ONLY (no balances, PII, taxNumber, costPrice) ---
    const custOpt = await app.inject({
      method: "GET",
      url: "/api/customers/options?q=Alpha",
      headers: adminHeaders,
    });
    expect(custOpt.statusCode).toBe(200);
    const cItems = custOpt.json().items as Array<Record<string, unknown>>;
    expect(cItems).toHaveLength(1);
    expect(Object.keys(cItems[0]!).sort()).toEqual(["code", "currency", "id", "name", "paymentTermsDays"]);
    expect(cItems[0]).not.toHaveProperty("email");
    expect(cItems[0]).not.toHaveProperty("phone");
    expect(cItems[0]).not.toHaveProperty("taxNumber");
    expect(cItems[0]).not.toHaveProperty("creditLimit");
    expect(cItems[0]).not.toHaveProperty("receivablesBalance");
    expect(cItems[0]).not.toHaveProperty("notes");

    const vendOpt = await app.inject({
      method: "GET",
      url: "/api/vendors/options?q=Beta",
      headers: adminHeaders,
    });
    expect(vendOpt.statusCode).toBe(200);
    const vItems = vendOpt.json().items as Array<Record<string, unknown>>;
    expect(vItems).toHaveLength(1);
    expect(Object.keys(vItems[0]!).sort()).toEqual(["code", "currency", "id", "name", "paymentTermsDays"]);
    expect(vItems[0]).not.toHaveProperty("email");
    expect(vItems[0]).not.toHaveProperty("taxNumber");
    expect(vItems[0]).not.toHaveProperty("payablesBalance");
    expect(vItems[0]).not.toHaveProperty("address");

    const prodOpt = await app.inject({
      method: "GET",
      url: `/api/products/options?q=OPT-SKU-01&branchId=${hqBranchId}`,
      headers: adminHeaders,
    });
    expect(prodOpt.statusCode).toBe(200);
    const pItems = prodOpt.json().items as Array<Record<string, unknown>>;
    expect(pItems).toHaveLength(1);
    expect(pItems[0]).toMatchObject({ id: productId, sku: "OPT-SKU-01", sellingPrice: 99, availableQty: 25 });
    expect(pItems[0]).not.toHaveProperty("costPrice");
    expect(pItems[0]).not.toHaveProperty("avgCost");

    // --- 1b. Hard row limit: limit > 100 rejected with 400; limit=1 returns max 1 ---
    const overLimitRes = await app.inject({
      method: "GET",
      url: "/api/customers/options?limit=101",
      headers: adminHeaders,
    });
    expect(overLimitRes.statusCode).toBe(400);

    const limit1Res = await app.inject({
      method: "GET",
      url: "/api/sales-orders/options?limit=1",
      headers: adminHeaders,
    });
    expect(limit1Res.statusCode).toBe(200);
    expect((limit1Res.json().items as unknown[]).length).toBe(1);

    // --- 1c. RBAC: user WITHOUT sales/purchases/products view gets 403 ---
    const restrictedSignup = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        name: "No Access User",
        email: "no-access@test.local",
        password: "StrongPassword123!",
      },
    });
    expect(restrictedSignup.statusCode).toBe(201);
    const restrictedUserId = restrictedSignup.json().user.id as string;
    const restrictedHeaders = authHeaders(restrictedSignup);

    // Explicitly revoke sales, purchases, and products view from `user` role
    const matrix = structuredClone(DEFAULT_PERMISSION_MATRIX);
    matrix.user.sales.view = false;
    matrix.user.purchases.view = false;
    matrix.user.products.view = false;
    const permRes = await app.inject({
      method: "PUT",
      url: "/api/roles/permissions",
      headers: adminHeaders,
      payload: { matrix },
    });
    expect(permRes.statusCode).toBe(200);

    for (const url of [
      "/api/customers/options",
      "/api/sales-orders/options",
      "/api/vendors/options",
      "/api/purchase-orders/options",
      "/api/products/options",
    ]) {
      const denied = await app.inject({ method: "GET", url, headers: restrictedHeaders });
      expect(denied.statusCode, `Expected 403 on ${url}`).toBe(403);
    }

    // --- 1d. Branch scoping: grant sales+purchases view, assign ONLY HQ branch -> branch 2 docs hidden & branchId=branch2 -> 403 ---
    matrix.user.sales.view = true;
    matrix.user.purchases.view = true;
    matrix.user.products.view = true;
    await app.inject({
      method: "PUT",
      url: "/api/roles/permissions",
      headers: adminHeaders,
      payload: { matrix },
    });
    const assignRes = await app.inject({
      method: "PUT",
      url: `/api/users/${restrictedUserId}/branches`,
      headers: adminHeaders,
      payload: { branchScopeMode: "selected", branchIds: [hqBranchId], defaultBranchId: hqBranchId },
    });
    expect(assignRes.statusCode).toBe(200);

    const scopedSoRes = await app.inject({
      method: "GET",
      url: "/api/sales-orders/options",
      headers: restrictedHeaders,
    });
    expect(scopedSoRes.statusCode).toBe(200);
    const scopedSoIds = (scopedSoRes.json().items as Array<{ id: string }>).map((o) => o.id);
    expect(scopedSoIds).not.toContain(soBr2Id);

    const scopedPoRes = await app.inject({
      method: "GET",
      url: "/api/purchase-orders/options",
      headers: restrictedHeaders,
    });
    expect(scopedPoRes.statusCode).toBe(200);
    const scopedPoIds = (scopedPoRes.json().items as Array<{ id: string }>).map((o) => o.id);
    expect(scopedPoIds).not.toContain(poBr2Id);

    const forbiddenBranchRes = await app.inject({
      method: "GET",
      url: `/api/sales-orders/options?branchId=${branch2Id}`,
      headers: restrictedHeaders,
    });
    expect(forbiddenBranchRes.statusCode).toBe(403);

    const forbiddenProdBranchRes = await app.inject({
      method: "GET",
      url: `/api/products/options?branchId=${branch2Id}`,
      headers: restrictedHeaders,
    });
    expect(forbiddenProdBranchRes.statusCode).toBe(403);

    // --- 1e. Company isolation: create a second company, switch to it -> options return 0 items from COMP-01 ---
    const comp2Res = await app.inject({
      method: "POST",
      url: "/api/companies",
      headers: postHeaders(adminHeaders),
      payload: { code: "COMP-OPT2", name: "Isolated Company 2", baseCurrency: "USD" },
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

    const comp2Custs = await app.inject({
      method: "GET",
      url: "/api/customers/options",
      headers: adminHeaders,
    });
    expect(comp2Custs.statusCode).toBe(200);
    const comp2CustIds = (comp2Custs.json().items as Array<{ id: string }>).map((c) => c.id);
    expect(comp2CustIds).not.toContain(customerId);

    const comp2SearchAlpha = await app.inject({
      method: "GET",
      url: "/api/customers/options?q=Alpha",
      headers: adminHeaders,
    });
    expect(comp2SearchAlpha.statusCode).toBe(200);
    expect(comp2SearchAlpha.json().items).toHaveLength(0);

    const comp2Vends = await app.inject({
      method: "GET",
      url: "/api/vendors/options",
      headers: adminHeaders,
    });
    expect(comp2Vends.statusCode).toBe(200);
    expect(comp2Vends.json().items).toHaveLength(0);
  });

  it("2. VAT return SQL aggregation matches straightforward per-line calculation to the cent across half-cent boundaries and 14%, 5%, 0%, and exempt rates", async () => {
    const today = new Date().toISOString().slice(0, 10);

    // Seed customer, vendor, stock product, and treasury account for expenses
    const custRes = await app.inject({
      method: "POST",
      url: "/api/customers",
      headers: postHeaders(adminHeaders),
      payload: { name: "VAT Precision Customer", currency: "USD" },
    });
    expect(custRes.statusCode).toBe(201);
    const customerId = custRes.json().customer.id as string;

    const vendRes = await app.inject({
      method: "POST",
      url: "/api/vendors",
      headers: postHeaders(adminHeaders),
      payload: { name: "VAT Precision Vendor", currency: "USD" },
    });
    expect(vendRes.statusCode).toBe(201);
    const vendorId = vendRes.json().vendor.id as string;

    const prodRes = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: postHeaders(adminHeaders),
      payload: {
        sku: "VAT-ITEM-1",
        name: "Micro Unit",
        category: "General",
        brand: "Generic",
        unit: "pcs",
        costPrice: 0.1,
        sellingPrice: 1,
        initialStock: [{ branchId: hqBranchId, quantity: 10000, unitCost: 0.1 }],
      },
    });
    expect(prodRes.statusCode).toBe(201);
    const productId = prodRes.json().product.id as string;

    const accRes = await app.inject({
      method: "GET",
      url: "/api/accounting/accounts",
      headers: adminHeaders,
    });
    const accounts = accRes.json().accounts as Array<{ id: string; code: string; accountType: string }>;
    const cashAcc = accounts.find((a) => a.code === "1000" || a.code === "1010") ?? accounts[0]!;
    const expAcc = accounts.find((a) => a.accountType === "expense") ?? accounts[1]!;

    const treasRes = await app.inject({
      method: "POST",
      url: "/api/treasury/accounts",
      headers: postHeaders(adminHeaders),
      payload: {
        code: "VAT-CASH",
        name: "VAT Test Cash",
        accountType: "cashbox",
        currency: "USD",
        glAccountId: cashAcc.id,
        openingBalance: 10000,
      },
    });
    expect(treasRes.statusCode).toBe(201);
    const treasuryId = treasRes.json().account.id as string;

    // Carefully chosen small amounts that hit exact half-cent boundaries:
    // At 14%: 0.25 * 0.14 = 0.035, 0.75 * 0.14 = 0.105, 1.25 * 0.14 = 0.175, 0.0357 -> 0.04, 1.07 * 0.14 = 0.1498, 3.33 * 0.14 = 0.4662
    // At 5%:  0.10 * 0.05 = 0.005, 0.30 * 0.05 = 0.015, 0.50 * 0.05 = 0.025, 0.70 * 0.05 = 0.035, 0.90 * 0.05 = 0.045, 1.10 * 0.05 = 0.055, 1.50 * 0.05 = 0.075
    // At 0% (zero-rated) & exempt (0%): fractional amounts 0.03, 0.07, 0.19, 1.11, 2.37
    const salesLineSpecs: Array<{ description: string; quantity: number; unitPrice: number; taxRate: number }> = [
      // 14% half-cent boundary lines (15 lines)
      { description: "14% half-cent #1", quantity: 1, unitPrice: 0.25, taxRate: 14 },
      { description: "14% half-cent #2", quantity: 1, unitPrice: 0.75, taxRate: 14 },
      { description: "14% half-cent #3", quantity: 1, unitPrice: 1.25, taxRate: 14 },
      { description: "14% half-cent #4", quantity: 1, unitPrice: 1.75, taxRate: 14 },
      { description: "14% half-cent #5", quantity: 1, unitPrice: 2.25, taxRate: 14 },
      { description: "14% half-cent #6", quantity: 3, unitPrice: 0.25, taxRate: 14 },
      { description: "14% half-cent #7", quantity: 5, unitPrice: 0.25, taxRate: 14 },
      { description: "14% micro #8", quantity: 1, unitPrice: 0.04, taxRate: 14 },
      { description: "14% micro #9", quantity: 1, unitPrice: 0.11, taxRate: 14 },
      { description: "14% micro #10", quantity: 1, unitPrice: 0.18, taxRate: 14 },
      { description: "14% micro #11", quantity: 1, unitPrice: 1.07, taxRate: 14 },
      { description: "14% micro #12", quantity: 1, unitPrice: 3.33, taxRate: 14 },
      { description: "14% micro #13", quantity: 7, unitPrice: 0.25, taxRate: 14 },
      { description: "14% micro #14", quantity: 9, unitPrice: 0.25, taxRate: 14 },
      { description: "14% micro #15", quantity: 11, unitPrice: 0.25, taxRate: 14 },
      // 5% exact half-cent boundary lines (12 lines: 0.005, 0.015, 0.025, 0.035, 0.045, 0.055, 0.065, 0.075, ...)
      { description: "5% half-cent #1", quantity: 1, unitPrice: 0.10, taxRate: 5 },
      { description: "5% half-cent #2", quantity: 1, unitPrice: 0.30, taxRate: 5 },
      { description: "5% half-cent #3", quantity: 1, unitPrice: 0.50, taxRate: 5 },
      { description: "5% half-cent #4", quantity: 1, unitPrice: 0.70, taxRate: 5 },
      { description: "5% half-cent #5", quantity: 1, unitPrice: 0.90, taxRate: 5 },
      { description: "5% half-cent #6", quantity: 1, unitPrice: 1.10, taxRate: 5 },
      { description: "5% half-cent #7", quantity: 1, unitPrice: 1.30, taxRate: 5 },
      { description: "5% half-cent #8", quantity: 1, unitPrice: 1.50, taxRate: 5 },
      { description: "5% half-cent #9", quantity: 3, unitPrice: 0.10, taxRate: 5 },
      { description: "5% half-cent #10", quantity: 5, unitPrice: 0.10, taxRate: 5 },
      { description: "5% half-cent #11", quantity: 7, unitPrice: 0.10, taxRate: 5 },
      { description: "5% half-cent #12", quantity: 9, unitPrice: 0.10, taxRate: 5 },
      // 0% zero-rated lines (4 lines)
      { description: "0% zero-rated export #1", quantity: 1, unitPrice: 0.03, taxRate: 0 },
      { description: "0% zero-rated export #2", quantity: 1, unitPrice: 0.19, taxRate: 0 },
      { description: "0% zero-rated export #3", quantity: 3, unitPrice: 0.37, taxRate: 0 },
      { description: "0% zero-rated export #4", quantity: 1, unitPrice: 1.11, taxRate: 0 },
      // Exempt lines (0% VAT exempt — 4 lines)
      { description: "Exempt medical supply #1", quantity: 1, unitPrice: 0.07, taxRate: 0 },
      { description: "Exempt medical supply #2", quantity: 1, unitPrice: 0.29, taxRate: 0 },
      { description: "Exempt medical supply #3", quantity: 2, unitPrice: 0.43, taxRate: 0 },
      { description: "Exempt medical supply #4", quantity: 1, unitPrice: 2.37, taxRate: 0 },
    ];

    // Split across 3 invoices so we also test multi-document aggregation
    const invoiceChunks = [
      salesLineSpecs.slice(0, 12),
      salesLineSpecs.slice(12, 24),
      salesLineSpecs.slice(24),
    ];
    let firstInvoiceId = "";
    for (let idx = 0; idx < invoiceChunks.length; idx++) {
      const invRes = await app.inject({
        method: "POST",
        url: "/api/sales-invoices",
        headers: postHeaders(adminHeaders),
        payload: {
          customerId,
          branchId: hqBranchId,
          status: "Sent",
          invoiceDate: today,
          dueDate: today,
          notes: `VAT half-cent invoice #${idx + 1}`,
          confirmDuplicate: true,
          lines: invoiceChunks[idx]!.map((l) => ({
            productId,
            description: l.description,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            taxRate: l.taxRate,
          })),
        },
      });
      expect(invRes.statusCode).toBe(201);
      if (idx === 0) firstInvoiceId = invRes.json().invoice.id as string;
    }

    // Also add a sales return on half-cent boundary lines (14% and 5%)
    const salesReturnLines = [
      { productId, quantity: 1, unitPrice: 0.25, taxRate: 14 },
      { productId, quantity: 1, unitPrice: 0.10, taxRate: 5 },
    ];
    const sretRes = await app.inject({
      method: "POST",
      url: "/api/sales-returns",
      headers: postHeaders(adminHeaders),
      payload: {
        customerId,
        branchId: hqBranchId,
        invoiceId: firstInvoiceId,
        returnDate: today,
        reason: "Customer return",
        restockItems: true,
        lines: salesReturnLines,
      },
    });
    expect(sretRes.statusCode).toBe(201);

    // Input side: Vendor bills with half-cent boundary lines across 14%, 5%, 0%, exempt
    const billLineSpecs: Array<{ description: string; quantity: number; unitCost: number; taxRate: number }> = [
      { description: "Input 14% half-cent #1", quantity: 1, unitCost: 0.25, taxRate: 14 },
      { description: "Input 14% half-cent #2", quantity: 1, unitCost: 0.75, taxRate: 14 },
      { description: "Input 14% half-cent #3", quantity: 1, unitCost: 1.25, taxRate: 14 },
      { description: "Input 14% half-cent #4", quantity: 1, unitCost: 2.75, taxRate: 14 },
      { description: "Input 14% micro #5", quantity: 1, unitCost: 1.07, taxRate: 14 },
      { description: "Input 5% half-cent #1", quantity: 1, unitCost: 0.10, taxRate: 5 },
      { description: "Input 5% half-cent #2", quantity: 1, unitCost: 0.30, taxRate: 5 },
      { description: "Input 5% half-cent #3", quantity: 1, unitCost: 0.50, taxRate: 5 },
      { description: "Input 5% half-cent #4", quantity: 1, unitCost: 0.70, taxRate: 5 },
      { description: "Input 5% half-cent #5", quantity: 1, unitCost: 0.90, taxRate: 5 },
      { description: "Input 0% zero-rated #1", quantity: 1, unitCost: 0.17, taxRate: 0 },
      { description: "Input exempt #1", quantity: 1, unitCost: 0.83, taxRate: 0 },
    ];
    const billRes = await app.inject({
      method: "POST",
      url: "/api/vendor-bills",
      headers: postHeaders(adminHeaders),
      payload: {
        vendorId,
        branchId: hqBranchId,
        billDate: today,
        dueDate: today,
        notes: "VAT half-cent bill",
        lines: billLineSpecs.map((l) => ({
          productId,
          description: l.description,
          quantity: l.quantity,
          unitCost: l.unitCost,
          taxRate: l.taxRate,
        })),
      },
    });
    expect(billRes.statusCode).toBe(201);

    // Input side: Direct-treasury expense claim (immediately paid/posted) with half-cent lines at 14%, 5%, 0%, exempt
    const expenseLineSpecs: Array<{ description: string; netAmount: number; taxRate: number }> = [
      { description: "Expense 14% half-cent #1", netAmount: 0.25, taxRate: 14 },
      { description: "Expense 14% half-cent #2", netAmount: 0.75, taxRate: 14 },
      { description: "Expense 5% half-cent #1", netAmount: 0.10, taxRate: 5 },
      { description: "Expense 5% half-cent #2", netAmount: 0.30, taxRate: 5 },
      { description: "Expense 5% half-cent #3", netAmount: 0.50, taxRate: 5 },
      { description: "Expense 0% zero-rated", netAmount: 0.41, taxRate: 0 },
      { description: "Expense exempt", netAmount: 0.59, taxRate: 0 },
    ];
    const expRes = await app.inject({
      method: "POST",
      url: "/api/expenses",
      headers: postHeaders(adminHeaders),
      payload: {
        paymentMode: "direct_treasury",
        treasuryAccountId: treasuryId,
        branchId: hqBranchId,
        payeeName: "VAT Test Expense Payee",
        reference: "VAT-EXP-1",
        notes: "Half-cent boundary expense",
        submitNow: true,
        confirmDuplicate: true,
        lines: expenseLineSpecs.map((l) => ({
          expenseAccountId: expAcc.id,
          description: l.description,
          netAmount: l.netAmount,
          taxRate: l.taxRate,
        })),
      },
    });
    expect(expRes.statusCode).toBe(201);
    const expClaim = expRes.json().claim as { id: string; status: string };
    if (expClaim.status === "pending_approval") {
      const approveRes = await app.inject({
        method: "POST",
        url: `/api/expenses/${expClaim.id}/review`,
        headers: postHeaders(adminHeaders),
        payload: { decision: "approved" },
      });
      expect(approveRes.statusCode).toBe(200);
    }

    // Straightforward per-line reference calculation matching the ERP's 4-decimal line storage precision
    // (`numeric(14, 4)` across sales_invoice_lines, sales_return_lines, vendor_bill_lines, expense_claim_lines)
    const expectedOutput = new Map<number, { taxable: number; vat: number }>();
    const addExpected = (
      map: Map<number, { taxable: number; vat: number }>,
      rate: number,
      taxable: number,
      vat: number
    ) => {
      const key = roundCurrency(rate, 2);
      const cur = map.get(key) ?? { taxable: 0, vat: 0 };
      cur.taxable = roundCurrency(cur.taxable + taxable, 4);
      cur.vat = roundCurrency(cur.vat + vat, 4);
      map.set(key, cur);
    };

    for (const l of salesLineSpecs) {
      const calc = calculateLineAmounts({ quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate }, 4);
      addExpected(expectedOutput, l.taxRate, calc.taxable, calc.taxAmount);
    }
    for (const l of salesReturnLines) {
      const calc = calculateLineAmounts({ quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate }, 4);
      addExpected(expectedOutput, l.taxRate, -calc.taxable, -calc.taxAmount);
    }

    const expectedInput = new Map<number, { taxable: number; vat: number }>();
    for (const l of billLineSpecs) {
      const calc = calculateLineAmounts({ quantity: l.quantity, unitPrice: l.unitCost, taxRate: l.taxRate }, 4);
      addExpected(expectedInput, l.taxRate, calc.taxable, calc.taxAmount);
    }
    for (const l of expenseLineSpecs) {
      const calc = calculateLineAmounts({ quantity: 1, unitPrice: l.netAmount, taxRate: l.taxRate }, 4);
      addExpected(expectedInput, l.taxRate, calc.taxable, calc.taxAmount);
    }

    const vatRes = await app.inject({
      method: "GET",
      url: "/api/accounting/reports/vat-return",
      headers: adminHeaders,
    });
    expect(vatRes.statusCode).toBe(200);
    const report = vatRes.json() as VatReturnReportDto;

    // Compare every rate bucket (14%, 5%, 0% including exempt) to the cent
    for (const rate of [14, 5, 0]) {
      const outActual = report.outputSales.find((b) => b.taxRate === rate);
      const outExp = expectedOutput.get(rate)!;
      expect(outActual, `Missing output VAT bucket for ${rate}%`).toBeDefined();
      expect(roundCurrency(outActual!.taxableAmount, 2)).toBe(roundCurrency(outExp.taxable, 2));
      expect(roundCurrency(outActual!.vatAmount, 2)).toBe(roundCurrency(outExp.vat, 2));

      const inActual = report.inputPurchasesAndExpenses.find((b) => b.taxRate === rate);
      const inExp = expectedInput.get(rate)!;
      expect(inActual, `Missing input VAT bucket for ${rate}%`).toBeDefined();
      expect(roundCurrency(inActual!.taxableAmount, 2)).toBe(roundCurrency(inExp.taxable, 2));
      expect(roundCurrency(inActual!.vatAmount, 2)).toBe(roundCurrency(inExp.vat, 2));
    }

    const expTotalOutTaxable = roundCurrency(
      [...expectedOutput.values()].reduce((s, v) => s + v.taxable, 0),
      2
    );
    const expTotalOutVat = roundCurrency(
      [...expectedOutput.values()].reduce((s, v) => s + v.vat, 0),
      2
    );
    const expTotalInTaxable = roundCurrency(
      [...expectedInput.values()].reduce((s, v) => s + v.taxable, 0),
      2
    );
    const expTotalInVat = roundCurrency(
      [...expectedInput.values()].reduce((s, v) => s + v.vat, 0),
      2
    );
    const expNetVat = roundCurrency(expTotalOutVat - expTotalInVat, 2);

    expect(roundCurrency(report.totalOutputTaxable, 2)).toBe(expTotalOutTaxable);
    expect(roundCurrency(report.totalOutputVat, 2)).toBe(expTotalOutVat);
    expect(roundCurrency(report.totalInputTaxable, 2)).toBe(expTotalInTaxable);
    expect(roundCurrency(report.totalInputVat, 2)).toBe(expTotalInVat);
    expect(roundCurrency(report.netVatPayable, 2)).toBe(expNetVat);

    // Also confirm subledger VAT reconciles to GL VAT accounts to the exact cent!
    expect(roundCurrency(report.glOutputVatBalance, 2)).toBe(expTotalOutVat);
    expect(roundCurrency(report.glInputVatBalance, 2)).toBe(expTotalInVat);
    expect(Math.abs(report.totalOutputVat - report.glOutputVatBalance)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(report.totalInputVat - report.glInputVatBalance)).toBeLessThanOrEqual(0.01);
  });

  it("3. 500 customers: includeIds preserves selected entity outside first 100 and list/detail return customer names", async () => {
    const schema = await import("../../drizzle/schema.ts");
    const { DEFAULT_COMPANY_ID } = await import("@erp/shared");

    const rows = Array.from({ length: 500 }, (_, idx) => {
      const n = idx + 1;
      const padded = String(n).padStart(3, "0");
      const isZeta = n >= 450;
      return {
        companyId: DEFAULT_COMPANY_ID,
        code: `CUS-500-${padded}`,
        name: isZeta ? `Zeta Customer ${padded}` : `Alpha Customer ${padded}`,
        email: `cust500-${padded}@test.local`,
        currency: "USD",
        paymentTermsDays: 30,
      };
    });
    const inserted = await db.insert(schema.customers).values(rows).returning({
      id: schema.customers.id,
      name: schema.customers.name,
    });
    const customer450 = inserted.find((c) => c.name === "Zeta Customer 450")!;
    expect(customer450).toBeDefined();

    // First 100 options alphabetically (all Alpha Customers) must NOT include Zeta Customer 450
    const first100Res = await app.inject({
      method: "GET",
      url: "/api/customers/options?limit=100",
      headers: adminHeaders,
    });
    expect(first100Res.statusCode).toBe(200);
    const first100 = first100Res.json().items as Array<{ id: string; name: string }>;
    expect(first100).toHaveLength(100);
    expect(first100.some((c) => c.id === customer450.id)).toBe(false);

    // includeIds guarantees Zeta Customer 450 is returned for edit/detail dropdown hydration
    const withIncludeRes = await app.inject({
      method: "GET",
      url: `/api/customers/options?limit=100&includeIds=${customer450.id}`,
      headers: adminHeaders,
    });
    expect(withIncludeRes.statusCode).toBe(200);
    const withInclude = withIncludeRes.json().items as Array<{ id: string; name: string }>;
    expect(withInclude.some((c) => c.id === customer450.id && c.name === "Zeta Customer 450")).toBe(true);

    // Search-as-you-type matches Zeta Customer 450 cleanly
    const searchRes = await app.inject({
      method: "GET",
      url: "/api/customers/options?q=Zeta Customer 450&limit=100",
      headers: adminHeaders,
    });
    expect(searchRes.statusCode).toBe(200);
    const searchItems = searchRes.json().items as Array<{ id: string; name: string }>;
    expect(searchItems.map((c) => c.name)).toContain("Zeta Customer 450");

    // Cross-company isolation on includeIds
    const comp2Res = await app.inject({
      method: "POST",
      url: "/api/companies",
      headers: postHeaders(adminHeaders),
      payload: { code: "OPT500-C2", name: "Isolated Company 500" },
    });
    expect(comp2Res.statusCode).toBe(201);
    const comp2Id = comp2Res.json().company.id as string;
    const switchRes = await app.inject({
      method: "POST",
      url: "/api/auth/switch-company",
      headers: postHeaders(adminHeaders),
      payload: { companyId: comp2Id },
    });
    expect(switchRes.statusCode).toBe(200);
    const crossIncludeRes = await app.inject({
      method: "GET",
      url: `/api/customers/options?includeIds=${customer450.id}`,
      headers: adminHeaders,
    });
    expect(crossIncludeRes.statusCode).toBe(200);
    expect((crossIncludeRes.json().items as Array<{ id: string }>).some((c) => c.id === customer450.id)).toBe(false);

    // Switch back to company 1, create product, SO, and Invoice for Zeta Customer 450
    const backRes = await app.inject({
      method: "POST",
      url: "/api/auth/switch-company",
      headers: postHeaders(adminHeaders),
      payload: { companyId: DEFAULT_COMPANY_ID },
    });
    expect(backRes.statusCode).toBe(200);

    const prodRes = await app.inject({
      method: "POST",
      url: "/api/products",
      headers: postHeaders(adminHeaders),
      payload: {
        sku: "P4-SKU-500",
        name: "P4 Item 500",
        costPrice: 10,
        sellingPrice: 50,
        initialStock: [{ branchId: hqBranchId, quantity: 50, unitCost: 10 }],
      },
    });
    expect(prodRes.statusCode).toBe(201);
    const prodId = prodRes.json().product.id as string;

    const today = new Date().toISOString().slice(0, 10);
    const soRes = await app.inject({
      method: "POST",
      url: "/api/sales-orders",
      headers: postHeaders(adminHeaders),
      payload: {
        customerId: customer450.id,
        branchId: hqBranchId,
        status: "Draft",
        orderDate: today,
        lines: [{ productId: prodId, description: "P4 Item 500", quantity: 2, unitPrice: 50, taxRate: 14 }],
      },
    });
    expect(soRes.statusCode).toBe(201);
    const soId = soRes.json().salesOrder.id as string;

    const invRes = await app.inject({
      method: "POST",
      url: "/api/sales-invoices",
      headers: postHeaders(adminHeaders),
      payload: {
        customerId: customer450.id,
        branchId: hqBranchId,
        soId,
        status: "Sent",
        invoiceDate: today,
        dueDate: today,
        lines: [{ productId: prodId, description: "P4 Item 500", quantity: 2, unitPrice: 50, taxRate: 14 }],
      },
    });
    expect(invRes.statusCode).toBe(201);
    const invId = invRes.json().invoice.id as string;

    // List and detail views both include customerName for customer #450
    const invListRes = await app.inject({
      method: "GET",
      url: "/api/sales-invoices?page=1&pageSize=25",
      headers: adminHeaders,
    });
    expect(invListRes.statusCode).toBe(200);
    const invRow = (invListRes.json().invoices as Array<{ id: string; customerName: string }>).find(
      (i) => i.id === invId
    );
    expect(invRow?.customerName).toBe("Zeta Customer 450");

    const invDetailRes = await app.inject({
      method: "GET",
      url: `/api/sales-invoices/${invId}`,
      headers: adminHeaders,
    });
    expect(invDetailRes.statusCode).toBe(200);
    expect(invDetailRes.json().invoice.customerName).toBe("Zeta Customer 450");

    const soListRes = await app.inject({
      method: "GET",
      url: "/api/sales-orders?page=1&pageSize=25",
      headers: adminHeaders,
    });
    expect(soListRes.statusCode).toBe(200);
    const soRow = (soListRes.json().salesOrders as Array<{ id: string; customerName: string }>).find(
      (o) => o.id === soId
    );
    expect(soRow?.customerName).toBe("Zeta Customer 450");
  });

  it("4. Notifications unread-count endpoint tracks unread count accurately before and after reading", async () => {
    const schema = await import("../../drizzle/schema.ts");
    const { DEFAULT_COMPANY_ID } = await import("@erp/shared");

    const beforeRes = await app.inject({
      method: "GET",
      url: "/api/notifications/unread-count",
      headers: adminHeaders,
    });
    expect(beforeRes.statusCode).toBe(200);
    expect(beforeRes.json().unreadCount).toBe(0);

    const [insertedNotif] = await db
      .insert(schema.notifications)
      .values([
        {
          companyId: DEFAULT_COMPANY_ID,
          type: "overdue_invoice",
          title: "Test Unread 1",
          message: "Unread count test 1",
          branchId: hqBranchId,
        },
        {
          companyId: DEFAULT_COMPANY_ID,
          type: "overdue_bill",
          title: "Test Unread 2",
          message: "Unread count test 2",
          branchId: hqBranchId,
        },
      ])
      .returning({ id: schema.notifications.id });

    const twoUnreadRes = await app.inject({
      method: "GET",
      url: "/api/notifications/unread-count",
      headers: adminHeaders,
    });
    expect(twoUnreadRes.statusCode).toBe(200);
    expect(twoUnreadRes.json().unreadCount).toBe(2);

    const markOneRes = await app.inject({
      method: "POST",
      url: `/api/notifications/${insertedNotif!.id}/read`,
      headers: postHeaders(adminHeaders),
    });
    expect(markOneRes.statusCode).toBe(200);

    const oneUnreadRes = await app.inject({
      method: "GET",
      url: "/api/notifications/unread-count",
      headers: adminHeaders,
    });
    expect(oneUnreadRes.statusCode).toBe(200);
    expect(oneUnreadRes.json().unreadCount).toBe(1);
  });
});
