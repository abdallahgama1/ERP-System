import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { apiRequest, attachPageErrorTracker, signupFirstAdmin } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/db";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type FaultAction =
  | { kind: "status"; status: number; body: Record<string, unknown>; hold?: boolean }
  | { kind: "abort"; hold?: boolean }
  | { kind: "continue"; hold?: boolean };

interface CapturedAttempt {
  key: string | null;
  body: Record<string, unknown> | null;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  resolved: boolean;
}

function makeDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  const d: Deferred = {
    promise,
    resolved: false,
    resolve: () => {
      if (!d.resolved) {
        d.resolved = true;
        resolve();
      }
    },
  };
  return d;
}

/**
 * Intercepts a sequence of POST requests with explicit per-attempt request/completion events
 * and deterministic `hold: true` gates (zero fixed-sleep timing margins).
 */
async function interceptPostSequence(page: Page, urlPattern: string, actions: FaultAction[]) {
  const captured: CapturedAttempt[] = [];
  const startedGates: Deferred[] = actions.map(() => makeDeferred());
  const releaseGates: Deferred[] = actions.map((a) => {
    const d = makeDeferred();
    if (!a.hold) d.resolve();
    return d;
  });
  const doneGates: Deferred[] = actions.map(() => makeDeferred());
  let idx = 0;

  const handler = async (route: Route) => {
    const req = route.request();
    if (req.method() !== "POST") {
      await route.continue();
      return;
    }

    const attemptIdx = idx;
    idx += 1;

    let parsedBody: Record<string, unknown> | null = null;
    try {
      parsedBody = req.postDataJSON() as Record<string, unknown>;
    } catch {
      parsedBody = null;
    }

    captured.push({
      key: req.headers()["idempotency-key"] ?? null,
      body: parsedBody,
    });

    startedGates[attemptIdx]?.resolve();
    if (releaseGates[attemptIdx]) {
      await releaseGates[attemptIdx].promise;
    }

    const action = actions[attemptIdx] ?? { kind: "continue" };
    try {
      if (action.kind === "abort") {
        await route.abort("failed");
        return;
      }
      if (action.kind === "status") {
        await route.fulfill({
          status: action.status,
          contentType: "application/json",
          body: JSON.stringify(action.body),
        });
        return;
      }
      await route.continue();
    } finally {
      doneGates[attemptIdx]?.resolve();
    }
  };

  await page.route(urlPattern, handler);
  return {
    captured,
    waitForAttempt: (attemptIdx: number) => startedGates[attemptIdx]?.promise ?? Promise.resolve(),
    release: (attemptIdx: number) => releaseGates[attemptIdx]?.resolve(),
    waitForDone: (attemptIdx: number) => doneGates[attemptIdx]?.promise ?? Promise.resolve(),
    remove: async () => {
      for (const g of releaseGates) g.resolve();
      await page.unroute(urlPattern, handler);
    },
  };
}

/**
 * Clicks submit against a held attempt, proves React entered `pending=true` (disabled button),
 * optionally verifies spinner + 3s "Still working...", releases the fault, and waits for
 * React to finish error handling and transition `pending: true -> false` (button re-enabled).
 */
async function submitHeldFaultAndWaitForRecovery(
  submitBtn: Locator,
  seq: Awaited<ReturnType<typeof interceptPostSequence>>,
  attemptIdx: number,
  options: { dialog?: Locator; verifySlowIndicator?: boolean } = {}
): Promise<void> {
  await submitBtn.click();
  await seq.waitForAttempt(attemptIdx);
  await expect(submitBtn).toBeDisabled({ timeout: 3_000 });
  if (options.verifySlowIndicator && options.dialog) {
    await expect(options.dialog.getByTestId("submit-spinner")).toBeVisible({ timeout: 3_000 });
    await expect(options.dialog.getByTestId("submit-still-working")).toBeVisible({ timeout: 8_000 });
  }
  seq.release(attemptIdx);
  await seq.waitForDone(attemptIdx);
  await expect(submitBtn).toBeEnabled({ timeout: 8_000 });
}

test.describe("Error-Path Idempotency, Recovery & Cross-Refresh Duplicate E2E (Event-Gated)", () => {
  test.beforeAll(async () => {
    await resetTestDatabase();
  });

  test("verifies 500 retry (same key), 400/409 validation (new key), network abort, dialog close/reopen, and POSSIBLE_DUPLICATE across Add Branch, Sales Invoice, Received Payment, and POS Checkout", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const pageErrors = attachPageErrorTracker(page);

    await signupFirstAdmin(page, {
      name: "ErrorPath Admin",
      email: "errorpath-e2e@test.local",
      password: "Password123!",
    });

    const branchesInitRes = await apiRequest(page, "GET", "/api/branches");
    const hqBranchId = ((await branchesInitRes.json()).branches as Array<{ id: string }>)[0].id;

    const custSeedRes = await apiRequest(page, "POST", "/api/customers", {
      name: "Delta ErrorPath Customer",
      email: "delta-ep@test.local",
    });
    expect(custSeedRes.status()).toBe(201);

    const prodSeedRes = await apiRequest(page, "POST", "/api/products", {
      sku: "EP-SKU-01",
      barcode: "6220003334445",
      name: "ErrorPath Widget",
      costPrice: 30,
      sellingPrice: 100,
      initialStock: [{ branchId: hqBranchId, quantity: 50, unitCost: 30 }],
    });
    expect(prodSeedRes.status()).toBe(201);

    // =========================================================================
    // 1. ADD BRANCH: (a) 500 -> SAME key, (b) 409 dup -> NEW key, (c) abort -> SAME key, (d) close & reopen
    // =========================================================================
    await page.goto("/branches");
    await page.getByRole("button", { name: /Add Branch/i }).click();
    const branchDialog = page.getByRole("dialog");
    await expect(branchDialog).toBeVisible();

    await branchDialog.locator("#branch_name").fill("Suez Error Branch");
    await branchDialog.locator("#branch_location").fill("Port Road");
    await branchDialog.locator("#contact_number").fill("+201001234567");

    // (a) Held 500 on first attempt -> spinner + "Still working..." -> release -> re-enables -> retry sends SAME key -> 201
    const br500 = await interceptPostSequence(page, "**/api/branches", [
      { kind: "status", status: 500, body: { message: "Simulated 500", code: "SERVER_ERROR" }, hold: true },
      { kind: "continue" },
    ]);
    const brSubmit = branchDialog.locator('button[type="submit"]');
    await submitHeldFaultAndWaitForRecovery(brSubmit, br500, 0, {
      dialog: branchDialog,
      verifySlowIndicator: true,
    });
    await expect(branchDialog.locator("#branch_name")).toHaveValue("Suez Error Branch");

    // Retry sends EXACT SAME Idempotency-Key and succeeds
    await brSubmit.click();
    await br500.waitForDone(1);
    await expect(branchDialog).toBeHidden({ timeout: 15_000 });
    await br500.remove();

    expect(br500.captured).toHaveLength(2);
    expect(br500.captured[0].key).toMatch(UUID_RE);
    expect(br500.captured[1].key).toBe(br500.captured[0].key);

    const brList1 = (await (await apiRequest(page, "GET", "/api/branches")).json()).branches as Array<{ name: string }>;
    expect(brList1.filter((b) => b.name === "Suez Error Branch")).toHaveLength(1);

    // (b) Validation 409 (real duplicate branch name) -> form stays editable with values intact -> edit & retry sends NEW key
    await page.getByRole("button", { name: /Add Branch/i }).click();
    await expect(branchDialog).toBeVisible();
    await branchDialog.locator("#branch_name").fill("Suez Error Branch");
    await branchDialog.locator("#branch_location").fill("Port Road 2");
    await branchDialog.locator("#contact_number").fill("+201001234568");

    const br409 = await interceptPostSequence(page, "**/api/branches", [
      { kind: "continue", hold: true },
      { kind: "continue" },
    ]);
    const br409ResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/branches") && res.request().method() === "POST"
    );
    await brSubmit.click();
    await br409.waitForAttempt(0);
    await expect(brSubmit).toBeDisabled({ timeout: 3_000 });
    br409.release(0);
    const br409Res = await br409ResPromise;
    expect(br409Res.status()).toBe(409);
    await expect(brSubmit).toBeEnabled({ timeout: 8_000 });
    await expect(branchDialog).toBeVisible();
    await expect(branchDialog.locator("#branch_name")).toHaveValue("Suez Error Branch");
    await expect(branchDialog.locator("#branch_location")).toHaveValue("Port Road 2");

    // Edit branch name and resubmit -> must use a NEW Idempotency-Key
    await branchDialog.locator("#branch_name").fill("Suez Second Branch");
    await brSubmit.click();
    await br409.waitForDone(1);
    await expect(branchDialog).toBeHidden({ timeout: 15_000 });
    await br409.remove();

    expect(br409.captured).toHaveLength(2);
    expect(br409.captured[0].key).toMatch(UUID_RE);
    expect(br409.captured[1].key).toMatch(UUID_RE);
    expect(br409.captured[1].key).not.toBe(br409.captured[0].key);

    // (c) Network abort -> button re-enables -> retry sends SAME key -> succeeds
    await page.getByRole("button", { name: /Add Branch/i }).click();
    await expect(branchDialog).toBeVisible();
    await branchDialog.locator("#branch_name").fill("Tanta Abort Branch");
    await branchDialog.locator("#branch_location").fill("Center");
    await branchDialog.locator("#contact_number").fill("+201001234569");

    const brAbort = await interceptPostSequence(page, "**/api/branches", [
      { kind: "abort", hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(brSubmit, brAbort, 0);
    await expect(branchDialog).toBeVisible();
    await expect(branchDialog.locator("#branch_name")).toHaveValue("Tanta Abort Branch");

    await brSubmit.click();
    await brAbort.waitForDone(1);
    await expect(branchDialog).toBeHidden({ timeout: 15_000 });
    await brAbort.remove();

    expect(brAbort.captured).toHaveLength(2);
    expect(brAbort.captured[1].key).toBe(brAbort.captured[0].key);

    // (d) Close & reopen dialog after failure -> no stuck spinner/disabled state, fresh key
    await page.getByRole("button", { name: /Add Branch/i }).click();
    await expect(branchDialog).toBeVisible();
    await branchDialog.locator("#branch_name").fill("Temp Failing Branch");
    await branchDialog.locator("#branch_location").fill("Temp");
    await branchDialog.locator("#contact_number").fill("+201001234570");

    const brCloseReopen = await interceptPostSequence(page, "**/api/branches", [
      { kind: "status", status: 500, body: { message: "Fail before close", code: "SERVER_ERROR" }, hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(brSubmit, brCloseReopen, 0);
    await branchDialog.getByRole("button", { name: /^Cancel$/i }).click();
    await expect(branchDialog).toBeHidden();

    // Reopen -> clean form, enabled submit button, fresh key
    await page.getByRole("button", { name: /Add Branch/i }).click();
    await expect(branchDialog).toBeVisible();
    await expect(branchDialog.locator("#branch_name")).toHaveValue("");
    await expect(brSubmit).toBeEnabled();
    await expect(branchDialog.getByTestId("submit-spinner")).toHaveCount(0);

    await branchDialog.locator("#branch_name").fill("Reopened Clean Branch");
    await branchDialog.locator("#branch_location").fill("Clean Street");
    await branchDialog.locator("#contact_number").fill("+201001234571");
    await brSubmit.click();
    await brCloseReopen.waitForDone(1);
    await expect(branchDialog).toBeHidden({ timeout: 15_000 });
    await brCloseReopen.remove();

    expect(brCloseReopen.captured).toHaveLength(2);
    expect(brCloseReopen.captured[1].key).not.toBe(brCloseReopen.captured[0].key);

    // =========================================================================
    // 2. SALES INVOICE: (a) 500 -> SAME key, (b) 409 POSSIBLE_DUPLICATE -> confirm dialog & NEW key,
    //                   (c) abort -> SAME key, (d) close & reopen
    // =========================================================================
    await page.goto("/sales/invoices");

    const openAndFillInvoice = async (noteText: string) => {
      await page.getByRole("button", { name: /New Invoice/i }).click();
      const dlg = page.getByRole("dialog").first();
      await expect(dlg).toBeVisible();
      await dlg.getByRole("combobox", { name: /Customer/i }).click();
      await page.getByRole("option", { name: /Delta ErrorPath Customer/i }).click();
      const prodSearch = dlg.getByPlaceholder(/Search product|Select product|SKU/i).first();
      await prodSearch.click();
      await prodSearch.fill("ErrorPath Widget");
      await page.getByText(/ErrorPath Widget/i).first().click();
      await dlg.locator("#inv-notes").fill(noteText);
      return dlg;
    };

    // (a) Held 500 -> spinner + "Still working..." -> release -> re-enables -> retry sends SAME key -> 201
    const invDialog = await openAndFillInvoice("Invoice 500 retry");
    const invSubmit = invDialog.getByRole("button", { name: /^Save$/i });
    const inv500 = await interceptPostSequence(page, "**/api/sales-invoices", [
      { kind: "status", status: 500, body: { message: "Simulated invoice 500" }, hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(invSubmit, inv500, 0, {
      dialog: invDialog,
      verifySlowIndicator: true,
    });
    await expect(invDialog.locator("#inv-notes")).toHaveValue("Invoice 500 retry");

    await invSubmit.click();
    await inv500.waitForDone(1);
    await expect(invDialog).toBeHidden({ timeout: 15_000 });
    await inv500.remove();

    expect(inv500.captured).toHaveLength(2);
    expect(inv500.captured[0].key).toMatch(UUID_RE);
    expect(inv500.captured[1].key).toBe(inv500.captured[0].key);

    // (b) Cross-refresh 409 POSSIBLE_DUPLICATE -> dialog stays intact + PossibleDuplicateDialog appears -> confirm sends NEW key + confirmDuplicate=true
    const invDupDialog = await openAndFillInvoice("Intentional second invoice");
    const invDupSubmit = invDupDialog.getByRole("button", { name: /^Save$/i });
    const inv409 = await interceptPostSequence(page, "**/api/sales-invoices", [
      { kind: "continue", hold: true },
      { kind: "continue" },
    ]);
    await invDupSubmit.click();
    await inv409.waitForAttempt(0);
    await expect(invDupSubmit).toBeDisabled({ timeout: 3_000 });
    inv409.release(0);
    const dupModal = page.getByTestId("possible-duplicate-dialog");
    await expect(dupModal).toBeVisible({ timeout: 8_000 });
    await expect(dupModal).toContainText(/INV-/);

    // Confirm duplicate -> sends NEW key with confirmDuplicate: true -> succeeds
    await page.getByTestId("confirm-possible-duplicate-btn").click();
    await inv409.waitForDone(1);
    await expect(dupModal).toBeHidden({ timeout: 15_000 });
    await expect(invDupDialog).toBeHidden({ timeout: 15_000 });
    await inv409.remove();

    expect(inv409.captured).toHaveLength(2);
    expect(inv409.captured[1].key).not.toBe(inv409.captured[0].key);
    expect(inv409.captured[1].body?.confirmDuplicate).toBe(true);

    // (c) Network abort + (d) Close & reopen after failure on Sales Invoice
    const invAbortDialog = await openAndFillInvoice("Abort then close");
    const invAbortSubmit = invAbortDialog.getByRole("button", { name: /^Save$/i });
    const invAbort = await interceptPostSequence(page, "**/api/sales-invoices", [{ kind: "abort", hold: true }]);
    await submitHeldFaultAndWaitForRecovery(invAbortSubmit, invAbort, 0);
    await expect(invAbortDialog.locator("#inv-notes")).toHaveValue("Abort then close");
    await invAbort.remove();

    // Close & reopen cleanly
    await invAbortDialog.getByRole("button", { name: /^Cancel$/i }).click();
    await expect(invAbortDialog).toBeHidden();
    await page.getByRole("button", { name: /New Invoice/i }).click();
    const invReopened = page.getByRole("dialog").first();
    await expect(invReopened).toBeVisible();
    await expect(invReopened.locator("#inv-notes")).toHaveValue("");
    await expect(invReopened.getByRole("button", { name: /^Save$/i })).toBeEnabled();
    await invReopened.getByRole("button", { name: /^Cancel$/i }).click();

    // =========================================================================
    // 3. RECEIVED PAYMENT: (a) 500 -> SAME key, (b) 400 validation -> NEW key,
    //                      (c) abort -> SAME key, (d) close & reopen
    // =========================================================================
    await page.goto("/sales/payments");

    const openAndFillPayment = async (amt: string, noteText: string) => {
      await page.getByRole("button", { name: /Record Payment/i }).click();
      const dlg = page.getByRole("dialog").first();
      await expect(dlg).toBeVisible();
      await dlg.getByRole("combobox").first().click();
      await page.getByRole("option", { name: /Delta ErrorPath Customer/i }).click();
      await dlg.locator('input[type="number"]').first().fill(amt);
      await dlg.locator("textarea").first().fill(noteText);
      return dlg;
    };

    // (a) Held 500 -> spinner + "Still working..." -> release -> re-enables -> retry sends SAME key -> 201
    const payDialog = await openAndFillPayment("45", "Payment 500 retry");
    const paySubmit = payDialog.getByRole("button", { name: /Record Payment/i });
    const pay500 = await interceptPostSequence(page, "**/api/received-payments", [
      { kind: "status", status: 500, body: { message: "Simulated payment 500" }, hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(paySubmit, pay500, 0, {
      dialog: payDialog,
      verifySlowIndicator: true,
    });
    await expect(payDialog.locator('input[type="number"]').first()).toHaveValue("45");

    await paySubmit.click();
    await pay500.waitForDone(1);
    await expect(payDialog).toBeHidden({ timeout: 15_000 });
    await pay500.remove();

    expect(pay500.captured).toHaveLength(2);
    expect(pay500.captured[0].key).toMatch(UUID_RE);
    expect(pay500.captured[1].key).toBe(pay500.captured[0].key);

    // (b) 400 validation error -> values stay intact & editable -> edit amount & retry sends NEW key -> succeeds
    const pay400Dialog = await openAndFillPayment("45", "Payment 400 then edit");
    const pay400Submit = pay400Dialog.getByRole("button", { name: /Record Payment/i });
    const pay400 = await interceptPostSequence(page, "**/api/received-payments", [
      { kind: "status", status: 400, body: { message: "Simulated validation 400", code: "VALIDATION_ERROR" }, hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(pay400Submit, pay400, 0);
    await expect(pay400Dialog).toBeVisible();
    await expect(pay400Dialog.locator('input[type="number"]').first()).toHaveValue("45");
    await expect(pay400Dialog.locator("textarea").first()).toHaveValue("Payment 400 then edit");

    // Change amount to 55 so it doesn't collide with the 45 payment -> must use NEW key
    await pay400Dialog.locator('input[type="number"]').first().fill("55");
    await pay400Submit.click();
    await pay400.waitForDone(1);
    await expect(pay400Dialog).toBeHidden({ timeout: 15_000 });
    await pay400.remove();

    expect(pay400.captured).toHaveLength(2);
    expect(pay400.captured[1].key).not.toBe(pay400.captured[0].key);

    // (c) Network abort + (d) Close & reopen on Received Payment
    const payAbortDialog = await openAndFillPayment("33", "Abort payment");
    const payAbortSubmit = payAbortDialog.getByRole("button", { name: /Record Payment/i });
    const payAbort = await interceptPostSequence(page, "**/api/received-payments", [
      { kind: "abort", hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(payAbortSubmit, payAbort, 0);
    await expect(payAbortDialog.locator('input[type="number"]').first()).toHaveValue("33");
    // Retry after abort sends SAME key and succeeds
    await payAbortSubmit.click();
    await payAbort.waitForDone(1);
    await expect(payAbortDialog).toBeHidden({ timeout: 15_000 });
    await payAbort.remove();
    expect(payAbort.captured).toHaveLength(2);
    expect(payAbort.captured[1].key).toBe(payAbort.captured[0].key);

    // Close & reopen after failure leaves no stuck state
    const payCloseDialog = await openAndFillPayment("21", "Close after fail");
    const payCloseSubmit = payCloseDialog.getByRole("button", { name: /Record Payment/i });
    const payClose = await interceptPostSequence(page, "**/api/received-payments", [
      { kind: "status", status: 500, body: { message: "Transient failure" }, hold: true },
    ]);
    await submitHeldFaultAndWaitForRecovery(payCloseSubmit, payClose, 0);
    await payClose.remove();
    await payCloseDialog.getByRole("button", { name: /^Cancel$/i }).click();
    await expect(payCloseDialog).toBeHidden();

    await page.getByRole("button", { name: /Record Payment/i }).click();
    const payReopened = page.getByRole("dialog").first();
    await expect(payReopened).toBeVisible();
    await expect(payReopened.getByTestId("submit-spinner")).toHaveCount(0);
    await payReopened.getByRole("button", { name: /^Cancel$/i }).click();

    // =========================================================================
    // 4. POS CHECKOUT: (a) 500 -> SAME key, (b) 400 -> NEW key, (d) close & reopen, (c) abort -> offline fallback + 1 synced sale
    // =========================================================================
    const termRes = await apiRequest(page, "POST", "/api/pos/terminals", {
      branchId: hqBranchId,
      code: "REG-EP",
      name: "ErrorPath POS",
    });
    expect(termRes.status()).toBe(201);
    const terminalId = (await termRes.json()).terminal.id as string;

    const shiftRes = await apiRequest(page, "POST", "/api/pos/shifts/open", {
      terminalId,
      openingFloat: 200,
    });
    expect(shiftRes.status()).toBe(201);

    await page.goto("/pos");
    await expect(page.getByText("ErrorPath Widget")).toBeVisible();

    const addItemAndOpenTender = async () => {
      await page.getByText("ErrorPath Widget").first().click();
      await page.getByRole("button", { name: /Charge/i }).click();
      const dlg = page.getByRole("dialog");
      await expect(dlg).toBeVisible();
      return dlg;
    };

    // (a) Held 500 -> spinner + "Still working..." -> release -> re-enables -> retry sends SAME key -> 201 (1 sale)
    const posDialog = await addItemAndOpenTender();
    const posSubmit = posDialog.getByRole("button", { name: /Complete Sale/i });
    const pos500 = await interceptPostSequence(page, "**/api/pos/checkout", [
      { kind: "status", status: 500, body: { message: "Simulated POS 500" }, hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(posSubmit, pos500, 0, {
      dialog: posDialog,
      verifySlowIndicator: true,
    });

    await posSubmit.click();
    await pos500.waitForDone(1);
    await expect(page.locator("#pos-thermal-receipt")).toBeVisible({ timeout: 15_000 });
    await pos500.remove();

    expect(pos500.captured).toHaveLength(2);
    expect(pos500.captured[0].key).toMatch(UUID_RE);
    expect(pos500.captured[1].key).toBe(pos500.captured[0].key);

    await page.getByRole("button", { name: /New Sale/i }).click();

    // (b) 400 validation error -> modal stays open & editable -> next attempt sends NEW key -> succeeds
    const pos400Dialog = await addItemAndOpenTender();
    const pos400Submit = pos400Dialog.getByRole("button", { name: /Complete Sale/i });
    const pos400 = await interceptPostSequence(page, "**/api/pos/checkout", [
      { kind: "status", status: 400, body: { message: "Simulated POS validation 400", code: "VALIDATION_ERROR" }, hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(pos400Submit, pos400, 0);
    await expect(pos400Dialog).toBeVisible();

    await pos400Submit.click();
    await pos400.waitForDone(1);
    await expect(page.locator("#pos-thermal-receipt")).toBeVisible({ timeout: 15_000 });
    await pos400.remove();

    expect(pos400.captured).toHaveLength(2);
    expect(pos400.captured[1].key).not.toBe(pos400.captured[0].key);
    await page.getByRole("button", { name: /New Sale/i }).click();

    // (d) Close & reopen SplitTenderDialog after 500 failure -> no stuck state, fresh key -> succeeds
    const posCloseDialog = await addItemAndOpenTender();
    const posCloseSubmit = posCloseDialog.getByRole("button", { name: /Complete Sale/i });
    const posClose = await interceptPostSequence(page, "**/api/pos/checkout", [
      { kind: "status", status: 500, body: { message: "Fail before close" }, hold: true },
      { kind: "continue" },
    ]);
    await submitHeldFaultAndWaitForRecovery(posCloseSubmit, posClose, 0);
    await posCloseDialog.getByRole("button", { name: /^Cancel$/i }).click();
    await expect(posCloseDialog).toBeHidden();

    // Reopen tender modal (item still in cart) -> enabled, no spinner, fresh key
    await page.getByRole("button", { name: /Charge/i }).click();
    const posReopened = page.getByRole("dialog");
    await expect(posReopened).toBeVisible();
    const posReopenedSubmit = posReopened.getByRole("button", { name: /Complete Sale/i });
    await expect(posReopenedSubmit).toBeEnabled();
    await expect(posReopened.getByTestId("submit-spinner")).toHaveCount(0);
    await posReopenedSubmit.click();
    await posClose.waitForDone(1);
    await expect(page.locator("#pos-thermal-receipt")).toBeVisible({ timeout: 15_000 });
    await posClose.remove();

    expect(posClose.captured).toHaveLength(2);
    expect(posClose.captured[1].key).not.toBe(posClose.captured[0].key);
    await page.getByRole("button", { name: /New Sale/i }).click();

    // (c) Network abort on POS checkout -> falls back cleanly to offline outbox (no stuck state) & syncs to exactly 1 server sale
    const posAbortDialog = await addItemAndOpenTender();
    const posAbortSubmit = posAbortDialog.getByRole("button", { name: /Complete Sale/i });
    const posAbort = await interceptPostSequence(page, "**/api/pos/checkout", [{ kind: "abort", hold: true }]);
    await posAbortSubmit.click();
    await posAbort.waitForAttempt(0);
    posAbort.release(0);
    await posAbort.waitForDone(0);
    await expect(page.locator("#pos-thermal-receipt")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("#pos-thermal-receipt")).toContainText("OFFLINE-");
    await posAbort.remove();

    await page.getByRole("button", { name: /New Sale/i }).click();
    // Auto-sync flushes the single offline sale cleanly -> exactly 4 total POS receipts (3 online + 1 synced offline)
    await expect(page.getByRole("button", { name: /Sync \(/i })).toBeHidden({ timeout: 15_000 });

    const receiptsRes = await apiRequest(page, "GET", `/api/pos/receipts?terminalId=${terminalId}`);
    const receiptsBody = await receiptsRes.json();
    const receipts = (receiptsBody.receipts ?? receiptsBody.items ?? []) as Array<{ id: string }>;
    expect(receipts).toHaveLength(4);

    expect(pageErrors).toEqual([]);
  });

  test("immediate un-held resubmit right as button re-enables after 409 and 400 rotates key atomically with zero 422", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await resetTestDatabase();
    const pageErrors = attachPageErrorTracker(page);

    await signupFirstAdmin(page, {
      name: "Immediate Rotate Admin",
      email: "immediate-rotate-e2e@test.local",
      password: "Password123!",
    });

    // Seed an existing branch so we can trigger a real server 409 (duplicate branch name)
    const seedRes = await apiRequest(page, "POST", "/api/branches", {
      name: "Existing Fast Branch",
      location: "Main St",
      phone: "+201001119999",
      branchType: "retail",
    });
    expect(seedRes.status()).toBe(201);

    await page.goto("/branches");
    const branchDialog = page.getByRole("dialog");
    const brSubmit = branchDialog.locator('button[type="submit"]');

    // Case A: Real un-held 409 -> as soon as button is enabled (no wait/hold), edit name and submit immediately -> 201 (no 422)
    const keys409: string[] = [];
    const statuses409: number[] = [];
    const onReq409 = (req: import("@playwright/test").Request) => {
      if (req.method() === "POST" && req.url().includes("/api/branches")) {
        keys409.push(req.headers()["idempotency-key"] ?? "");
      }
    };
    const onRes409 = (res: import("@playwright/test").Response) => {
      if (res.request().method() === "POST" && res.url().includes("/api/branches")) {
        statuses409.push(res.status());
      }
    };
    page.on("request", onReq409);
    page.on("response", onRes409);

    await page.getByRole("button", { name: /Add Branch/i }).click();
    await expect(branchDialog).toBeVisible();
    await branchDialog.locator("#branch_name").fill("Existing Fast Branch");
    await branchDialog.locator("#branch_location").fill("Fast Rd");
    await branchDialog.locator("#contact_number").fill("+201002223333");

    const firstResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/branches") && res.request().method() === "POST"
    );
    await brSubmit.click();
    const firstRes = await firstResPromise;
    expect(firstRes.status()).toBe(409);

    // Immediately edit & submit as soon as button is enabled — zero extra waiting or route holds!
    await expect(brSubmit).toBeEnabled({ timeout: 5_000 });
    await branchDialog.locator("#branch_name").fill("Unique Fast Branch 409");
    const secondResPromise = page.waitForResponse(
      (res) => res.url().includes("/api/branches") && res.request().method() === "POST"
    );
    await brSubmit.click();
    const secondRes = await secondResPromise;
    expect(secondRes.status()).toBe(201);
    await expect(branchDialog).toBeHidden({ timeout: 10_000 });

    page.off("request", onReq409);
    page.off("response", onRes409);

    expect(statuses409).toEqual([409, 201]);
    expect(keys409).toHaveLength(2);
    expect(keys409[0]).toMatch(UUID_RE);
    expect(keys409[1]).toMatch(UUID_RE);
    expect(keys409[1]).not.toBe(keys409[0]);

    // Case B: Un-held 400 -> immediately edit & submit as soon as button is enabled -> 201 (no 422)
    let first400Intercepted = false;
    const keys400: string[] = [];
    const statuses400: number[] = [];
    const routeHandler = async (route: Route) => {
      const req = route.request();
      if (req.method() !== "POST") {
        await route.continue();
        return;
      }
      keys400.push(req.headers()["idempotency-key"] ?? "");
      if (!first400Intercepted) {
        first400Intercepted = true;
        statuses400.push(400);
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ message: "Simulated validation error", code: "VALIDATION_ERROR" }),
        });
        return;
      }
      const upstream = await route.fetch();
      statuses400.push(upstream.status());
      await route.fulfill({ response: upstream });
    };
    await page.route("**/api/branches", routeHandler);

    await page.getByRole("button", { name: /Add Branch/i }).click();
    await expect(branchDialog).toBeVisible();
    await branchDialog.locator("#branch_name").fill("Branch Before 400");
    await branchDialog.locator("#branch_location").fill("Street 400");
    await branchDialog.locator("#contact_number").fill("+201003334444");

    const res400Promise = page.waitForResponse(
      (res) => res.url().includes("/api/branches") && res.request().method() === "POST"
    );
    await brSubmit.click();
    expect((await res400Promise).status()).toBe(400);

    // Immediately edit & submit as soon as button is enabled — zero extra delay!
    await expect(brSubmit).toBeEnabled({ timeout: 5_000 });
    await branchDialog.locator("#branch_name").fill("Branch After 400");
    const res201Promise = page.waitForResponse(
      (res) => res.url().includes("/api/branches") && res.request().method() === "POST"
    );
    await brSubmit.click();
    expect((await res201Promise).status()).toBe(201);
    await expect(branchDialog).toBeHidden({ timeout: 10_000 });
    await page.unroute("**/api/branches", routeHandler);

    expect(statuses400).toEqual([400, 201]);
    expect(keys400).toHaveLength(2);
    expect(keys400[0]).toMatch(UUID_RE);
    expect(keys400[1]).toMatch(UUID_RE);
    expect(keys400[1]).not.toBe(keys400[0]);

    expect(pageErrors).toEqual([]);
  });
});
