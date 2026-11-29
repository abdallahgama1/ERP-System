#!/usr/bin/env node
/**
 * Scale Dataset Seeder (Scratch Database ONLY)
 *
 * Seeds a realistic high-volume ERP dataset on an isolated scratch PostgreSQL database
 * for EXPLAIN ANALYZE index verification and scale latency benchmarks:
 *   - 5 branches (1 HQ + 4 operational branches)
 *   - 20,000 products + 100,000 branch_products
 *   - 2,000 customers + 500 vendors
 *   - 50,000 sales invoices (+ 50,000 invoice lines)
 *   - 40,000 balanced posted journal entries (+ 200,000 journal lines)
 *   - 100,000 stock movements across branches
 *   - Realistic volumes across received_payments, vendor_bills, payments_made,
 *     sales_orders, purchase_orders, expense_claims, notifications,
 *     bank_statement_lines, and secondary document tables
 *
 * Usage:
 *   npm run perf:seed-scale
 *   SCALE_DATABASE_URL=postgresql://erp:erp_test_password@127.0.0.1:5439/erp_scale_bench npm run perf:seed-scale
 *
 * Safety:
 *   - NEVER runs against DATABASE_URL in backend/.env.
 *   - Refuses non-local database hosts unless ALLOW_REMOTE_SCRATCH_DB=1 is set.
 *   - Refuses database names that do not look like a scratch/test/scale DB unless ALLOW_ANY_DB_NAME=1.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { register } from "tsx/esm/api";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const backendEnvPath = path.resolve(repoRoot, "backend/.env");
const DEFAULT_ADMIN_URL = "postgresql://erp:erp_test_password@127.0.0.1:5439/erp_test";
const DEFAULT_SCALE_DB_NAME = "erp_scale_bench";

const stripQuotes = (v) => (v ?? "").trim().replace(/^['"]|['"]$/g, "");

function readEnvFileVar(filePath, key) {
  if (!fs.existsSync(filePath)) return "";
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)\\s*$`));
    if (match) return stripQuotes(match[1]);
  }
  return "";
}

function buildDbUrl(baseUrl, dbName) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

const envFileDbUrl = readEnvFileVar(backendEnvPath, "DATABASE_URL");
let targetDbUrl = stripQuotes(process.env.SCALE_DATABASE_URL || process.env.SCRATCH_DATABASE_URL || "");

if (!targetDbUrl) {
  console.log("[perf:seed-scale] Ensuring local Docker Postgres 18 scratch container is running...");
  execFileSync("docker", ["compose", "-f", path.resolve(repoRoot, "docker-compose.test.yml"), "up", "-d", "--wait"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  targetDbUrl = buildDbUrl(DEFAULT_ADMIN_URL, DEFAULT_SCALE_DB_NAME);
}

// Strict safety checks
if (envFileDbUrl && targetDbUrl === envFileDbUrl) {
  console.error("REFUSING TO RUN: target URL matches DATABASE_URL in backend/.env.");
  process.exit(1);
}

let parsedTarget;
try {
  parsedTarget = new URL(targetDbUrl);
} catch {
  console.error("REFUSING TO RUN: invalid target PostgreSQL URL.");
  process.exit(1);
}

const host = parsedTarget.hostname.toLowerCase();
const isLocalHost = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "postgres-test";
if (!isLocalHost && process.env.ALLOW_REMOTE_SCRATCH_DB !== "1") {
  console.error(
    `REFUSING TO RUN: target host '${host}' is not local. Set ALLOW_REMOTE_SCRATCH_DB=1 only for a disposable scratch DB.`
  );
  process.exit(1);
}

const dbName = parsedTarget.pathname.replace(/^\//, "");
if (!/scale|scratch|bench|test/i.test(dbName) && process.env.ALLOW_ANY_DB_NAME !== "1") {
  console.error(
    `REFUSING TO RUN: database name '${dbName}' does not look like a scratch/scale/test database.`
  );
  process.exit(1);
}

async function ensureFreshScratchDatabase() {
  const adminUrl = buildDbUrl(targetDbUrl, "postgres");
  const adminSql = postgres(adminUrl, { max: 1, connect_timeout: 5 });
  try {
    await adminSql.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await adminSql.unsafe(`CREATE DATABASE "${dbName}"`);
  } finally {
    await adminSql.end({ timeout: 5 });
  }
}

async function main() {
  const startedAt = Date.now();
  console.log(`[perf:seed-scale] Recreating scratch database '${dbName}' on ${host}:${parsedTarget.port || 5432}...`);
  await ensureFreshScratchDatabase();

  process.env.DATABASE_URL = targetDbUrl;
  process.env.TEST_DATABASE_URL = targetDbUrl;
  process.env.NODE_ENV = "test";
  process.env.DISABLE_RATE_LIMIT = "true";

  const unregisterTsx = register();
  try {
    const { runMigrations } = await import("../backend/src/db/migrate.ts");
    const { buildApp } = await import("../backend/src/app.ts");
    const { closeDatabase } = await import("../backend/src/db/index.ts");

    console.log("[perf:seed-scale] Applying Drizzle migrations...");
    await runMigrations(targetDbUrl);

    // Bootstrap first admin + COMP-01 + default COA/mappings/fiscal years/tax codes via real signup endpoint
    const app = await buildApp({ logger: false, enableRateLimit: false });
    await app.ready();
    let adminUserId;
    let hqBranchId;
    try {
      const signup = await app.inject({
        method: "POST",
        url: "/api/auth/signup",
        payload: {
          name: "Scale Bench Admin",
          email: "scale-admin@bench.local",
          password: "ScaleBenchPassword123!",
        },
      });
      if (signup.statusCode !== 201) {
        throw new Error(`Admin signup failed: ${signup.statusCode} ${signup.body}`);
      }
      adminUserId = signup.json().user.id;
      const cookie = signup.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      const brRes = await app.inject({ method: "GET", url: "/api/branches", headers: { cookie } });
      hqBranchId = brRes.json().branches[0].id;
    } finally {
      await app.close();
      await closeDatabase();
    }

    const sql = postgres(targetDbUrl, { max: 4 });
    try {
      const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
      console.log("[perf:seed-scale] Seeding 5 branches, 20k products, 2k customers, 500 vendors...");

      // 1. Add 4 additional branches (total 5)
      await sql`
        INSERT INTO branches (company_id, code, name, branch_type, location, address, phone, is_active)
        SELECT
          ${COMPANY_ID}::uuid,
          'BR-' || lpad(i::text, 4, '0'),
          'Regional Branch ' || i::text,
          (CASE WHEN i <= 2 THEN 'warehouse' ELSE 'retail' END)::branch_type,
          'District ' || i::text,
          'Industrial Park #' || i::text,
          '+201000000' || i::text,
          true
        FROM generate_series(2, 5) AS i
      `;

      const branchRows = await sql`
        SELECT id, code FROM branches WHERE company_id = ${COMPANY_ID}::uuid ORDER BY code
      `;
      const branchIds = branchRows.map((b) => b.id);

      // 2. 20,000 products
      await sql`
        INSERT INTO products (
          company_id, sku, barcode, name, name_ar, description, category, brand, unit,
          cost_price, selling_price, min_stock_level, item_type, is_active, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid,
          'SKU-' || lpad(i::text, 6, '0'),
          '622' || lpad(i::text, 10, '0'),
          'Scale Product ' || i::text,
          'منتج ' || i::text,
          'High-volume benchmark catalog item #' || i::text,
          'Category ' || ((i % 20) + 1)::text,
          'Brand ' || ((i % 15) + 1)::text,
          'pcs',
          (20 + (i % 80))::numeric(14,2),
          (50 + (i % 150))::numeric(14,2),
          10,
          'stock',
          true,
          TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i * INTERVAL '15 seconds'),
          TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i * INTERVAL '15 seconds')
        FROM generate_series(1, 20000) AS i
      `;

      // 3. 100,000 branch_products (20,000 products x 5 branches)
      await sql`
        INSERT INTO branch_products (company_id, branch_id, product_id, qty_on_hand, qty_reserved, avg_cost, updated_at)
        SELECT
          ${COMPANY_ID}::uuid,
          b.id,
          p.id,
          (50 + (abs(hashtext(p.sku || b.code)) % 200))::numeric(14,3),
          0::numeric(14,3),
          p.cost_price,
          now()
        FROM products p
        CROSS JOIN branches b
        WHERE p.company_id = ${COMPANY_ID}::uuid
          AND b.company_id = ${COMPANY_ID}::uuid
      `;

      // 4. 2,000 customers + 500 vendors
      await sql`
        INSERT INTO customers (
          company_id, code, name, company, email, phone, billing_address,
          currency, payment_terms_days, is_active, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid,
          'CUST-' || lpad(i::text, 5, '0'),
          'Scale Customer ' || i::text,
          'Customer Corp ' || i::text,
          'cust' || i::text || '@scale.local',
          '+2011' || lpad(i::text, 8, '0'),
          'Cairo Industrial Zone #' || i::text,
          'USD',
          30,
          true,
          TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i * INTERVAL '2 minutes'),
          TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i * INTERVAL '2 minutes')
        FROM generate_series(1, 2000) AS i
      `;

      await sql`
        INSERT INTO vendors (
          company_id, code, name, company, email, phone, address,
          currency, payment_terms_days, is_active, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid,
          'VEND-' || lpad(i::text, 5, '0'),
          'Scale Vendor ' || i::text,
          'Vendor Group ' || i::text,
          'vend' || i::text || '@scale.local',
          '+2012' || lpad(i::text, 8, '0'),
          'Alexandria Logistics Hub #' || i::text,
          'USD',
          45,
          true,
          TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i * INTERVAL '5 minutes'),
          TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i * INTERVAL '5 minutes')
        FROM generate_series(1, 500) AS i
      `;

      // Lookup core GL account IDs for balanced journal entries
      const coaRows = await sql`
        SELECT id, code FROM chart_of_accounts WHERE company_id = ${COMPANY_ID}::uuid
      `;
      const acct = Object.fromEntries(coaRows.map((r) => [r.code, r.id]));

      console.log("[perf:seed-scale] Seeding 50,000 sales invoices + 50,000 invoice lines...");

      // 5. 50,000 sales invoices (40,000 Paid/Partially Paid/Sent + 10,000 Draft)
      await sql`
        WITH br AS (
          SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx
          FROM branches WHERE company_id = ${COMPANY_ID}::uuid
        ),
        cu AS (
          SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx
          FROM customers WHERE company_id = ${COMPANY_ID}::uuid AND is_walk_in = false
        ),
        series AS (
          SELECT
            i,
            TIMESTAMPTZ '2026-01-01 08:00:00+00' + (i * INTERVAL '9 minutes') AS ts,
            (100 + (i % 400))::numeric(14,2) AS sub_amt,
            round(((100 + (i % 400)) * 0.14)::numeric, 2)::numeric(14,2) AS tax_amt,
            CASE
              WHEN i <= 25000 THEN 'Paid'
              WHEN i <= 35000 THEN 'Partially Paid'
              WHEN i <= 40000 THEN 'Sent'
              ELSE 'Draft'
            END AS inv_status
          FROM generate_series(1, 50000) AS i
        )
        INSERT INTO sales_invoices (
          company_id, invoice_number, customer_id, branch_id, status, source,
          invoice_date, due_date, currency, fx_rate, subtotal, tax_total,
          total_amount, paid_amount, notes, created_by, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid,
          'INV-' || lpad(s.i::text, 6, '0'),
          cu.id,
          br.id,
          s.inv_status,
          'standard',
          s.ts,
          s.ts + INTERVAL '30 days',
          'USD',
          1::numeric(14,6),
          s.sub_amt,
          s.tax_amt,
          (s.sub_amt + s.tax_amt)::numeric(14,2),
          CASE
            WHEN s.inv_status = 'Paid' THEN (s.sub_amt + s.tax_amt)::numeric(14,2)
            WHEN s.inv_status = 'Partially Paid' THEN round(((s.sub_amt + s.tax_amt) * 0.5)::numeric, 2)::numeric(14,2)
            ELSE 0::numeric(14,2)
          END,
          'Scale invoice #' || s.i::text,
          ${adminUserId}::uuid,
          s.ts,
          s.ts
        FROM series s
        JOIN br ON br.idx = (s.i % 5)
        JOIN cu ON cu.idx = (s.i % 2000)
      `;

      // 50,000 sales invoice lines
      await sql`
        WITH inv AS (
          SELECT id, subtotal, tax_total, total_amount, row_number() OVER (ORDER BY invoice_number) AS rn
          FROM sales_invoices WHERE company_id = ${COMPANY_ID}::uuid
        ),
        pr AS (
          SELECT id, sku, name, cost_price, row_number() OVER (ORDER BY sku) - 1 AS idx
          FROM products WHERE company_id = ${COMPANY_ID}::uuid
        )
        INSERT INTO sales_invoice_lines (
          invoice_id, product_id, description, quantity, unit_price, unit_cost_snapshot, tax_rate, tax_amount, line_total
        )
        SELECT
          inv.id,
          pr.id,
          pr.name,
          2::numeric(14,3),
          round((inv.subtotal / 2)::numeric, 2)::numeric(14,2),
          pr.cost_price,
          14::numeric(7,4),
          inv.tax_total,
          inv.total_amount
        FROM inv
        JOIN pr ON pr.idx = ((inv.rn - 1) % 20000)
      `;

      console.log("[perf:seed-scale] Seeding 40,000 balanced posted journal entries + 200,000 journal lines...");

      // 6. 40,000 balanced posted journal entries + 5 lines each = 200,000 journal_lines
      await sql`
        INSERT INTO journal_entries (
          company_id, entry_number, entry_date, source_type, source_id, branch_id,
          reference_number, memo, status, created_by, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid,
          'JE-' || lpad(row_number() OVER (ORDER BY invoice_number)::text, 6, '0'),
          invoice_date,
          'sales_invoice',
          id,
          branch_id,
          invoice_number,
          'Auto JE for ' || invoice_number,
          'posted',
          ${adminUserId}::uuid,
          created_at
        FROM sales_invoices
        WHERE company_id = ${COMPANY_ID}::uuid AND status <> 'Draft'
      `;

      await sql`
        WITH je_inv AS (
          SELECT
            je.id AS entry_id,
            je.branch_id,
            inv.subtotal,
            inv.tax_total,
            inv.total_amount,
            round((inv.subtotal * 0.55)::numeric, 2)::numeric(14,2) AS cogs_amt
          FROM journal_entries je
          INNER JOIN sales_invoices inv ON inv.id::text = je.source_id
          WHERE je.company_id = ${COMPANY_ID}::uuid AND je.source_type = 'sales_invoice'
        )
        INSERT INTO journal_lines (
          entry_id, account_id, branch_id, description,
          debit_base, credit_base, currency, fx_rate, debit_tx, credit_tx
        )
        SELECT entry_id, ${acct["1100"]}::uuid, branch_id, 'AR Control', total_amount, 0, 'USD', 1, total_amount, 0 FROM je_inv
        UNION ALL
        SELECT entry_id, ${acct["4000"]}::uuid, branch_id, 'Sales Revenue', 0, subtotal, 'USD', 1, 0, subtotal FROM je_inv
        UNION ALL
        SELECT entry_id, ${acct["2300"]}::uuid, branch_id, 'Output VAT', 0, tax_total, 'USD', 1, 0, tax_total FROM je_inv
        UNION ALL
        SELECT entry_id, ${acct["5000"]}::uuid, branch_id, 'Cost of Goods Sold', cogs_amt, 0, 'USD', 1, cogs_amt, 0 FROM je_inv
        UNION ALL
        SELECT entry_id, ${acct["1200"]}::uuid, branch_id, 'Inventory Relief', 0, cogs_amt, 'USD', 1, 0, cogs_amt FROM je_inv
      `;

      console.log("[perf:seed-scale] Seeding 100,000 stock movements across 5 branches...");

      // 7. 100,000 stock movements across all 5 branches
      await sql`
        WITH br AS (
          SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx
          FROM branches WHERE company_id = ${COMPANY_ID}::uuid
        ),
        pr AS (
          SELECT id, cost_price, row_number() OVER (ORDER BY sku) - 1 AS idx
          FROM products WHERE company_id = ${COMPANY_ID}::uuid
        ),
        s AS (
          SELECT i, TIMESTAMPTZ '2026-01-01 06:00:00+00' + (i * INTERVAL '4 minutes') AS ts
          FROM generate_series(1, 100000) AS i
        )
        INSERT INTO stock_movements (
          company_id, branch_id, product_id, movement_type, qty_delta,
          unit_cost, balance_after, avg_cost_after, reference_type, reference_id, reference_number, notes, created_by, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid,
          br.id,
          pr.id,
          (CASE WHEN s.i % 2 = 0 THEN 'sales_invoice' ELSE 'purchase_receive' END)::movement_type,
          CASE WHEN s.i % 2 = 0 THEN -2::numeric(14,3) ELSE 5::numeric(14,3) END,
          pr.cost_price,
          100::numeric(14,3),
          pr.cost_price,
          CASE WHEN s.i % 2 = 0 THEN 'sales_invoice' ELSE 'purchase_receive' END,
          'SCALE-REF-' || s.i::text,
          'REF-' || lpad(s.i::text, 6, '0'),
          'Scale stock movement #' || s.i::text,
          ${adminUserId}::uuid,
          s.ts
        FROM s
        JOIN br ON br.idx = (s.i % 5)
        JOIN pr ON pr.idx = (s.i % 20000)
      `;

      console.log("[perf:seed-scale] Seeding secondary documents (payments, bills, orders, expenses, notifications, bank lines)...");

      // 8. 5,000 received_payments
      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        cu AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM customers WHERE company_id = ${COMPANY_ID}::uuid AND is_walk_in = false),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-02 09:00:00+00' + (i * INTERVAL '45 minutes') AS ts FROM generate_series(1, 5000) AS i)
        INSERT INTO received_payments (
          company_id, payment_number, customer_id, branch_id, payment_date,
          amount, currency, fx_rate, payment_method, status, created_by, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'RP-' || lpad(s.i::text, 6, '0'), cu.id, br.id, s.ts,
          (150 + (s.i % 300))::numeric(14,2), 'USD', 1, 'bank_transfer', 'Posted', ${adminUserId}::uuid, s.ts
        FROM s JOIN br ON br.idx = (s.i % 5) JOIN cu ON cu.idx = (s.i % 2000)
      `;

      // 9. 3,000 vendor_bills + 2,000 payments_made + 3,000 sales_orders + 2,000 purchase_orders
      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        vn AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM vendors WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-02 10:00:00+00' + (i * INTERVAL '1 hour') AS ts FROM generate_series(1, 3000) AS i)
        INSERT INTO vendor_bills (
          company_id, bill_number, vendor_id, branch_id, status, source, bill_date, due_date,
          currency, fx_rate, subtotal, tax_total, total_amount, paid_amount,
          created_by, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'BILL-' || lpad(s.i::text, 6, '0'), vn.id, br.id,
          CASE WHEN s.i % 3 = 0 THEN 'Paid' ELSE 'Open' END, 'standard', s.ts, s.ts + INTERVAL '30 days',
          'USD', 1, 200::numeric(14,2), 28::numeric(14,2), 228::numeric(14,2),
          CASE WHEN s.i % 3 = 0 THEN 228::numeric(14,2) ELSE 0::numeric(14,2) END,
          ${adminUserId}::uuid, s.ts, s.ts
        FROM s JOIN br ON br.idx = (s.i % 5) JOIN vn ON vn.idx = (s.i % 500)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        vn AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM vendors WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-03 10:00:00+00' + (i * INTERVAL '2 hours') AS ts FROM generate_series(1, 2000) AS i)
        INSERT INTO payments_made (
          company_id, payment_number, vendor_id, branch_id, payment_date,
          amount, currency, fx_rate, payment_method, status, created_by, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'PM-' || lpad(s.i::text, 6, '0'), vn.id, br.id, s.ts,
          228::numeric(14,2), 'USD', 1, 'bank_transfer', 'Posted', ${adminUserId}::uuid, s.ts
        FROM s JOIN br ON br.idx = (s.i % 5) JOIN vn ON vn.idx = (s.i % 500)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        cu AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM customers WHERE company_id = ${COMPANY_ID}::uuid AND is_walk_in = false),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-02 08:00:00+00' + (i * INTERVAL '1 hour') AS ts FROM generate_series(1, 3000) AS i)
        INSERT INTO sales_orders (
          company_id, so_number, customer_id, branch_id, status, order_date,
          currency, fx_rate, subtotal, tax_total, total_amount, created_by, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'SO-' || lpad(s.i::text, 6, '0'), cu.id, br.id, 'Confirmed', s.ts,
          'USD', 1, 300::numeric(14,2), 42::numeric(14,2), 342::numeric(14,2), ${adminUserId}::uuid, s.ts, s.ts
        FROM s JOIN br ON br.idx = (s.i % 5) JOIN cu ON cu.idx = (s.i % 2000)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        vn AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM vendors WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-02 08:00:00+00' + (i * INTERVAL '2 hours') AS ts FROM generate_series(1, 2000) AS i)
        INSERT INTO purchase_orders (
          company_id, po_number, vendor_id, branch_id, status, order_date,
          currency, fx_rate, subtotal, tax_total, total_amount, created_by, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'PO-' || lpad(s.i::text, 6, '0'), vn.id, br.id, 'Issued', s.ts,
          'USD', 1, 400::numeric(14,2), 56::numeric(14,2), 456::numeric(14,2), ${adminUserId}::uuid, s.ts, s.ts
        FROM s JOIN br ON br.idx = (s.i % 5) JOIN vn ON vn.idx = (s.i % 500)
      `;

      // 10. 2,000 expense_claims + 5,000 notifications + 1 treasury account + 3,000 bank_statement_lines
      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-02 12:00:00+00' + (i * INTERVAL '2 hours') AS ts FROM generate_series(1, 2000) AS i)
        INSERT INTO expense_claims (
          company_id, claim_number, claim_date, branch_id, submitted_by, submitted_by_name,
          payee_name, payment_mode, status, subtotal, tax_total, total_amount, currency, created_at, updated_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'EXP-' || lpad(s.i::text, 6, '0'), s.ts, br.id,
          ${adminUserId}::uuid, 'Scale Bench Admin', 'Operational Vendor #' || s.i::text, 'reimburse',
          CASE WHEN s.i % 3 = 0 THEN 'paid' ELSE 'submitted' END,
          75::numeric(14,2), 10.50::numeric(14,2), 85.50::numeric(14,2), 'USD', s.ts, s.ts
        FROM s JOIN br ON br.idx = (s.i % 5)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-01 00:00:00+00' + (i * INTERVAL '1 hour') AS ts FROM generate_series(1, 5000) AS i)
        INSERT INTO notifications (company_id, type, title, message, branch_id, user_id, entity_type, created_at)
        SELECT
          ${COMPANY_ID}::uuid, 'info', 'Scale Alert #' || s.i::text,
          'Generated notification for benchmark #' || s.i::text,
          br.id, NULL, 'sales_invoice', s.ts
        FROM s JOIN br ON br.idx = (s.i % 5)
      `;

      // Treasury account + bank statement + 3,000 statement lines
      const [trAcct] = await sql`
        INSERT INTO treasury_accounts (
          company_id, code, name, account_type, currency, gl_account_id, branch_id, source, is_active
        )
        VALUES (
          ${COMPANY_ID}::uuid, 'BNK-SCALE-01', 'Scale Operating Bank', 'bank', 'USD',
          ${acct["1000"]}::uuid, ${hqBranchId}::uuid, 'manual', true
        )
        RETURNING id
      `;
      const [stmt] = await sql`
        INSERT INTO bank_statements (
          company_id, treasury_account_id, statement_number, file_name, line_count, imported_by
        )
        VALUES (
          ${COMPANY_ID}::uuid, ${trAcct.id}::uuid, 'STMT-SCALE-01', '2026-scale.csv', 3000, ${adminUserId}::uuid
        )
        RETURNING id
      `;
      await sql`
        WITH s AS (SELECT i, TIMESTAMPTZ '2026-01-01 09:00:00+00' + (i * INTERVAL '2 hours') AS ts FROM generate_series(1, 3000) AS i)
        INSERT INTO bank_statement_lines (
          company_id, statement_id, treasury_account_id, line_date, reference, description,
          amount, status, fingerprint, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, ${stmt.id}::uuid, ${trAcct.id}::uuid, s.ts,
          'REF-' || lpad(s.i::text, 6, '0'), 'Bank txn #' || s.i::text,
          (CASE WHEN s.i % 2 = 0 THEN 125.00 ELSE -80.00 END)::numeric(14,2),
          'unmatched', 'fp-scale-' || s.i::text, s.ts
        FROM s
      `;

      // Secondary document tables (500 rows each so EXPLAIN ANALYZE exercises composite indexes)
      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        cu AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM customers WHERE company_id = ${COMPANY_ID}::uuid AND is_walk_in = false),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-05 08:00:00+00' + (i * INTERVAL '6 hours') AS ts FROM generate_series(1, 500) AS i)
        INSERT INTO retainer_invoices (
          company_id, retainer_number, customer_id, branch_id, status, issue_date,
          currency, fx_rate, amount, paid_amount, applied_amount, created_by, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'RET-' || lpad(s.i::text, 5, '0'), cu.id, br.id, 'Sent', s.ts,
          'USD', 1, 500, 0, 0, ${adminUserId}::uuid, s.ts
        FROM s JOIN br ON br.idx = (s.i % 5) JOIN cu ON cu.idx = (s.i % 2000)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-05 09:00:00+00' + (i * INTERVAL '6 hours') AS ts FROM generate_series(1, 500) AS i)
        INSERT INTO stock_adjustments (
          company_id, adjustment_number, branch_id, reason, status, created_by, created_by_name, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'ADJ-' || lpad(s.i::text, 5, '0'), br.id, 'Cycle Count', 'Applied',
          ${adminUserId}::uuid, 'Scale Bench Admin', s.ts
        FROM s JOIN br ON br.idx = (s.i % 5)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-05 10:00:00+00' + (i * INTERVAL '6 hours') AS ts FROM generate_series(1, 500) AS i)
        INSERT INTO stock_write_offs (
          company_id, write_off_number, branch_id, reason, status, created_by, created_by_name, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'WO-' || lpad(s.i::text, 5, '0'), br.id, 'Damaged', 'Posted',
          ${adminUserId}::uuid, 'Scale Bench Admin', s.ts
        FROM s JOIN br ON br.idx = (s.i % 5)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-05 11:00:00+00' + (i * INTERVAL '6 hours') AS ts FROM generate_series(1, 500) AS i)
        INSERT INTO stock_transfers (
          company_id, transfer_number, from_branch_id, to_branch_id, status, created_by, created_by_name, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'TR-' || lpad(s.i::text, 5, '0'), br1.id, br2.id, 'Received',
          ${adminUserId}::uuid, 'Scale Bench Admin', s.ts
        FROM s
        JOIN br br1 ON br1.idx = (s.i % 5)
        JOIN br br2 ON br2.idx = ((s.i + 1) % 5)
      `;

      await sql`
        WITH br AS (SELECT id, row_number() OVER (ORDER BY code) - 1 AS idx FROM branches WHERE company_id = ${COMPANY_ID}::uuid),
        s AS (SELECT i, TIMESTAMPTZ '2026-01-05 12:00:00+00' + (i * INTERVAL '6 hours') AS ts FROM generate_series(1, 500) AS i)
        INSERT INTO stock_sessions (
          company_id, session_number, branch_id, name, status, created_by_user_id, created_by_name, created_at
        )
        SELECT
          ${COMPANY_ID}::uuid, 'SES-' || lpad(s.i::text, 5, '0'), br.id, 'Cycle Count #' || s.i::text, 'Completed'::session_status,
          ${adminUserId}::uuid, 'Scale Bench Admin', s.ts
        FROM s JOIN br ON br.idx = (s.i % 5)
      `;

      console.log("[perf:seed-scale] Running ANALYZE on all seeded tables...");
      await sql.unsafe("ANALYZE");

      const [counts] = await sql`
        SELECT
          (SELECT count(*)::int FROM branches) AS branches,
          (SELECT count(*)::int FROM products) AS products,
          (SELECT count(*)::int FROM branch_products) AS branch_products,
          (SELECT count(*)::int FROM customers) AS customers,
          (SELECT count(*)::int FROM vendors) AS vendors,
          (SELECT count(*)::int FROM sales_invoices) AS sales_invoices,
          (SELECT count(*)::int FROM journal_entries) AS journal_entries,
          (SELECT count(*)::int FROM journal_lines) AS journal_lines,
          (SELECT count(*)::int FROM stock_movements) AS stock_movements,
          (SELECT count(*)::int FROM received_payments) AS received_payments,
          (SELECT count(*)::int FROM vendor_bills) AS vendor_bills,
          (SELECT count(*)::int FROM payments_made) AS payments_made,
          (SELECT count(*)::int FROM sales_orders) AS sales_orders,
          (SELECT count(*)::int FROM purchase_orders) AS purchase_orders,
          (SELECT count(*)::int FROM expense_claims) AS expense_claims,
          (SELECT count(*)::int FROM notifications) AS notifications,
          (SELECT count(*)::int FROM bank_statement_lines) AS bank_statement_lines
      `;

      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(
        JSON.stringify(
          {
            ok: true,
            database: dbName,
            elapsedSeconds: Number(elapsedSec),
            branchIdsCount: branchIds.length,
            counts,
          },
          null,
          2
        )
      );
    } finally {
      await sql.end({ timeout: 5 });
    }
  } finally {
    unregisterTsx();
  }
}

main().catch((err) => {
  console.error("[perf:seed-scale] FAILED:", err);
  process.exit(1);
});
