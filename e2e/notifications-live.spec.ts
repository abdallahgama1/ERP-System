import { expect, test } from "@playwright/test";
import { apiRequest, attachPageErrorTracker, signupFirstAdmin } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/db";

test.describe("Live Notification Unread Badge & Lazy Menu E2E", () => {
  test.beforeAll(async () => {
    await resetTestDatabase();
  });

  test("updates unread badge live via SSE while menu stays closed and loads list when opened", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const pageErrors = attachPageErrorTracker(page);

    await signupFirstAdmin(page, {
      name: "Notif Admin",
      email: "notif-live@test.local",
      password: "StrongPassword123!",
    });

    const brRes = await apiRequest(page, "GET", "/api/branches");
    const hqBranchId = ((await brRes.json()).branches as Array<{ id: string }>)[0]!.id;

    const custRes = await apiRequest(page, "POST", "/api/customers", {
      name: "Overdue Sweep Customer",
      email: "overdue-notif@test.local",
      currency: "USD",
    });
    expect(custRes.status()).toBe(201);
    const customerId = (await custRes.json()).customer.id as string;

    const prodRes = await apiRequest(page, "POST", "/api/products", {
      sku: "NOTIF-01",
      name: "Notif Widget",
      costPrice: 10,
      sellingPrice: 50,
      initialStock: [{ branchId: hqBranchId, quantity: 10, unitCost: 10 }],
    });
    expect(prodRes.status()).toBe(201);
    const productId = (await prodRes.json()).product.id as string;

    // Create an already past-due invoice so overdue-sweep creates a live notification and emits notifications_updated
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    const invRes = await apiRequest(page, "POST", "/api/sales-invoices", {
      customerId,
      branchId: hqBranchId,
      status: "Sent",
      invoiceDate: twoDaysAgo,
      dueDate: twoDaysAgo,
      lines: [{ productId, description: "Notif Widget", quantity: 1, unitPrice: 50, taxRate: 14 }],
    });
    expect(invRes.status()).toBe(201);
    const invoiceNumber = (await invRes.json()).invoice.invoiceNumber as string;

    const notificationListRequests: string[] = [];
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (u.pathname === "/api/notifications") {
        notificationListRequests.push(u.pathname + u.search);
      }
    });

    await page.goto("/products");
    await expect(page.getByRole("heading", { level: 1, name: /Products/i })).toBeVisible();
    await expect(page.getByTestId("notification-unread-badge")).toHaveCount(0);

    // Wait briefly for SSE /api/events subscription to attach cleanly
    await page.waitForTimeout(400);

    // Trigger overdue sweep while notification bell menu remains CLOSED
    const sweepRes = await apiRequest(page, "POST", "/api/admin/jobs/overdue-sweep", {});
    expect(sweepRes.status()).toBe(200);
    expect((await sweepRes.json()).overdueInvoicesMarked).toBeGreaterThanOrEqual(1);

    // Badge updates live to "1" while the full list endpoint has still NOT been fetched
    await expect(page.getByTestId("notification-unread-badge")).toHaveText("1", { timeout: 10_000 });
    expect(notificationListRequests).toEqual([]);

    // Opening the bell menu triggers GET /api/notifications?limit=20 and renders the new item
    await page.getByRole("button", { name: /Notifications/i }).click();
    await expect(page.getByText(new RegExp(`Overdue Invoice ${invoiceNumber}`, "i"))).toBeVisible({
      timeout: 10_000,
    });
    expect(notificationListRequests.length).toBeGreaterThanOrEqual(1);

    expect(pageErrors).toEqual([]);
  });
});
