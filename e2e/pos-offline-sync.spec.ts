import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, expect, test } from "@playwright/test";
import { BASE_URL, csrfHeaders } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/db";

test.describe("POS Offline Outbox & Automatic Reconnect Sync E2E", () => {
  test.beforeAll(async () => {
    await resetTestDatabase();
  });

  test("completes sale while offline into IndexedDB outbox and syncs cleanly on reconnect", async ({
    page,
    context,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/signup");
    await page.locator("#name").fill("Offline Admin");
    await page.locator("#email").fill("offline-e2e@test.local");
    await page.locator("#password").fill("Password123!");
    await page.locator("#confirmPassword").fill("Password123!");
    await page.locator('button[type="submit"]').click();
    await page.waitForURL("/", { timeout: 20_000 });

    const branchesRes = await page.request.get("/api/branches");
    const hqId = (await branchesRes.json()).branches[0].id as string;

    const prodRes = await page.request.post("/api/products", {
      headers: csrfHeaders(),
      data: {
        sku: "OFF-01",
        barcode: "6221112223334",
        name: "Offline Coffee Cup",
        costPrice: 10,
        sellingPrice: 50,
        initialStock: [{ branchId: hqId, quantity: 10, unitCost: 10 }],
      },
    });
    expect(prodRes.status()).toBe(201);

    const termRes = await page.request.post("/api/pos/terminals", {
      headers: csrfHeaders(),
      data: { branchId: hqId, code: "REG-OFF", name: "Offline Counter" },
    });
    expect(termRes.status()).toBe(201);
    const terminalId = (await termRes.json()).terminal.id as string;

    const shiftRes = await page.request.post("/api/pos/shifts/open", {
      headers: csrfHeaders(),
      data: { terminalId, openingFloat: 100 },
    });
    expect(shiftRes.status()).toBe(201);

    // Load /pos while online so catalog + shift cache to IndexedDB
    await page.goto("/pos");
    await expect(page.getByText("Offline Coffee Cup")).toBeVisible();

    // Go offline!
    await context.setOffline(true);
    await expect(page.getByText(/^Offline$/i)).toBeVisible();

    // Tap product card and complete cash checkout offline
    await page.getByText("Offline Coffee Cup").click();
    await page.getByRole("button", { name: /Charge/i }).click();
    await page.getByRole("button", { name: /Complete Sale/i }).click();

    await expect(page.locator("#pos-thermal-receipt")).toBeVisible();
    await expect(page.locator("#pos-thermal-receipt")).toContainText("OFFLINE-");
    await page.getByRole("button", { name: /New Sale/i }).click();

    // Outbox badge should show 1 pending transaction
    await expect(page.getByRole("button", { name: /Sync \(1\)/i })).toBeVisible();

    // Reconnect -> auto-sync should flush outbox and create real server invoice
    await context.setOffline(false);
    await expect(page.getByText(/^Online$/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /Sync \(1\)/i })).toBeHidden({ timeout: 15_000 });

    const invRes = await page.request.get("/api/sales-invoices");
    expect(invRes.ok()).toBeTruthy();
    const invJson = await invRes.json();
    expect(invJson.invoices.length).toBeGreaterThanOrEqual(1);
    expect(invJson.invoices[0].invoiceNumber).toMatch(/^POS-/);

    expect(pageErrors).toEqual([]);
  });

  test("preserves active open shift and continues sales across reload, browser reopen, and offline startup", async () => {
    test.setTimeout(120_000);
    await resetTestDatabase();

    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "erp-pos-persist-"));
    const launchOpts = {
      channel: process.env.CI ? undefined : "chrome",
      headless: true,
      baseURL: BASE_URL,
    };

    try {
      // Session 1: Sign up, seed product + register + open shift, complete Sale #1, then reload & complete Sale #2
      const ctx1 = await chromium.launchPersistentContext(profileDir, launchOpts);
      const page1 = ctx1.pages()[0] ?? (await ctx1.newPage());
      const errors1: string[] = [];
      page1.on("pageerror", (e) => errors1.push(e.message));

      await page1.goto("/signup");
      await page1.locator("#name").fill("POS Persist Admin");
      await page1.locator("#email").fill("pos-persist@test.local");
      await page1.locator("#password").fill("StrongPassword123!");
      await page1.locator("#confirmPassword").fill("StrongPassword123!");
      await page1.locator('button[type="submit"]').click();
      await page1.waitForURL("/", { timeout: 20_000 });

      const branchesRes = await page1.request.get("/api/branches");
      const hqId = (await branchesRes.json()).branches[0].id as string;

      const prodRes = await page1.request.post("/api/products", {
        headers: csrfHeaders(),
        data: {
          sku: "PER-01",
          name: "Persistent Latte",
          costPrice: 12,
          sellingPrice: 40,
          initialStock: [{ branchId: hqId, quantity: 30, unitCost: 12 }],
        },
      });
      expect(prodRes.status()).toBe(201);

      const termRes = await page1.request.post("/api/pos/terminals", {
        headers: csrfHeaders(),
        data: { branchId: hqId, code: "REG-PER", name: "Persistent Register" },
      });
      expect(termRes.status()).toBe(201);
      const terminalId = (await termRes.json()).terminal.id as string;

      const shiftRes = await page1.request.post("/api/pos/shifts/open", {
        headers: csrfHeaders(),
        data: { terminalId, openingFloat: 150 },
      });
      expect(shiftRes.status()).toBe(201);

      await page1.goto("/pos");
      await expect(page1.getByText("Persistent Latte")).toBeVisible();
      await expect(page1.getByRole("button", { name: /SHF-/i })).toBeVisible();

      // Sale #1 online
      await page1.getByText("Persistent Latte").click();
      await page1.getByRole("button", { name: /Charge/i }).click();
      await page1.getByRole("button", { name: /Complete Sale/i }).click();
      await expect(page1.locator("#pos-thermal-receipt")).toBeVisible();
      await page1.getByRole("button", { name: /New Sale/i }).click();

      // (a) Page reload -> shift still recognized after completed sale -> Sale #2
      await page1.reload({ waitUntil: "domcontentloaded" });
      await expect(page1.getByText("Persistent Latte")).toBeVisible();
      await expect(page1.getByRole("button", { name: /SHF-/i })).toBeVisible();
      await page1.getByText("Persistent Latte").click();
      await page1.getByRole("button", { name: /Charge/i }).click();
      await page1.getByRole("button", { name: /Complete Sale/i }).click();
      await expect(page1.locator("#pos-thermal-receipt")).toBeVisible();
      await page1.getByRole("button", { name: /New Sale/i }).click();

      expect(errors1).toEqual([]);
      await ctx1.close();

      // (b) Browser close & reopen (new persistent browser process) -> shift recognized -> Sale #3
      const ctx2 = await chromium.launchPersistentContext(profileDir, launchOpts);
      const page2 = ctx2.pages()[0] ?? (await ctx2.newPage());
      const errors2: string[] = [];
      page2.on("pageerror", (e) => errors2.push(e.message));

      await page2.goto("/pos");
      await expect(page2.getByText("Persistent Latte")).toBeVisible();
      await expect(page2.getByRole("button", { name: /SHF-/i })).toBeVisible();
      await page2.getByText("Persistent Latte").click();
      await page2.getByRole("button", { name: /Charge/i }).click();
      await page2.getByRole("button", { name: /Complete Sale/i }).click();
      await expect(page2.locator("#pos-thermal-receipt")).toBeVisible();
      await page2.getByRole("button", { name: /New Sale/i }).click();
      await page2.waitForTimeout(400);

      expect(errors2).toEqual([]);
      await ctx2.close();

      // (c) Starting completely offline in a reopened browser -> stays on /pos, recognizes cached open shift, sells offline & syncs on reconnect
      const ctx3 = await chromium.launchPersistentContext(profileDir, launchOpts);
      let isSimulatedOffline = true;
      await ctx3.addInitScript(() => {
        // Persist simulated navigator.onLine flag in sessionStorage across navigations until cleared on reconnect
        const getOffline = () => window.name === "__pos_offline__";
        Object.defineProperty(Navigator.prototype, "onLine", {
          configurable: true,
          get: () => !getOffline(),
        });
      });
      await ctx3.route("**/api/**", async (route) => {
        if (isSimulatedOffline) {
          await route.abort("internetdisconnected");
          return;
        }
        await route.continue();
      });

      const page3 = ctx3.pages()[0] ?? (await ctx3.newPage());
      const errors3: string[] = [];
      page3.on("pageerror", (e) => errors3.push(e.message));
      await page3.evaluate(() => {
        window.name = "__pos_offline__";
      });

      // Navigate while /api/** and navigator.onLine are offline (app shell loads while backend is unreachable)
      await page3.goto("/pos", { waitUntil: "domcontentloaded" });
      await expect(page3.getByText(/^Offline$/i)).toBeVisible({ timeout: 15_000 });
      await expect(page3.getByText("Persistent Latte")).toBeVisible({ timeout: 15_000 });
      await expect(page3.getByRole("button", { name: /SHF-/i })).toBeVisible();
      expect(page3.url()).toContain("/pos");

      // Sale #4 while offline
      await page3.getByText("Persistent Latte").click();
      await page3.getByRole("button", { name: /Charge/i }).click();
      await page3.getByRole("button", { name: /Complete Sale/i }).click();
      await expect(page3.locator("#pos-thermal-receipt")).toBeVisible();
      await expect(page3.locator("#pos-thermal-receipt")).toContainText("OFFLINE-");
      await page3.getByRole("button", { name: /New Sale/i }).click();
      await expect(page3.getByRole("button", { name: /Sync \(1\)/i })).toBeVisible();

      // Come back online -> AuthContext re-verifies cookie and outbox syncs all 4 POS sales
      isSimulatedOffline = false;
      await page3.evaluate(() => {
        window.name = "";
        window.dispatchEvent(new Event("online"));
      });
      await expect(page3.getByText(/^Online$/i)).toBeVisible({ timeout: 10_000 });
      await expect(page3.getByRole("button", { name: /Sync \(1\)/i })).toBeHidden({ timeout: 20_000 });

      const invRes = await page3.request.get("/api/sales-invoices");
      expect(invRes.ok()).toBeTruthy();
      const invJson = await invRes.json();
      expect(invJson.invoices).toHaveLength(4);

      expect(errors3).toEqual([]);
      await ctx3.close();
    } finally {
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
