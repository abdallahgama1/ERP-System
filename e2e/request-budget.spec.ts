import { expect, test, type Page } from "@playwright/test";
import { apiRequest, attachPageErrorTracker, signupFirstAdmin } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/db";

interface PageRequestSummary {
  route: string;
  apiCount: number;
  apiBytes: number;
  apiCalls: Array<{ method: string; path: string; status: number; bytes: number }>;
}

async function measureHardReloadApiBudget(
  page: Page,
  route: string,
  options: {
    waitForReady: (p: Page) => Promise<void>;
    expectedApiPrefix?: string;
    warmVite?: boolean;
  }
): Promise<PageRequestSummary> {
  // In Vite dev mode (used by playwright.config.ts), the very first visit to a lazy route on a
  // cold CI runner can trigger Vite optimizeDeps re-bundling and a dev-only full-page reload.
  // Warm Vite's module graph once, then navigate through about:blank so the measured load is a
  // 100% genuine cold browser hard reload with an empty JS heap and empty React Query cache.
  if (options.warmVite !== false) {
    await page.goto(route, { waitUntil: "domcontentloaded" });
    await options.waitForReady(page);
    await page.goto("about:blank");
  }

  const apiCalls: Array<{ method: string; path: string; status: number; bytes: number }> = [];
  let inFlight = 0;
  let lastActivityAt = Date.now();

  const onRequest = (req: import("@playwright/test").Request) => {
    const u = new URL(req.url());
    if (!u.pathname.startsWith("/api/") || u.pathname.startsWith("/api/events")) return;
    inFlight += 1;
    lastActivityAt = Date.now();
  };

  const onResponse = async (res: import("@playwright/test").Response) => {
    const req = res.request();
    const u = new URL(req.url());
    if (!u.pathname.startsWith("/api/") || u.pathname.startsWith("/api/events")) return;
    let bytes = 0;
    try {
      const body = await res.body();
      bytes = body.byteLength;
    } catch {
      const cl = res.headers()["content-length"];
      bytes = cl ? Number.parseInt(cl, 10) || 0 : 0;
    }
    apiCalls.push({
      method: req.method(),
      path: u.pathname + u.search,
      status: res.status(),
      bytes,
    });
    inFlight = Math.max(0, inFlight - 1);
    lastActivityAt = Date.now();
  };

  const onFailed = (req: import("@playwright/test").Request) => {
    const u = new URL(req.url());
    if (!u.pathname.startsWith("/api/") || u.pathname.startsWith("/api/events")) return;
    inFlight = Math.max(0, inFlight - 1);
    lastActivityAt = Date.now();
  };

  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);

  try {
    await page.goto(route, { waitUntil: "load" });
    await options.waitForReady(page);
    lastActivityAt = Date.now();
    const start = Date.now();
    while (Date.now() - start < 12_000) {
      const hasExpected =
        !options.expectedApiPrefix ||
        apiCalls.some((c) => c.path.startsWith(options.expectedApiPrefix!));
      if (hasExpected && inFlight === 0 && Date.now() - lastActivityAt >= 750) {
        break;
      }
      await page.waitForTimeout(100);
    }
  } finally {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onFailed);
  }

  return {
    route,
    apiCount: apiCalls.length,
    apiBytes: apiCalls.reduce((sum, c) => sum + c.bytes, 0),
    apiCalls,
  };
}

test.describe("Frontend Request-Budget Guardrails (Run P3)", () => {
  test.beforeAll(async () => {
    await resetTestDatabase();
  });

  test("enforces API request count and payload budgets across main pages on hard reload", async ({ page }) => {
    test.setTimeout(150_000);
    const pageErrors = attachPageErrorTracker(page);

    // 1. Cold /login budget (unauthenticated)
    const loginStats = await measureHardReloadApiBudget(page, "/login", {
      expectedApiPrefix: "/api/auth/me",
      waitForReady: async (p) => {
        await expect(p.locator("#email")).toBeVisible({ timeout: 20_000 });
      },
    });
    expect(loginStats.apiCount, `/login API calls: ${JSON.stringify(loginStats.apiCalls)}`).toBeLessThanOrEqual(1);
    expect(loginStats.apiBytes).toBeLessThan(5 * 1024);

    // 2. Sign up admin & seed realistic multi-branch dataset with saved activeBranchId preference
    await signupFirstAdmin(page, {
      name: "Budget Admin",
      email: "budget-e2e@test.local",
      password: "StrongPassword123!",
    });

    const branchesRes = await apiRequest(page, "GET", "/api/branches");
    const hqBranchId = ((await branchesRes.json()).branches as Array<{ id: string }>)[0]!.id;

    // Add 2nd branch and save HQ as user's preferred active branch to exercise BranchContext settlement gating
    const br2Res = await apiRequest(page, "POST", "/api/branches", {
      name: "Budget Retail Branch",
      location: "Giza",
      phone: "+201009998877",
      branchType: "retail",
      code: "BDG-02",
    });
    expect(br2Res.status()).toBe(201);

    const prefRes = await apiRequest(page, "PUT", "/api/settings/preferences", {
      activeBranchId: hqBranchId,
    });
    expect(prefRes.status()).toBe(200);

    const productIds: string[] = [];
    for (let i = 1; i <= 15; i++) {
      const pRes = await apiRequest(page, "POST", "/api/products", {
        sku: `BDG-SKU-${String(i).padStart(3, "0")}`,
        name: `Budget Product ${i}`,
        category: "General",
        brand: "BrandX",
        unit: "pcs",
        costPrice: 10 + i,
        sellingPrice: 30 + i,
        initialStock: [{ branchId: hqBranchId, quantity: 100, unitCost: 10 + i }],
      });
      expect(pRes.status()).toBe(201);
      productIds.push((await pRes.json()).product.id as string);
    }

    const customerIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const cRes = await apiRequest(page, "POST", "/api/customers", {
        name: `Budget Customer ${i}`,
        email: `bdg-c${i}@test.local`,
        currency: "USD",
      });
      expect(cRes.status()).toBe(201);
      customerIds.push((await cRes.json()).customer.id as string);
    }

    const vendorIds: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const vRes = await apiRequest(page, "POST", "/api/vendors", {
        name: `Budget Vendor ${i}`,
        email: `bdg-v${i}@test.local`,
        currency: "USD",
      });
      expect(vRes.status()).toBe(201);
      vendorIds.push((await vRes.json()).vendor.id as string);
    }

    const today = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 15; i++) {
      const invRes = await apiRequest(page, "POST", "/api/sales-invoices", {
        customerId: customerIds[i % customerIds.length],
        branchId: hqBranchId,
        status: "Sent",
        invoiceDate: today,
        dueDate: today,
        confirmDuplicate: true,
        lines: [
          {
            productId: productIds[i % productIds.length],
            description: `Budget Product ${(i % productIds.length) + 1}`,
            quantity: 1,
            unitPrice: 50 + i,
            taxRate: 14,
          },
        ],
      });
      expect(invRes.status()).toBe(201);
    }

    const billRes = await apiRequest(page, "POST", "/api/vendor-bills", {
      vendorId: vendorIds[0],
      branchId: hqBranchId,
      billDate: today,
      dueDate: today,
      lines: [{ productId: productIds[0], description: "Budget Product 1", quantity: 2, unitCost: 11, taxRate: 14 }],
    });
    expect(billRes.status()).toBe(201);

    const termRes = await apiRequest(page, "POST", "/api/pos/terminals", {
      branchId: hqBranchId,
      code: "BDG-POS-1",
      name: "Budget POS Terminal",
      paperWidthMm: 80,
    });
    expect(termRes.status()).toBe(201);
    const termId = (await termRes.json()).terminal.id as string;
    const shiftRes = await apiRequest(page, "POST", "/api/pos/shifts/open", {
      terminalId: termId,
      openingCash: 250,
    });
    expect(shiftRes.status()).toBe(201);

    // 3. Hard-reload budgets for every primary route
    // /sales/invoices: STRICT target <= 5 API requests and < 100 KB, zero duplicate unpaginated fetches
    const invoicesBudget = await measureHardReloadApiBudget(page, "/sales/invoices", {
      expectedApiPrefix: "/api/sales-invoices",
      waitForReady: async (p) => {
        await expect(p.getByRole("heading", { level: 1, name: /Invoices/i })).toBeVisible({ timeout: 20_000 });
        await expect(p.getByText("Budget Customer 1").first()).toBeVisible({ timeout: 20_000 });
      },
    });
    expect(
      invoicesBudget.apiCount,
      `/sales/invoices exceeded budget (<= 5): ${JSON.stringify(invoicesBudget.apiCalls)}`
    ).toBeLessThanOrEqual(5);
    expect(
      invoicesBudget.apiBytes,
      `/sales/invoices exceeded 100 KB API budget (${(invoicesBudget.apiBytes / 1024).toFixed(2)} KB)`
    ).toBeLessThan(100 * 1024);
    expect(invoicesBudget.apiCalls.filter((c) => c.path.startsWith("/api/sales-invoices"))).toHaveLength(1);
    expect(invoicesBudget.apiCalls.some((c) => c.path.startsWith("/api/customers"))).toBe(false);
    expect(invoicesBudget.apiCalls.some((c) => c.path.startsWith("/api/products"))).toBe(false);
    expect(invoicesBudget.apiCalls.some((c) => c.path.startsWith("/api/sales-orders"))).toBe(false);

    // /products: <= 5 API requests, single paginated /api/products call
    const productsBudget = await measureHardReloadApiBudget(page, "/products", {
      expectedApiPrefix: "/api/products",
      waitForReady: async (p) => {
        await expect(p.getByRole("heading", { level: 1, name: /Products/i })).toBeVisible({ timeout: 20_000 });
        await expect(p.getByText("Budget Product 1").first()).toBeVisible({ timeout: 20_000 });
      },
    });
    expect(
      productsBudget.apiCount,
      `/products exceeded budget (<= 5): ${JSON.stringify(productsBudget.apiCalls)}`
    ).toBeLessThanOrEqual(5);
    expect(productsBudget.apiBytes).toBeLessThan(100 * 1024);
    expect(productsBudget.apiCalls.filter((c) => c.path.startsWith("/api/products"))).toHaveLength(1);

    // /purchases/vendors: <= 5 API requests, zero /api/vendor-bills full fetch
    const vendorsBudget = await measureHardReloadApiBudget(page, "/purchases/vendors", {
      expectedApiPrefix: "/api/vendors",
      waitForReady: async (p) => {
        await expect(p.getByRole("heading", { level: 1, name: /Vendors/i })).toBeVisible({ timeout: 20_000 });
        await expect(p.getByText("Budget Vendor 1").first()).toBeVisible({ timeout: 20_000 });
      },
    });
    expect(
      vendorsBudget.apiCount,
      `/purchases/vendors exceeded budget (<= 5): ${JSON.stringify(vendorsBudget.apiCalls)}`
    ).toBeLessThanOrEqual(5);
    expect(vendorsBudget.apiBytes).toBeLessThan(50 * 1024);
    expect(vendorsBudget.apiCalls.filter((c) => c.path.startsWith("/api/vendors"))).toHaveLength(1);
    expect(vendorsBudget.apiCalls.some((c) => c.path.startsWith("/api/vendor-bills"))).toBe(false);

    // /accounting/journal-entries: <= 6 API requests (shell 4 + journals page + accounts; cost centers/currencies lazy)
    const journalsBudget = await measureHardReloadApiBudget(page, "/accounting/journal-entries", {
      expectedApiPrefix: "/api/accounting/journal-entries",
      waitForReady: async (p) => {
        await expect(p.getByRole("heading", { level: 1, name: /Journal Entries/i })).toBeVisible({ timeout: 20_000 });
        await expect(p.locator("table tbody tr").first()).toBeVisible({ timeout: 20_000 });
      },
    });
    expect(
      journalsBudget.apiCount,
      `/accounting/journal-entries exceeded budget (<= 6): ${JSON.stringify(journalsBudget.apiCalls)}`
    ).toBeLessThanOrEqual(6);
    expect(journalsBudget.apiCalls.some((c) => c.path.startsWith("/api/accounting/cost-centers"))).toBe(false);
    expect(journalsBudget.apiCalls.some((c) => c.path.startsWith("/api/currencies"))).toBe(false);

    // /expenses: <= 5 API requests (accounts/cost-centers/treasury lazy until dialog opens)
    const expensesBudget = await measureHardReloadApiBudget(page, "/expenses", {
      expectedApiPrefix: "/api/expenses",
      waitForReady: async (p) => {
        await expect(p.getByRole("heading", { level: 1, name: /Expenses/i })).toBeVisible({ timeout: 20_000 });
      },
    });
    expect(
      expensesBudget.apiCount,
      `/expenses exceeded budget (<= 5): ${JSON.stringify(expensesBudget.apiCalls)}`
    ).toBeLessThanOrEqual(5);
    expect(expensesBudget.apiBytes).toBeLessThan(80 * 1024);

    // /pos: <= 8 API requests (no redundant /api/pos/shifts/active on initial load)
    const posBudget = await measureHardReloadApiBudget(page, "/pos", {
      expectedApiPrefix: "/api/pos/catalog",
      waitForReady: async (p) => {
        await expect(p.getByText("Budget Product 1").first()).toBeVisible({ timeout: 20_000 });
      },
    });
    expect(
      posBudget.apiCount,
      `/pos exceeded budget (<= 8): ${JSON.stringify(posBudget.apiCalls)}`
    ).toBeLessThanOrEqual(8);
    expect(posBudget.apiCalls.some((c) => c.path.startsWith("/api/pos/shifts/active"))).toBe(false);

    expect(pageErrors).toEqual([]);
  });
});
