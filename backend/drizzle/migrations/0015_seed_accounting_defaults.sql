-- Forward-only migration: idempotently seed baseline accounting defaults
-- (Chart of Accounts, type-safe GL account mappings, base currency, and
-- current + next calendar fiscal years with 12 monthly periods) for every
-- existing company so hot request paths do not re-seed on every call.

INSERT INTO "chart_of_accounts" (
  "company_id",
  "code",
  "name",
  "account_type",
  "normal_balance",
  "is_system",
  "is_active"
)
SELECT
  c."id",
  d."code",
  d."name",
  d."account_type",
  d."normal_balance",
  true,
  true
FROM "companies" c
CROSS JOIN (VALUES
  ('1000', 'Cash & Bank', 'asset', 'debit'),
  ('1010', 'POS Cash Drawer', 'asset', 'debit'),
  ('1020', 'Card & Mobile Wallet Clearing', 'asset', 'debit'),
  ('1100', 'Accounts Receivable', 'asset', 'debit'),
  ('1200', 'Inventory Asset', 'asset', 'debit'),
  ('1210', 'In-Transit Inventory', 'asset', 'debit'),
  ('1220', 'Work in Progress (WIP) Inventory', 'asset', 'debit'),
  ('1300', 'Input VAT Recoverable', 'asset', 'debit'),
  ('1500', 'Fixed Assets — Cost', 'asset', 'debit'),
  ('1510', 'Accumulated Depreciation', 'asset', 'credit'),
  ('2000', 'Accounts Payable', 'liability', 'credit'),
  ('2100', 'Goods Received Not Invoiced (GRNI)', 'liability', 'credit'),
  ('2200', 'Customer Retainers & Advances', 'liability', 'credit'),
  ('2300', 'Output VAT Payable', 'liability', 'credit'),
  ('2400', 'Employee Expense Reimbursements Payable', 'liability', 'credit'),
  ('3000', 'Opening Balance Equity', 'equity', 'credit'),
  ('3100', 'Retained Earnings', 'equity', 'credit'),
  ('4000', 'Sales Revenue', 'revenue', 'credit'),
  ('5000', 'Cost of Goods Sold', 'expense', 'debit'),
  ('5100', 'Inventory Adjustment & Shrinkage', 'expense', 'debit'),
  ('5200', 'Inventory Write-Off Expense', 'expense', 'debit'),
  ('5400', 'Cash Over & Short', 'expense', 'debit'),
  ('5500', 'General Operating Expenses', 'expense', 'debit'),
  ('5600', 'Realized FX Gain & Loss', 'expense', 'debit'),
  ('5610', 'Unrealized FX Gain & Loss', 'expense', 'debit'),
  ('5700', 'Depreciation Expense', 'expense', 'debit'),
  ('5710', 'Gain & Loss on Asset Disposal', 'expense', 'debit'),
  ('5900', 'Purchase Price & Rounding Variance', 'expense', 'debit')
) AS d("code", "name", "account_type", "normal_balance")
ON CONFLICT ("company_id", "code") DO NOTHING;--> statement-breakpoint

INSERT INTO "gl_account_mappings" ("company_id", "mapping_key", "account_id")
SELECT coa."company_id", m."mapping_key", coa."id"
FROM "chart_of_accounts" coa
INNER JOIN (VALUES
  ('1000', 'default_cash_bank', 'asset'),
  ('1010', 'pos_cash_drawer', 'asset'),
  ('1020', 'card_clearing', 'asset'),
  ('1100', 'accounts_receivable', 'asset'),
  ('1200', 'inventory_asset', 'asset'),
  ('1210', 'in_transit_inventory', 'asset'),
  ('1220', 'wip_inventory', 'asset'),
  ('1300', 'input_vat', 'asset'),
  ('1500', 'fixed_assets_cost', 'asset'),
  ('1510', 'accumulated_depreciation', 'asset'),
  ('2000', 'accounts_payable', 'liability'),
  ('2100', 'grni', 'liability'),
  ('2200', 'retainer_liability', 'liability'),
  ('2300', 'output_vat', 'liability'),
  ('2400', 'employee_reimbursements', 'liability'),
  ('3000', 'opening_equity', 'equity'),
  ('3100', 'retained_earnings', 'equity'),
  ('4000', 'sales_revenue', 'revenue'),
  ('5000', 'cogs', 'expense'),
  ('5100', 'inventory_adjustment', 'expense'),
  ('5200', 'write_off_expense', 'expense'),
  ('5400', 'cash_over_short', 'expense'),
  ('5500', 'operating_expenses', 'expense'),
  ('5600', 'realized_fx', 'expense'),
  ('5610', 'unrealized_fx', 'expense'),
  ('5700', 'depreciation_expense', 'expense'),
  ('5710', 'asset_disposal_gain_loss', 'expense'),
  ('5900', 'rounding_variance', 'expense')
) AS m("code", "mapping_key", "expected_type")
  ON m."code" = coa."code" AND m."expected_type" = coa."account_type"
ON CONFLICT ("company_id", "mapping_key") DO NOTHING;--> statement-breakpoint

INSERT INTO "currencies" ("company_id", "code", "name", "symbol", "decimals", "is_base", "is_active")
SELECT
  c."id",
  UPPER(COALESCE(NULLIF(BTRIM(c."base_currency"), ''), 'USD')),
  CASE UPPER(COALESCE(NULLIF(BTRIM(c."base_currency"), ''), 'USD'))
    WHEN 'USD' THEN 'US Dollar'
    WHEN 'EUR' THEN 'Euro'
    WHEN 'GBP' THEN 'British Pound'
    WHEN 'EGP' THEN 'Egyptian Pound'
    WHEN 'SAR' THEN 'Saudi Riyal'
    WHEN 'AED' THEN 'UAE Dirham'
    ELSE UPPER(COALESCE(NULLIF(BTRIM(c."base_currency"), ''), 'USD'))
  END,
  CASE UPPER(COALESCE(NULLIF(BTRIM(c."base_currency"), ''), 'USD'))
    WHEN 'USD' THEN '$'
    WHEN 'EUR' THEN '€'
    WHEN 'GBP' THEN '£'
    ELSE UPPER(COALESCE(NULLIF(BTRIM(c."base_currency"), ''), 'USD'))
  END,
  2,
  true,
  true
FROM "companies" c
WHERE NOT EXISTS (
  SELECT 1 FROM "currencies" cur WHERE cur."company_id" = c."id"
)
ON CONFLICT ("company_id", "code") DO NOTHING;--> statement-breakpoint

INSERT INTO "fiscal_years" ("company_id", "name", "start_date", "end_date", "status")
SELECT
  c."id",
  'FY ' || y."yr"::text,
  make_timestamptz(y."yr", 1, 1, 0, 0, 0, 'UTC'),
  make_timestamptz(y."yr", 12, 31, 23, 59, 59.999, 'UTC'),
  'open'
FROM "companies" c
CROSS JOIN (
  SELECT EXTRACT(YEAR FROM (now() AT TIME ZONE 'UTC'))::int AS "yr"
  UNION ALL
  SELECT (EXTRACT(YEAR FROM (now() AT TIME ZONE 'UTC'))::int + 1) AS "yr"
) y
WHERE NOT EXISTS (
  SELECT 1 FROM "fiscal_years" fy
  WHERE fy."company_id" = c."id" AND fy."name" = 'FY ' || y."yr"::text
)
ON CONFLICT ("company_id", "name") DO NOTHING;--> statement-breakpoint

INSERT INTO "fiscal_periods" (
  "company_id",
  "fiscal_year_id",
  "period_number",
  "name",
  "start_date",
  "end_date",
  "status"
)
SELECT
  fy."company_id",
  fy."id",
  m."m_num",
  EXTRACT(YEAR FROM (fy."start_date" AT TIME ZONE 'UTC'))::int::text || '-' || lpad(m."m_num"::text, 2, '0'),
  make_timestamptz(EXTRACT(YEAR FROM (fy."start_date" AT TIME ZONE 'UTC'))::int, m."m_num", 1, 0, 0, 0, 'UTC'),
  (make_timestamptz(EXTRACT(YEAR FROM (fy."start_date" AT TIME ZONE 'UTC'))::int, m."m_num", 1, 0, 0, 0, 'UTC') + interval '1 month' - interval '1 millisecond'),
  'open'
FROM "fiscal_years" fy
CROSS JOIN generate_series(1, 12) AS m("m_num")
WHERE fy."name" ~ '^FY [0-9]{4}$'
  AND NOT EXISTS (
    SELECT 1 FROM "fiscal_periods" fp
    WHERE fp."fiscal_year_id" = fy."id" AND fp."period_number" = m."m_num"
  )
ON CONFLICT ("fiscal_year_id", "period_number") DO NOTHING;
