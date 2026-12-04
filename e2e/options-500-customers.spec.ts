import { expect, test } from "@playwright/test";
import { apiRequest, attachPageErrorTracker, signupFirstAdmin } from "./helpers/auth";
import { resetTestDatabase, withTestDb } from "./helpers/db";

const DEFAULT_COMPANY_ID = "00000000-0000-4000-8000-000000000001";

test.describe("Options Dropdowns Beyond First 100 (500 Customers E2E)", () => {
  test.beforeAll(async () => {
    await resetTestDatabase();
  });

  test("preserves customer names past the first 100 in view/edit forms and supports keyboard search-as-you-type", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const pageErrors = attachPageErrorTracker(page);

    await signupFirstAdmin(page, {
      name: "Options 500 Admin",
      email: "options500@test.local",
      password: "StrongPassword123!",
    });

    const brRes = await apiRequest(page, "GET", "/api/branches");
    const hqBranchId = ((await brRes.json()).branches as Array<{ id: string }>)[0]!.id;

    // Seed 500 customers directly via bulk SQL (Alpha 001..449 sort before Zeta 450..500)
    const ids = await withTestDb(async (sql) => {
      const values = Array.from({ length: 500 }, (_, i) => {
        const n = i + 1;
        const padded = String(n).padStart(3, "0");
        const name = n >= 450 ? `Zeta Customer ${padded}` : `Alpha Customer ${padded}`;
        return {
          company_id: DEFAULT_COMPANY_ID,
          code: `C500-${padded}`,
          name,
          email: `c500-${padded}@test.local`,
          currency: "USD",
          payment_terms_days: 30,
        };
      });
      const inserted = await sql<{ id: string; name: string }[]>`
        INSERT INTO customers ${sql(values, "company_id", "code", "name", "email", "currency", "payment_terms_days")}
        RETURNING id, name
      `;
      return {
        c450Id: inserted.find((r) => r.name === "Zeta Customer 450")!.id,
        c480Id: inserted.find((r) => r.name === "Zeta Customer 480")!.id,
      };
    });

    const prodRes = await apiRequest(page, "POST", "/api/products", {
      sku: "OPT-500-ITEM",
      name: "Options 500 Widget",
      costPrice: 15,
      sellingPrice: 60,
      initialStock: [{ branchId: hqBranchId, quantity: 100, unitCost: 15 }],
    });
    expect(prodRes.status()).toBe(201);
    const productId = (await prodRes.json()).product.id as string;

    const today = new Date().toISOString().slice(0, 10);
    const soRes = await apiRequest(page, "POST", "/api/sales-orders", {
      customerId: ids.c450Id,
      branchId: hqBranchId,
      status: "Draft",
      orderDate: today,
      lines: [{ productId, description: "Options 500 Widget", quantity: 2, unitPrice: 60, taxRate: 14 }],
    });
    expect(soRes.status()).toBe(201);
    const soId = (await soRes.json()).salesOrder.id as string;
    const soNumber = (await soRes.json()).salesOrder.soNumber as string;

    const invRes = await apiRequest(page, "POST", "/api/sales-invoices", {
      customerId: ids.c450Id,
      branchId: hqBranchId,
      status: "Sent",
      invoiceDate: today,
      dueDate: today,
      confirmDuplicate: true,
      lines: [{ productId, description: "Options 500 Widget", quantity: 1, unitPrice: 60, taxRate: 14 }],
    });
    expect(invRes.status()).toBe(201);
    const invNumber = (await invRes.json()).invoice.invoiceNumber as string;

    // 1. Invoice list & detail view show Zeta Customer 450
    await page.goto("/sales/invoices");
    await expect(page.getByText(invNumber)).toBeVisible();
    await expect(page.getByText("Zeta Customer 450").first()).toBeVisible();
    await page.getByText(invNumber).click();
    const detailDlg = page.getByRole("dialog");
    await expect(detailDlg).toBeVisible();
    await expect(detailDlg).toContainText("Zeta Customer 450");
    await page.keyboard.press("Escape");

    // 2. New Invoice modal: search-as-you-type for customer #450 via keyboard & submit
    await page.getByRole("button", { name: /New Invoice/i }).click();
    const createDlg = page.getByRole("dialog").first();
    await expect(createDlg).toBeVisible();
    const custCombobox = createDlg.getByRole("combobox", { name: /Customer/i });
    await custCombobox.click();
    const searchInput = page.getByPlaceholder(/Search customer/i);
    await searchInput.fill("Zeta Customer 450");
    await expect(page.getByRole("option", { name: /Zeta Customer 450/i })).toBeVisible();
    await searchInput.press("ArrowDown");
    await searchInput.press("Enter");
    await expect(custCombobox).toHaveText(/Zeta Customer 450/);

    const prodSearch = createDlg.getByPlaceholder(/Search product|Select product|SKU/i).first();
    await prodSearch.click();
    await prodSearch.fill("Options 500 Widget");
    await page.getByRole("option", { name: /Options 500 Widget/i }).first().click();

    const saveResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/sales-invoices") && res.request().method() === "POST"
    );
    await createDlg.getByRole("button", { name: /^Save$/i }).click();
    const saveRes = await saveResPromise;
    expect(saveRes.status()).toBe(201);
    await expect(createDlg).toBeHidden({ timeout: 10_000 });

    // 3. View Sales Order (/sales/orders/:orderId) displays Zeta Customer 450 despite 500 customers
    await page.goto(`/sales/orders/${soId}`);
    await expect(page.getByRole("heading", { level: 1, name: soNumber })).toBeVisible();
    await expect(page.getByRole("combobox", { name: /Customer/i })).toHaveText(/Zeta Customer 450/);

    // 4. Edit Sales Order (/sales/orders/:orderId/edit): Zeta Customer 450 shown initially,
    //    change via keyboard search-as-you-type to Zeta Customer 480, save, reload, confirm persisted!
    await page.goto(`/sales/orders/${soId}/edit`);
    await expect(page.getByRole("heading", { level: 1, name: soNumber })).toBeVisible();
    const editCombobox = page.getByRole("combobox", { name: /Customer/i });
    await expect(editCombobox).toHaveText(/Zeta Customer 450/);

    await editCombobox.click();
    const editSearch = page.getByPlaceholder(/Search customer/i);
    await editSearch.fill("Zeta Customer 480");
    await expect(page.getByRole("option", { name: /Zeta Customer 480/i })).toBeVisible();
    await editSearch.press("ArrowDown");
    await editSearch.press("Enter");
    await expect(editCombobox).toHaveText(/Zeta Customer 480/);

    const updateSoResPromise = page.waitForResponse(
      (res) => res.url().includes(`/api/sales-orders/${soId}`) && res.request().method() === "PUT"
    );
    await page.getByRole("button", { name: /Save as Draft/i }).click();
    const updateSoRes = await updateSoResPromise;
    expect(updateSoRes.status()).toBe(200);
    await page.waitForURL("/sales/orders", { timeout: 15_000 });

    await page.goto(`/sales/orders/${soId}/edit`);
    await expect(page.getByRole("combobox", { name: /Customer/i })).toHaveText(/Zeta Customer 480/);

    expect(pageErrors).toEqual([]);
  });
});
