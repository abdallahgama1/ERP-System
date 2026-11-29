import {
  buildOffsetPageInfo,
  roundCurrency,
  type AccountTypeShared,
  type AccountingMappingIssueDto,
  type AccountingSetupHealthDto,
  type GlMappingKey,
  type NormalBalanceShared,
  type OffsetPageInfo,
  type YearEndCloseResultDto,
  type YearEndReopenResultDto,
  type closeFiscalYearSchema,
  type createAccountSchema,
  type createFiscalYearSchema,
  type createJournalEntrySchema,
  type reopenFiscalYearSchema,
} from "@erp/shared";
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import {
  DEFAULT_COMPANY_ID,
  chartOfAccounts,
  costCenters,
  currencies,
  fiscalPeriods,
  fiscalYears,
  glAccountMappings,
  journalEntries,
  journalLines,
} from "../../drizzle/schema.ts";
import type { DbOrTx } from "../auth/permissions.ts";
import { AppError, nextDocNumber, num, toNumeric, writeAuditLog } from "../db/helpers.ts";
import type { AppDatabase } from "../db/index.ts";
import { groupByKey } from "./query-helpers.ts";
import { actorCompanyId, assertBranchesInCompany, type RequestActor } from "./stock-locks.ts";

interface DefaultAccountDef {
  code: string;
  name: string;
  accountType: AccountTypeShared;
  normalBalance: NormalBalanceShared;
  mappingKey?: GlMappingKey;
}

export const DEFAULT_COA: DefaultAccountDef[] = [
  { code: "1000", name: "Cash & Bank", accountType: "asset", normalBalance: "debit", mappingKey: "default_cash_bank" },
  { code: "1010", name: "POS Cash Drawer", accountType: "asset", normalBalance: "debit", mappingKey: "pos_cash_drawer" },
  { code: "1020", name: "Card & Mobile Wallet Clearing", accountType: "asset", normalBalance: "debit", mappingKey: "card_clearing" },
  { code: "1100", name: "Accounts Receivable", accountType: "asset", normalBalance: "debit", mappingKey: "accounts_receivable" },
  { code: "1200", name: "Inventory Asset", accountType: "asset", normalBalance: "debit", mappingKey: "inventory_asset" },
  { code: "1210", name: "In-Transit Inventory", accountType: "asset", normalBalance: "debit", mappingKey: "in_transit_inventory" },
  { code: "1220", name: "Work in Progress (WIP) Inventory", accountType: "asset", normalBalance: "debit", mappingKey: "wip_inventory" },
  { code: "1300", name: "Input VAT Recoverable", accountType: "asset", normalBalance: "debit", mappingKey: "input_vat" },
  { code: "1500", name: "Fixed Assets — Cost", accountType: "asset", normalBalance: "debit", mappingKey: "fixed_assets_cost" },
  { code: "1510", name: "Accumulated Depreciation", accountType: "asset", normalBalance: "credit", mappingKey: "accumulated_depreciation" },
  { code: "2000", name: "Accounts Payable", accountType: "liability", normalBalance: "credit", mappingKey: "accounts_payable" },
  { code: "2100", name: "Goods Received Not Invoiced (GRNI)", accountType: "liability", normalBalance: "credit", mappingKey: "grni" },
  { code: "2200", name: "Customer Retainers & Advances", accountType: "liability", normalBalance: "credit", mappingKey: "retainer_liability" },
  { code: "2300", name: "Output VAT Payable", accountType: "liability", normalBalance: "credit", mappingKey: "output_vat" },
  { code: "2400", name: "Employee Expense Reimbursements Payable", accountType: "liability", normalBalance: "credit", mappingKey: "employee_reimbursements" },
  { code: "3000", name: "Opening Balance Equity", accountType: "equity", normalBalance: "credit", mappingKey: "opening_equity" },
  { code: "3100", name: "Retained Earnings", accountType: "equity", normalBalance: "credit", mappingKey: "retained_earnings" },
  { code: "4000", name: "Sales Revenue", accountType: "revenue", normalBalance: "credit", mappingKey: "sales_revenue" },
  { code: "5000", name: "Cost of Goods Sold", accountType: "expense", normalBalance: "debit", mappingKey: "cogs" },
  { code: "5100", name: "Inventory Adjustment & Shrinkage", accountType: "expense", normalBalance: "debit", mappingKey: "inventory_adjustment" },
  { code: "5200", name: "Inventory Write-Off Expense", accountType: "expense", normalBalance: "debit", mappingKey: "write_off_expense" },
  { code: "5400", name: "Cash Over & Short", accountType: "expense", normalBalance: "debit", mappingKey: "cash_over_short" },
  { code: "5500", name: "General Operating Expenses", accountType: "expense", normalBalance: "debit", mappingKey: "operating_expenses" },
  { code: "5600", name: "Realized FX Gain & Loss", accountType: "expense", normalBalance: "debit", mappingKey: "realized_fx" },
  { code: "5610", name: "Unrealized FX Gain & Loss", accountType: "expense", normalBalance: "debit", mappingKey: "unrealized_fx" },
  { code: "5700", name: "Depreciation Expense", accountType: "expense", normalBalance: "debit", mappingKey: "depreciation_expense" },
  { code: "5710", name: "Gain & Loss on Asset Disposal", accountType: "expense", normalBalance: "debit", mappingKey: "asset_disposal_gain_loss" },
  { code: "5900", name: "Purchase Price & Rounding Variance", accountType: "expense", normalBalance: "debit", mappingKey: "rounding_variance" },
];

export function defaultNormalBalance(accountType: AccountTypeShared): NormalBalanceShared {
  return accountType === "asset" || accountType === "expense" ? "debit" : "credit";
}

/**
 * Per-company, per-process guard tracking companies whose baseline accounting
 * defaults (COA, GL mappings, base currency, current+next calendar fiscal years)
 * have already been verified/seeded in PostgreSQL.
 *
 * Invalidated whenever Chart of Accounts or GL account mappings are mutated,
 * and resettable in tests via `resetAccountingDefaultsCache()`.
 */
const accountingDefaultsEnsuredCompanies = new Set<string>();

export function invalidateAccountingDefaultsCache(companyId?: string): void {
  if (companyId) {
    accountingDefaultsEnsuredCompanies.delete(companyId);
  } else {
    accountingDefaultsEnsuredCompanies.clear();
  }
}

export function resetAccountingDefaultsCache(): void {
  accountingDefaultsEnsuredCompanies.clear();
}

export function markAccountingDefaultsEnsured(companyId: string): void {
  if (companyId) {
    accountingDefaultsEnsuredCompanies.add(companyId);
  }
}

/**
 * Seeds default Chart of Accounts, GL account mappings, base currency,
 * and open fiscal calendar periods idempotently using set-based inserts.
 *
 * Guarded by a per-company, per-process cache so warm read/write paths perform
 * zero redundant seeding queries. Pass `{ force: true }` to bypass the cache.
 */
export async function ensureAccountingDefaults(
  tx: DbOrTx,
  companyId: string = DEFAULT_COMPANY_ID,
  options: { force?: boolean } = {}
): Promise<void> {
  const effectiveCompanyId = companyId || DEFAULT_COMPANY_ID;
  if (!options.force && accountingDefaultsEnsuredCompanies.has(effectiveCompanyId)) {
    return;
  }

  // Inspect existing COA and GL mappings first so a company that explicitly
  // replaced the default chart with custom account codes (and has all required
  // GL mappings bound) never gets default 1000..5900 accounts re-inserted on
  // startup or cache reset.
  const [existingCoaRows, existingMappingRows] = await Promise.all([
    tx
      .select({
        id: chartOfAccounts.id,
        code: chartOfAccounts.code,
        accountType: chartOfAccounts.accountType,
      })
      .from(chartOfAccounts)
      .where(eq(chartOfAccounts.companyId, effectiveCompanyId)),
    tx
      .select({
        mappingKey: glAccountMappings.mappingKey,
        accountId: glAccountMappings.accountId,
      })
      .from(glAccountMappings)
      .where(eq(glAccountMappings.companyId, effectiveCompanyId)),
  ]);

  const existingById = new Map(existingCoaRows.map((a) => [a.id, a]));
  const boundKeys = new Set(
    existingMappingRows
      .filter((m) => existingById.has(m.accountId))
      .map((m) => m.mappingKey)
  );
  const missingDefs =
    existingCoaRows.length === 0
      ? DEFAULT_COA
      : DEFAULT_COA.filter((def) => !def.mappingKey || !boundKeys.has(def.mappingKey));

  // 1. Set-based COA insert only for missing default accounts
  if (missingDefs.length > 0) {
    await tx
      .insert(chartOfAccounts)
      .values(
        missingDefs.map((def) => ({
          companyId: effectiveCompanyId,
          code: def.code,
          name: def.name,
          accountType: def.accountType,
          normalBalance: def.normalBalance,
          isSystem: true,
          isActive: true,
        }))
      )
      .onConflictDoNothing();
  }

  // 2. Set-based GL account mapping insert for any still-missing required mapping keys
  if (missingDefs.some((d) => Boolean(d.mappingKey))) {
    const coaRows =
      missingDefs.length > 0
        ? await tx
            .select({
              id: chartOfAccounts.id,
              code: chartOfAccounts.code,
              accountType: chartOfAccounts.accountType,
            })
            .from(chartOfAccounts)
            .where(eq(chartOfAccounts.companyId, effectiveCompanyId))
        : existingCoaRows;
    const byCode = new Map(coaRows.map((a) => [a.code, a]));

    const mappingRows: Array<typeof glAccountMappings.$inferInsert> = [];
    for (const def of missingDefs) {
      if (!def.mappingKey || boundKeys.has(def.mappingKey)) continue;
      const acct = byCode.get(def.code);
      // Never silently bind a mapping to an existing custom account of the wrong accountType
      if (!acct || acct.accountType !== def.accountType) continue;
      mappingRows.push({
        companyId: effectiveCompanyId,
        mappingKey: def.mappingKey,
        accountId: acct.id,
      });
    }
    if (mappingRows.length > 0) {
      await tx.insert(glAccountMappings).values(mappingRows).onConflictDoNothing();
    }
  }

  // 3. Base currency (only insert if company has zero currencies)
  const existingCurrency = await tx
    .select({ code: currencies.code })
    .from(currencies)
    .where(eq(currencies.companyId, effectiveCompanyId))
    .limit(1);
  if (existingCurrency.length === 0) {
    await tx
      .insert(currencies)
      .values({
        companyId: effectiveCompanyId,
        code: "USD",
        name: "US Dollar",
        symbol: "$",
        decimals: 2,
        isBase: true,
        isActive: true,
      })
      .onConflictDoNothing();
  }

  // 4. Current + next calendar fiscal years in a single lookup
  const nowYear = new Date().getUTCFullYear();
  const targetYears = [nowYear, nowYear + 1];
  const targetNames = targetYears.map((y) => `FY ${y}`);
  const existingFys = await tx
    .select({ name: fiscalYears.name })
    .from(fiscalYears)
    .where(and(eq(fiscalYears.companyId, effectiveCompanyId), inArray(fiscalYears.name, targetNames)));
  const existingFyNames = new Set(existingFys.map((r) => r.name));

  for (const year of targetYears) {
    if (!existingFyNames.has(`FY ${year}`)) {
      await seedCalendarFiscalYear(tx, year, effectiveCompanyId);
    }
  }

  accountingDefaultsEnsuredCompanies.add(effectiveCompanyId);
}

/**
 * Seeds baseline accounting defaults for every active company at server startup
 * and warms the per-company in-process guard set.
 */
export async function ensureAccountingDefaultsForAllCompanies(db: AppDatabase): Promise<number> {
  const rows = await db.execute<{ id: string }>(sql`SELECT id FROM companies WHERE is_active = true`);
  for (const row of rows) {
    if (row.id) {
      await ensureAccountingDefaults(db, row.id);
    }
  }
  return rows.length;
}

async function seedCalendarFiscalYear(
  tx: DbOrTx,
  year: number,
  companyId: string = DEFAULT_COMPANY_ID
): Promise<void> {
  const effectiveCompanyId = companyId || DEFAULT_COMPANY_ID;
  const existing = await tx
    .select({ id: fiscalYears.id })
    .from(fiscalYears)
    .where(and(eq(fiscalYears.companyId, effectiveCompanyId), eq(fiscalYears.name, `FY ${year}`)))
    .limit(1);
  if (existing.length > 0) return;

  const [fy] = await tx
    .insert(fiscalYears)
    .values({
      companyId: effectiveCompanyId,
      name: `FY ${year}`,
      startDate: new Date(Date.UTC(year, 0, 1, 0, 0, 0)),
      endDate: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
      status: "open",
    })
    .onConflictDoNothing()
    .returning();

  if (!fy) return;

  const periods: Array<typeof fiscalPeriods.$inferInsert> = [];
  for (let m = 0; m < 12; m++) {
    const startDate = new Date(Date.UTC(year, m, 1, 0, 0, 0));
    const endDate = new Date(Date.UTC(year, m + 1, 0, 23, 59, 59, 999));
    periods.push({
      companyId: effectiveCompanyId,
      fiscalYearId: fy.id,
      periodNumber: m + 1,
      name: `${year}-${String(m + 1).padStart(2, "0")}`,
      startDate,
      endDate,
      status: "open",
    });
  }
  await tx.insert(fiscalPeriods).values(periods).onConflictDoNothing();
}

export interface JournalLineSpec {
  accountId: string;
  branchId?: string | null;
  costCenterId?: string | null;
  debit: number;
  credit: number;
  currency?: string;
  fxRate?: number;
  description?: string;
}

export interface BalancedJournalValidation {
  normalizedLines: Array<{
    accountId: string;
    branchId: string | null;
    costCenterId: string | null;
    debitBase: number;
    creditBase: number;
    currency: string;
    fxRate: number;
    debitTx: number;
    creditTx: number;
    description: string;
  }>;
  totalDebit: number;
  totalCredit: number;
  pennyDiffPlugged: number;
}

/**
 * Pure validation ensuring debits equal credits in base currency, plugging <= 0.05 FX/rounding diffs
 * when a roundingVarianceAccountId is provided.
 */
export function validateAndNormalizeJournalLines(
  lines: JournalLineSpec[],
  roundingVarianceAccountId?: string
): BalancedJournalValidation {
  if (lines.length < 2) {
    throw new AppError(400, "Journal entry requires at least two lines", "UNBALANCED_JOURNAL");
  }

  let totalDebit = 0;
  let totalCredit = 0;
  const normalizedLines = lines.map((l) => {
    const fxRate = l.fxRate && l.fxRate > 0 ? l.fxRate : 1;
    const debitTx = roundCurrency(l.debit, 4);
    const creditTx = roundCurrency(l.credit, 4);
    const debitBase = roundCurrency(debitTx * fxRate, 4);
    const creditBase = roundCurrency(creditTx * fxRate, 4);
    totalDebit = roundCurrency(totalDebit + debitBase, 4);
    totalCredit = roundCurrency(totalCredit + creditBase, 4);
    return {
      accountId: l.accountId,
      branchId: l.branchId ?? null,
      costCenterId: l.costCenterId ?? null,
      debitBase,
      creditBase,
      currency: l.currency ?? "USD",
      fxRate,
      debitTx,
      creditTx,
      description: l.description ?? "",
    };
  });

  if (totalDebit <= 0 || totalCredit <= 0) {
    throw new AppError(400, "Journal entry totals must be positive", "UNBALANCED_JOURNAL");
  }

  const diff = roundCurrency(totalDebit - totalCredit, 4);
  let pennyDiffPlugged = 0;
  if (Math.abs(diff) > 0.0001) {
    if (roundingVarianceAccountId && Math.abs(diff) <= 0.05) {
      pennyDiffPlugged = Math.abs(diff);
      if (diff > 0) {
        normalizedLines.push({
          accountId: roundingVarianceAccountId,
          branchId: normalizedLines[0]?.branchId ?? null,
          costCenterId: null,
          debitBase: 0,
          creditBase: diff,
          currency: "USD",
          fxRate: 1,
          debitTx: 0,
          creditTx: diff,
          description: "FX / rounding variance plug",
        });
        totalCredit = roundCurrency(totalCredit + diff, 4);
      } else {
        const absDiff = Math.abs(diff);
        normalizedLines.push({
          accountId: roundingVarianceAccountId,
          branchId: normalizedLines[0]?.branchId ?? null,
          costCenterId: null,
          debitBase: absDiff,
          creditBase: 0,
          currency: "USD",
          fxRate: 1,
          debitTx: absDiff,
          creditTx: 0,
          description: "FX / rounding variance plug",
        });
        totalDebit = roundCurrency(totalDebit + absDiff, 4);
      }
    } else {
      throw new AppError(
        400,
        `Unbalanced journal entry: debits (${totalDebit}) do not equal credits (${totalCredit})`,
        "UNBALANCED_JOURNAL"
      );
    }
  }

  return { normalizedLines, totalDebit, totalCredit, pennyDiffPlugged };
}

export async function assertPeriodOpen(
  tx: DbOrTx,
  entryDate: Date,
  companyId: string = DEFAULT_COMPANY_ID
): Promise<string | null> {
  const effectiveCompanyId = companyId || DEFAULT_COMPANY_ID;
  const periods = await tx
    .select({
      id: fiscalPeriods.id,
      name: fiscalPeriods.name,
      status: fiscalPeriods.status,
      fyName: fiscalYears.name,
      fyStatus: fiscalYears.status,
    })
    .from(fiscalPeriods)
    .leftJoin(
      fiscalYears,
      and(eq(fiscalYears.id, fiscalPeriods.fiscalYearId), eq(fiscalYears.companyId, effectiveCompanyId))
    )
    .where(
      and(
        eq(fiscalPeriods.companyId, effectiveCompanyId),
        lte(fiscalPeriods.startDate, entryDate),
        gte(fiscalPeriods.endDate, entryDate)
      )
    )
    .limit(1);

  const period = periods[0];
  if (!period) return null;

  if (period.status === "locked") {
    throw new AppError(400, `Fiscal period '${period.name}' is locked`, "FISCAL_PERIOD_LOCKED");
  }

  if (period.fyStatus === "closed") {
    throw new AppError(400, `Fiscal year '${period.fyName ?? ""}' is closed`, "FISCAL_YEAR_CLOSED");
  }

  return period.id;
}

export async function getGlAccountMap(
  tx: DbOrTx,
  companyId: string = DEFAULT_COMPANY_ID
): Promise<Record<GlMappingKey, string>> {
  const effectiveCompanyId = companyId || DEFAULT_COMPANY_ID;
  let rows = await tx
    .select()
    .from(glAccountMappings)
    .where(eq(glAccountMappings.companyId, effectiveCompanyId));
  if (rows.length === 0) {
    await ensureAccountingDefaults(tx, effectiveCompanyId, { force: true });
    rows = await tx
      .select()
      .from(glAccountMappings)
      .where(eq(glAccountMappings.companyId, effectiveCompanyId));
  }
  const map = {} as Record<GlMappingKey, string>;
  for (const r of rows) {
    map[r.mappingKey as GlMappingKey] = r.accountId;
  }
  return map;
}

export interface PostJournalEntryInput {
  companyId?: string;
  entryDate?: Date;
  branchId?: string | null;
  sourceType: string;
  sourceId?: string | null;
  referenceNumber?: string;
  memo: string;
  createdBy?: string | null;
  lines: JournalLineSpec[];
  allowRoundingPlug?: boolean;
  preloadedGlMap?: Record<GlMappingKey, string>;
  skipAccountCheck?: boolean;
  skipBranchCheck?: boolean;
}

export async function postJournalEntry(tx: DbOrTx, input: PostJournalEntryInput) {
  const effectiveCompanyId = input.companyId || DEFAULT_COMPANY_ID;
  const entryDate = input.entryDate ?? new Date();
  const glMap =
    input.preloadedGlMap ??
    (input.allowRoundingPlug ? await getGlAccountMap(tx, effectiveCompanyId) : undefined);
  const fiscalPeriodId = await assertPeriodOpen(tx, entryDate, effectiveCompanyId);
  const { normalizedLines } = validateAndNormalizeJournalLines(
    input.lines,
    input.allowRoundingPlug ? glMap?.rounding_variance : undefined
  );

  // Verify every account belongs to effectiveCompanyId (skip only when caller already resolved from company GL map)
  if (!input.skipAccountCheck) {
    const distinctAccountIds = Array.from(new Set(normalizedLines.map((l) => l.accountId)));
    const companyAccounts = await tx
      .select({ id: chartOfAccounts.id })
      .from(chartOfAccounts)
      .where(
        and(
          eq(chartOfAccounts.companyId, effectiveCompanyId),
          inArray(chartOfAccounts.id, distinctAccountIds)
        )
      );
    if (companyAccounts.length !== distinctAccountIds.length) {
      throw new AppError(404, "One or more journal accounts were not found in the active company", "NOT_FOUND");
    }
  }

  if (!input.skipBranchCheck) {
    const allBranchIds = Array.from(
      new Set(
        [input.branchId, ...normalizedLines.map((l) => l.branchId)].filter((b): b is string => Boolean(b))
      )
    );
    if (allBranchIds.length > 0) {
      await assertBranchesInCompany(tx, allBranchIds, effectiveCompanyId);
    }
  }

  const distinctCostCenterIds = Array.from(
    new Set(normalizedLines.map((l) => l.costCenterId).filter((c): c is string => Boolean(c)))
  );
  if (distinctCostCenterIds.length > 0) {
    const companyCostCenters = await tx
      .select({ id: costCenters.id })
      .from(costCenters)
      .where(
        and(
          eq(costCenters.companyId, effectiveCompanyId),
          inArray(costCenters.id, distinctCostCenterIds)
        )
      );
    if (companyCostCenters.length !== distinctCostCenterIds.length) {
      throw new AppError(404, "One or more cost centers were not found in the active company", "COST_CENTER_NOT_FOUND");
    }
  }

  const entryNumber = await nextDocNumber(tx, "JE", "JE-", undefined, effectiveCompanyId);
  const [je] = await tx
    .insert(journalEntries)
    .values({
      companyId: effectiveCompanyId,
      entryNumber,
      entryDate,
      branchId: input.branchId ?? null,
      fiscalPeriodId,
      sourceType: input.sourceType,
      sourceId: input.sourceId ?? null,
      referenceNumber: input.referenceNumber ?? "",
      memo: input.memo,
      status: "posted",
      createdBy: input.createdBy ?? null,
    })
    .returning();

  await tx.insert(journalLines).values(
    normalizedLines.map((l) => ({
      entryId: je.id,
      accountId: l.accountId,
      branchId: l.branchId ?? input.branchId ?? null,
      costCenterId: l.costCenterId ?? null,
      debitBase: toNumeric(l.debitBase, 4),
      creditBase: toNumeric(l.creditBase, 4),
      currency: l.currency,
      fxRate: toNumeric(l.fxRate, 6),
      debitTx: toNumeric(l.debitTx, 4),
      creditTx: toNumeric(l.creditTx, 4),
      description: l.description,
    }))
  );

  return je;
}

export interface MappedLineSpec {
  mappingKey: GlMappingKey;
  accountId?: string;
  branchId?: string | null;
  costCenterId?: string | null;
  debit?: number;
  credit?: number;
  currency?: string;
  fxRate?: number;
  description?: string;
}

/**
 * Resolves GL mapping keys cleanly and skips posting if all amounts evaluate to 0.
 */
export async function postMappedJournal(
  tx: DbOrTx,
  input: Omit<PostJournalEntryInput, "lines"> & { lines: MappedLineSpec[] }
) {
  const effectiveCompanyId = input.companyId || DEFAULT_COMPANY_ID;
  const glMap = input.preloadedGlMap ?? (await getGlAccountMap(tx, effectiveCompanyId));
  let hasExplicitAccountOverride = false;
  const activeLines: JournalLineSpec[] = [];
  for (const l of input.lines) {
    const debit = roundCurrency(l.debit ?? 0, 4);
    const credit = roundCurrency(l.credit ?? 0, 4);
    if (debit <= 0 && credit <= 0) continue;
    if (l.accountId) hasExplicitAccountOverride = true;
    const accountId = l.accountId ?? glMap[l.mappingKey];
    if (!accountId) {
      throw new AppError(500, `Missing GL account mapping for '${l.mappingKey}'`, "MISSING_GL_MAPPING");
    }
    activeLines.push({
      accountId,
      branchId: l.branchId ?? input.branchId,
      costCenterId: l.costCenterId ?? null,
      debit,
      credit,
      currency: l.currency,
      fxRate: l.fxRate,
      description: l.description,
    });
  }

  if (activeLines.length < 2) return null;
  return postJournalEntry(tx, {
    ...input,
    companyId: effectiveCompanyId,
    allowRoundingPlug: true,
    preloadedGlMap: glMap,
    skipAccountCheck: !hasExplicitAccountOverride,
    lines: activeLines,
  });
}

export async function reverseJournalEntriesForSource(
  tx: DbOrTx,
  sourceType: string,
  sourceId: string,
  actorId: string,
  reason: string,
  companyId?: string
) {
  const conds: SQL[] = [
    eq(journalEntries.sourceType, sourceType),
    eq(journalEntries.sourceId, sourceId),
    eq(journalEntries.status, "posted"),
  ];
  if (companyId) {
    conds.push(eq(journalEntries.companyId, companyId));
  }

  const existing = await tx
    .select()
    .from(journalEntries)
    .where(and(...conds));

  const reversals = [];
  for (const je of existing) {
    reversals.push(await reverseSingleJournalEntry(tx, je.id, actorId, reason, companyId ?? je.companyId));
  }
  return reversals;
}

export async function reverseSingleJournalEntry(
  tx: DbOrTx,
  entryId: string,
  actorId: string,
  reason: string,
  companyId?: string,
  options?: { entryDate?: Date }
) {
  const whereCond = companyId
    ? and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, companyId))
    : eq(journalEntries.id, entryId);
  const [je] = await tx.select().from(journalEntries).where(whereCond).limit(1);
  if (!je) throw new AppError(404, "Journal entry not found", "NOT_FOUND");
  if (je.status === "reversed") {
    throw new AppError(400, "Journal entry has already been reversed", "ALREADY_REVERSED");
  }

  const lines = await tx.select().from(journalLines).where(eq(journalLines.entryId, entryId));
  const rev = await postJournalEntry(tx, {
    companyId: je.companyId,
    entryDate: options?.entryDate ?? new Date(),
    branchId: je.branchId,
    sourceType: "reversal",
    sourceId: je.id,
    referenceNumber: je.entryNumber,
    memo: `Reversal of ${je.entryNumber}: ${reason}`,
    createdBy: actorId,
    lines: lines.map((l) => ({
      accountId: l.accountId,
      branchId: l.branchId,
      costCenterId: l.costCenterId ?? null,
      debit: num(l.creditTx),
      credit: num(l.debitTx),
      currency: l.currency,
      fxRate: num(l.fxRate),
      description: l.description ? `Reversal: ${l.description}` : `Reversal of ${je.entryNumber}`,
    })),
  });

  await tx
    .update(journalEntries)
    .set({ status: "reversed", reversedEntryId: rev.id })
    .where(eq(journalEntries.id, je.id));

  return rev;
}

// ---------------- CRUD & Admin Queries ----------------

function resolveCompanyId(actorOrCompanyId?: RequestActor | string): string {
  if (typeof actorOrCompanyId === "string") {
    return actorOrCompanyId || DEFAULT_COMPANY_ID;
  }
  return actorCompanyId(actorOrCompanyId);
}

export async function listAccounts(db: AppDatabase, actorOrCompanyId?: RequestActor | string) {
  const companyId = resolveCompanyId(actorOrCompanyId);
  await ensureAccountingDefaults(db, companyId);
  let rows = await db
    .select()
    .from(chartOfAccounts)
    .where(eq(chartOfAccounts.companyId, companyId))
    .orderBy(asc(chartOfAccounts.code));
  if (rows.length === 0) {
    await ensureAccountingDefaults(db, companyId, { force: true });
    rows = await db
      .select()
      .from(chartOfAccounts)
      .where(eq(chartOfAccounts.companyId, companyId))
      .orderBy(asc(chartOfAccounts.code));
  }
  return rows;
}

export async function createAccount(
  db: AppDatabase,
  actor: RequestActor,
  data: z.infer<typeof createAccountSchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  const created = await db.transaction(async (tx) => {
    const dup = await tx
      .select({ id: chartOfAccounts.id })
      .from(chartOfAccounts)
      .where(and(eq(chartOfAccounts.companyId, companyId), eq(chartOfAccounts.code, data.code)))
      .limit(1);
    if (dup.length > 0) throw new AppError(409, `Account code '${data.code}' already exists`, "DUPLICATE_ACCOUNT_CODE");

    if (data.parentId) {
      const [parent] = await tx
        .select({ id: chartOfAccounts.id })
        .from(chartOfAccounts)
        .where(and(eq(chartOfAccounts.id, data.parentId), eq(chartOfAccounts.companyId, companyId)))
        .limit(1);
      if (!parent) throw new AppError(404, "Parent account not found", "NOT_FOUND");
    }

    const [row] = await tx
      .insert(chartOfAccounts)
      .values({
        companyId,
        code: data.code,
        name: data.name,
        accountType: data.accountType,
        normalBalance: data.normalBalance ?? defaultNormalBalance(data.accountType),
        parentId: data.parentId ?? null,
        description: data.description,
        isSystem: false,
        isActive: data.isActive,
      })
      .returning();

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "account.created",
      entityType: "accounting",
      entityId: row.id,
      entityLabel: `${row.code} ${row.name}`,
      ipAddress,
    });
    return row;
  });
  invalidateAccountingDefaultsCache(companyId);
  return created;
}

export async function updateAccount(
  db: AppDatabase,
  actor: RequestActor,
  id: string,
  data: Partial<z.infer<typeof createAccountSchema>>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  const updated = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(chartOfAccounts)
      .where(and(eq(chartOfAccounts.id, id), eq(chartOfAccounts.companyId, companyId)))
      .limit(1);
    if (!current) throw new AppError(404, "Account not found", "NOT_FOUND");
    const [row] = await tx
      .update(chartOfAccounts)
      .set({
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.isActive !== undefined ? { isActive: data.isActive } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(chartOfAccounts.id, id), eq(chartOfAccounts.companyId, companyId)))
      .returning();

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "account.updated",
      entityType: "accounting",
      entityId: id,
      entityLabel: `${row.code} ${row.name}`,
      ipAddress,
    });
    return row;
  });
  invalidateAccountingDefaultsCache(companyId);
  return updated;
}

export async function listGlMappings(db: AppDatabase, actorOrCompanyId?: RequestActor | string) {
  const companyId = resolveCompanyId(actorOrCompanyId);
  await ensureAccountingDefaults(db, companyId);
  let rows = await db
    .select()
    .from(glAccountMappings)
    .where(eq(glAccountMappings.companyId, companyId))
    .orderBy(asc(glAccountMappings.mappingKey));
  if (rows.length === 0) {
    await ensureAccountingDefaults(db, companyId, { force: true });
    rows = await db
      .select()
      .from(glAccountMappings)
      .where(eq(glAccountMappings.companyId, companyId))
      .orderBy(asc(glAccountMappings.mappingKey));
  }
  return rows;
}

export async function updateGlMapping(
  db: AppDatabase,
  actor: RequestActor,
  mappingKey: GlMappingKey,
  accountId: string,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  const result = await db.transaction(async (tx) => {
    const [acct] = await tx
      .select()
      .from(chartOfAccounts)
      .where(and(eq(chartOfAccounts.id, accountId), eq(chartOfAccounts.companyId, companyId)))
      .limit(1);
    if (!acct) throw new AppError(404, "Referenced account not found", "NOT_FOUND");
    const expectedDef = DEFAULT_COA.find((d) => d.mappingKey === mappingKey);
    if (expectedDef && acct.accountType !== expectedDef.accountType) {
      throw new AppError(
        400,
        `Mapping '${mappingKey}' requires an account of type '${expectedDef.accountType}', but account '${acct.code} ${acct.name}' has type '${acct.accountType}'`,
        "INVALID_MAPPING_ACCOUNT_TYPE"
      );
    }

    await tx
      .insert(glAccountMappings)
      .values({ companyId, mappingKey, accountId, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [glAccountMappings.companyId, glAccountMappings.mappingKey],
        set: { accountId, updatedAt: new Date() },
      });

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "gl_mapping.updated",
      entityType: "accounting",
      entityId: mappingKey,
      entityLabel: `${mappingKey} -> ${acct.code} ${acct.name}`,
      ipAddress,
    });
    return { mappingKey, accountId };
  });
  invalidateAccountingDefaultsCache(companyId);
  return result;
}

export async function listJournalEntries(
  db: AppDatabase,
  actor: RequestActor,
  filters: {
    branchId?: string;
    fromDate?: string;
    toDate?: string;
    search?: string;
    q?: string;
    status?: string;
    page?: string;
    pageSize?: string;
  }
) {
  const companyId = actorCompanyId(actor);
  const page = Math.max(1, Number.parseInt(filters.page ?? "1", 10) || 1);
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(filters.pageSize ?? "50", 10) || 50));

  const conditions: SQL[] = [eq(journalEntries.companyId, companyId)];
  if (filters.branchId) {
    conditions.push(eq(journalEntries.branchId, filters.branchId));
  } else if (actor.role !== "admin" && actor.branchScopeMode === "selected") {
    if (actor.branchIds.length === 0) {
      return { items: [], pageInfo: buildOffsetPageInfo(page, pageSize, 0) satisfies OffsetPageInfo };
    }
    conditions.push(inArray(journalEntries.branchId, actor.branchIds));
  }
  if (filters.fromDate) conditions.push(gte(journalEntries.entryDate, new Date(filters.fromDate)));
  if (filters.toDate) conditions.push(lte(journalEntries.entryDate, new Date(filters.toDate)));
  if (filters.status && filters.status !== "all") {
    conditions.push(eq(journalEntries.status, filters.status as "posted" | "reversed"));
  }
  const term = (filters.search ?? filters.q)?.trim();
  if (term) {
    const pattern = `%${term}%`;
    conditions.push(
      or(
        ilike(journalEntries.entryNumber, pattern),
        ilike(journalEntries.memo, pattern),
        ilike(journalEntries.referenceNumber, pattern)
      )!
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const [{ total }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(journalEntries)
    .where(whereClause);

  const headers = await db
    .select()
    .from(journalEntries)
    .where(whereClause)
    .orderBy(desc(journalEntries.entryDate), desc(journalEntries.createdAt), desc(journalEntries.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const pageInfo = buildOffsetPageInfo(page, pageSize, total);
  if (headers.length === 0) return { items: [], pageInfo };

  const lines = await db
    .select()
    .from(journalLines)
    .where(inArray(journalLines.entryId, headers.map((h) => h.id)));
  const linesMap = groupByKey(lines, (l) => l.entryId);

  const items = headers.map((je) => ({
    ...je,
    entryDate: je.entryDate.toISOString(),
    createdAt: je.createdAt.toISOString(),
    lines: (linesMap.get(je.id) ?? []).map((l) => ({
      ...l,
      debitBase: num(l.debitBase),
      creditBase: num(l.creditBase),
      fxRate: num(l.fxRate),
      debitTx: num(l.debitTx),
      creditTx: num(l.creditTx),
    })),
  }));

  return { items, pageInfo };
}

export async function createManualJournal(
  db: AppDatabase,
  actor: RequestActor,
  data: z.infer<typeof createJournalEntrySchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const je = await postJournalEntry(tx, {
      companyId,
      entryDate: data.entryDate ? new Date(data.entryDate) : new Date(),
      branchId: data.branchId ?? null,
      sourceType: "manual",
      referenceNumber: data.referenceNumber,
      memo: data.memo,
      createdBy: actor.id,
      lines: data.lines,
    });

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: je.branchId,
      action: "journal_entry.created",
      entityType: "accounting",
      entityId: je.id,
      entityLabel: je.entryNumber,
      ipAddress,
    });
    return je;
  });
}

export async function listFiscalYearsWithPeriods(
  db: AppDatabase,
  actorOrCompanyId?: RequestActor | string
) {
  const companyId = resolveCompanyId(actorOrCompanyId);
  await ensureAccountingDefaults(db, companyId);
  let years = await db
    .select()
    .from(fiscalYears)
    .where(eq(fiscalYears.companyId, companyId))
    .orderBy(desc(fiscalYears.startDate));
  if (years.length === 0) {
    await ensureAccountingDefaults(db, companyId, { force: true });
    years = await db
      .select()
      .from(fiscalYears)
      .where(eq(fiscalYears.companyId, companyId))
      .orderBy(desc(fiscalYears.startDate));
  }
  const periods = await db
    .select()
    .from(fiscalPeriods)
    .where(eq(fiscalPeriods.companyId, companyId))
    .orderBy(asc(fiscalPeriods.periodNumber));
  const pMap = groupByKey(periods, (p) => p.fiscalYearId);

  return years.map((y) => ({
    ...y,
    startDate: y.startDate.toISOString(),
    endDate: y.endDate.toISOString(),
    periods: (pMap.get(y.id) ?? []).map((p) => ({
      ...p,
      startDate: p.startDate.toISOString(),
      endDate: p.endDate.toISOString(),
      lockedAt: p.lockedAt?.toISOString() ?? null,
    })),
  }));
}

export async function createFiscalYear(
  db: AppDatabase,
  actor: RequestActor,
  data: z.infer<typeof createFiscalYearSchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  const start = new Date(data.startDate);
  const end = new Date(data.endDate);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    throw new AppError(400, "Invalid fiscal year date range", "INVALID_DATES");
  }

  return db.transaction(async (tx) => {
    const dup = await tx
      .select({ id: fiscalYears.id })
      .from(fiscalYears)
      .where(and(eq(fiscalYears.companyId, companyId), eq(fiscalYears.name, data.name)))
      .limit(1);
    if (dup.length > 0) {
      throw new AppError(409, `Fiscal year '${data.name}' already exists`, "DUPLICATE_FISCAL_YEAR");
    }

    const [fy] = await tx
      .insert(fiscalYears)
      .values({ companyId, name: data.name, startDate: start, endDate: end, status: "open" })
      .returning();

    const periods: Array<typeof fiscalPeriods.$inferInsert> = [];
    let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    let idx = 1;
    while (cursor <= end && idx <= 24) {
      const pStart = idx === 1 ? start : new Date(cursor);
      const nextMonthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0, 23, 59, 59, 999));
      const pEnd = nextMonthEnd > end ? end : nextMonthEnd;
      periods.push({
        companyId,
        fiscalYearId: fy.id,
        periodNumber: idx,
        name: `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, "0")}`,
        startDate: pStart,
        endDate: pEnd,
        status: "open",
      });
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
      idx++;
    }

    if (periods.length > 0) {
      await tx.insert(fiscalPeriods).values(periods);
    }

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "fiscal_year.created",
      entityType: "accounting",
      entityId: fy.id,
      entityLabel: fy.name,
      ipAddress,
    });
    return fy;
  });
}

export async function setFiscalPeriodLock(
  db: AppDatabase,
  actor: RequestActor,
  periodId: string,
  locked: boolean,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(fiscalPeriods)
      .where(and(eq(fiscalPeriods.id, periodId), eq(fiscalPeriods.companyId, companyId)))
      .limit(1);
    if (!current) throw new AppError(404, "Fiscal period not found", "NOT_FOUND");
    if (!locked && current.status === "closed") {
      throw new AppError(409, "Cannot unlock a period belonging to a closed fiscal year", "FISCAL_YEAR_CLOSED");
    }

    const [updated] = await tx
      .update(fiscalPeriods)
      .set({
        status: locked ? "locked" : "open",
        lockedBy: locked ? actor.id : null,
        lockedAt: locked ? new Date() : null,
      })
      .where(and(eq(fiscalPeriods.id, periodId), eq(fiscalPeriods.companyId, companyId)))
      .returning();

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: locked ? "fiscal_period.locked" : "fiscal_period.unlocked",
      entityType: "accounting",
      entityId: periodId,
      entityLabel: current.name,
      ipAddress,
    });
    return updated;
  });
}

/**
 * Year-End Fiscal Closing Wizard: sweeps all Revenue and Expense account balances
 * within the fiscal year into 3100 Retained Earnings, then permanently closes the
 * fiscal year and locks all of its periods.
 */
export async function closeFiscalYear(
  db: AppDatabase,
  actor: RequestActor,
  fiscalYearId: string,
  data: z.infer<typeof closeFiscalYearSchema>,
  ipAddress?: string
): Promise<YearEndCloseResultDto> {
  const companyId = actorCompanyId(actor);

  return db.transaction(async (tx) => {
    await ensureAccountingDefaults(tx, companyId);

    const [fy] = await tx
      .select()
      .from(fiscalYears)
      .where(and(eq(fiscalYears.id, fiscalYearId), eq(fiscalYears.companyId, companyId)))
      .limit(1);
    if (!fy) throw new AppError(404, "Fiscal year not found", "NOT_FOUND");
    if (fy.status === "closed") {
      throw new AppError(409, `Fiscal year '${fy.name}' is already closed`, "ALREADY_CLOSED");
    }

    const glMap = await getGlAccountMap(tx, companyId);
    const retainedEarningsId = glMap.retained_earnings;
    if (!retainedEarningsId) {
      throw new AppError(500, "Missing GL mapping for retained_earnings", "MISSING_GL_MAPPING");
    }

    const [baseCcy] = await tx
      .select({ code: currencies.code })
      .from(currencies)
      .where(and(eq(currencies.companyId, companyId), eq(currencies.isBase, true)))
      .limit(1);
    const currency = baseCcy?.code || "USD";

    // Temporarily open any locked periods inside this fiscal year so the year-end closing entry can post on fy.endDate
    await tx
      .update(fiscalPeriods)
      .set({ status: "open" })
      .where(and(eq(fiscalPeriods.fiscalYearId, fy.id), eq(fiscalPeriods.companyId, companyId)));

    const grouped = await tx
      .select({
        accountId: chartOfAccounts.id,
        code: chartOfAccounts.code,
        name: chartOfAccounts.name,
        accountType: chartOfAccounts.accountType,
        totalDebit: sql<string>`coalesce(sum(${journalLines.debitBase}), 0)`,
        totalCredit: sql<string>`coalesce(sum(${journalLines.creditBase}), 0)`,
      })
      .from(journalLines)
      .innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
      .innerJoin(chartOfAccounts, eq(chartOfAccounts.id, journalLines.accountId))
      .where(
        and(
          eq(journalEntries.companyId, companyId),
          eq(journalEntries.status, "posted"),
          inArray(chartOfAccounts.accountType, ["revenue", "expense"]),
          gte(journalEntries.entryDate, fy.startDate),
          lte(journalEntries.entryDate, fy.endDate)
        )
      )
      .groupBy(
        chartOfAccounts.id,
        chartOfAccounts.code,
        chartOfAccounts.name,
        chartOfAccounts.accountType
      );

    const closingLines: JournalLineSpec[] = [];
    let totalRevenueClosed = 0;
    let totalExpensesClosed = 0;
    let totalClosingDebits = 0;
    let totalClosingCredits = 0;

    for (const r of grouped) {
      const dr = roundCurrency(num(r.totalDebit), 4);
      const cr = roundCurrency(num(r.totalCredit), 4);
      const netDrMinusCr = roundCurrency(dr - cr, 4);
      if (Math.abs(netDrMinusCr) < 0.0001) continue;

      if (r.accountType === "revenue") {
        totalRevenueClosed = roundCurrency(totalRevenueClosed + (cr - dr), 4);
      } else {
        totalExpensesClosed = roundCurrency(totalExpensesClosed + (dr - cr), 4);
      }

      // To zero an account whose net (Dr - Cr) is positive, we Credit it; if negative (net credit), we Debit it!
      const closeDr = netDrMinusCr < 0 ? Math.abs(netDrMinusCr) : 0;
      const closeCr = netDrMinusCr > 0 ? netDrMinusCr : 0;
      totalClosingDebits = roundCurrency(totalClosingDebits + closeDr, 4);
      totalClosingCredits = roundCurrency(totalClosingCredits + closeCr, 4);

      closingLines.push({
        accountId: r.accountId,
        debit: closeDr,
        credit: closeCr,
        currency,
        fxRate: 1,
        description: `Year-end close ${fy.name}: ${r.code} ${r.name}`,
      });
    }

    const netIncomeTransferred = roundCurrency(totalRevenueClosed - totalExpensesClosed, 4);
    const retainedDiff = roundCurrency(totalClosingDebits - totalClosingCredits, 4);

    let jeId: string | null = null;
    let jeNumber: string | null = null;

    if (closingLines.length > 0) {
      if (Math.abs(retainedDiff) >= 0.0001) {
        closingLines.push({
          accountId: retainedEarningsId,
          debit: retainedDiff < 0 ? Math.abs(retainedDiff) : 0,
          credit: retainedDiff > 0 ? retainedDiff : 0,
          currency,
          fxRate: 1,
          description: `Transfer net ${retainedDiff >= 0 ? "income" : "loss"} to Retained Earnings (${fy.name})`,
        });
      }

      if (closingLines.length >= 2) {
        const je = await postJournalEntry(tx, {
          companyId,
          entryDate: fy.endDate,
          sourceType: "year_end_close",
          sourceId: fy.id,
          referenceNumber: `CLOSE-${fy.name.replace(/\s+/g, "-")}`,
          memo: data.memo || `Year-end closing entry for ${fy.name}`,
          createdBy: actor.id,
          lines: closingLines,
        });
        jeId = je.id;
        jeNumber = je.entryNumber;
      }
    }

    const closedPeriods = await tx
      .update(fiscalPeriods)
      .set({
        status: "closed",
        lockedBy: actor.id,
        lockedAt: new Date(),
      })
      .where(and(eq(fiscalPeriods.fiscalYearId, fy.id), eq(fiscalPeriods.companyId, companyId)))
      .returning({ id: fiscalPeriods.id });

    await tx
      .update(fiscalYears)
      .set({
        status: "closed",
      })
      .where(eq(fiscalYears.id, fy.id));

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "fiscal_year.closed",
      entityType: "accounting",
      entityId: fy.id,
      entityLabel: fy.name,
      after: {
        status: "closed",
        entryNumber: jeNumber,
        totalRevenueClosed,
        totalExpensesClosed,
        netIncomeTransferred,
        periodsClosed: closedPeriods.length,
      },
      ipAddress,
    });

    return {
      fiscalYearId: fy.id,
      fiscalYearName: fy.name,
      status: "closed",
      journalEntryId: jeId,
      entryNumber: jeNumber,
      totalRevenueClosed,
      totalExpensesClosed,
      netIncomeTransferred,
      periodsClosed: closedPeriods.length,
    };
  });
}

/**
 * Evaluates GL mapping setup health, detecting missing, inactive, or account_type-mismatched
 * control account bindings (e.g., when a custom Chart of Accounts already uses 3100, 5600, or 5610
 * for a different account type).
 */
export async function getAccountingSetupHealth(
  db: DbOrTx,
  actorOrCompanyId?: RequestActor | string
): Promise<AccountingSetupHealthDto> {
  const companyId = resolveCompanyId(actorOrCompanyId);
  await ensureAccountingDefaults(db, companyId);

  const [coaRows, mappingRows] = await Promise.all([
    db.select().from(chartOfAccounts).where(eq(chartOfAccounts.companyId, companyId)),
    db.select().from(glAccountMappings).where(eq(glAccountMappings.companyId, companyId)),
  ]);

  const coaById = new Map(coaRows.map((a) => [a.id, a]));
  const coaByCode = new Map(coaRows.map((a) => [a.code, a]));
  const mappingByKey = new Map(mappingRows.map((m) => [m.mappingKey, m.accountId]));

  const requiredDefs = DEFAULT_COA.filter(
    (d): d is DefaultAccountDef & { mappingKey: GlMappingKey } => Boolean(d.mappingKey)
  );
  const issues: AccountingMappingIssueDto[] = [];

  for (const def of requiredDefs) {
    const boundAccountId = mappingByKey.get(def.mappingKey) ?? null;
    const boundAcct = boundAccountId ? (coaById.get(boundAccountId) ?? null) : null;
    const collidingAcct = coaByCode.get(def.code) ?? null;

    if (!boundAcct) {
      const hasTypeCollision = Boolean(collidingAcct && collidingAcct.accountType !== def.accountType);
      issues.push({
        mappingKey: def.mappingKey,
        expectedCode: def.code,
        expectedName: def.name,
        expectedAccountType: def.accountType,
        status: "missing",
        boundAccountId: null,
        boundAccountCode: null,
        boundAccountName: null,
        boundAccountType: null,
        collidingAccountCode: hasTypeCollision ? collidingAcct!.code : null,
        collidingAccountName: hasTypeCollision ? collidingAcct!.name : null,
        collidingAccountType: hasTypeCollision ? collidingAcct!.accountType : null,
        instructions: hasTypeCollision
          ? `Account code '${def.code}' is already used by '${collidingAcct!.name}' (type '${collidingAcct!.accountType}'), so '${def.mappingKey}' (requires '${def.accountType}') was not auto-bound. Create a dedicated '${def.accountType}' account (e.g., '${def.name}') and bind '${def.mappingKey}' via PUT /api/accounting/mappings.`
          : `GL mapping '${def.mappingKey}' is missing. Create or choose an active '${def.accountType}' account (default '${def.code} ${def.name}') and bind it via PUT /api/accounting/mappings.`,
      });
      continue;
    }

    if (boundAcct.accountType !== def.accountType) {
      issues.push({
        mappingKey: def.mappingKey,
        expectedCode: def.code,
        expectedName: def.name,
        expectedAccountType: def.accountType,
        status: "type_mismatch",
        boundAccountId: boundAcct.id,
        boundAccountCode: boundAcct.code,
        boundAccountName: boundAcct.name,
        boundAccountType: boundAcct.accountType,
        collidingAccountCode: collidingAcct?.code ?? null,
        collidingAccountName: collidingAcct?.name ?? null,
        collidingAccountType: collidingAcct?.accountType ?? null,
        instructions: `GL mapping '${def.mappingKey}' is bound to '${boundAcct.code} ${boundAcct.name}' (type '${boundAcct.accountType}'), but requires '${def.accountType}'. Rebind '${def.mappingKey}' to an active '${def.accountType}' account via PUT /api/accounting/mappings.`,
      });
      continue;
    }

    if (!boundAcct.isActive) {
      issues.push({
        mappingKey: def.mappingKey,
        expectedCode: def.code,
        expectedName: def.name,
        expectedAccountType: def.accountType,
        status: "inactive",
        boundAccountId: boundAcct.id,
        boundAccountCode: boundAcct.code,
        boundAccountName: boundAcct.name,
        boundAccountType: boundAcct.accountType,
        collidingAccountCode: null,
        collidingAccountName: null,
        collidingAccountType: null,
        instructions: `GL mapping '${def.mappingKey}' points to inactive account '${boundAcct.code} ${boundAcct.name}'. Reactivate it or rebind '${def.mappingKey}' via PUT /api/accounting/mappings.`,
      });
    }
  }

  return {
    healthy: issues.length === 0,
    totalMappings: requiredDefs.length,
    validMappings: requiredDefs.length - issues.length,
    issues,
  };
}

/**
 * Controlled admin action to reopen a closed fiscal year:
 * - Verifies no later fiscal year is already closed
 * - Reopens the fiscal year & its periods
 * - Reverses any posted year_end_close JE dated at fy.endDate (preserving immutability)
 * - Records an audit log entry inside the hash chain
 */
export async function reopenFiscalYear(
  db: AppDatabase,
  actor: RequestActor,
  fiscalYearId: string,
  data: z.infer<typeof reopenFiscalYearSchema>,
  ipAddress?: string
): Promise<YearEndReopenResultDto> {
  const companyId = actorCompanyId(actor);

  return db.transaction(async (tx) => {
    const [fy] = await tx
      .select()
      .from(fiscalYears)
      .where(and(eq(fiscalYears.id, fiscalYearId), eq(fiscalYears.companyId, companyId)))
      .limit(1);
    if (!fy) throw new AppError(404, "Fiscal year not found", "NOT_FOUND");
    if (fy.status !== "closed") {
      throw new AppError(409, `Fiscal year '${fy.name}' is not closed`, "NOT_CLOSED");
    }

    const [laterClosed] = await tx
      .select({ id: fiscalYears.id, name: fiscalYears.name })
      .from(fiscalYears)
      .where(
        and(
          eq(fiscalYears.companyId, companyId),
          eq(fiscalYears.status, "closed"),
          gt(fiscalYears.startDate, fy.endDate)
        )
      )
      .limit(1);
    if (laterClosed) {
      throw new AppError(
        409,
        `Cannot reopen '${fy.name}' while later fiscal year '${laterClosed.name}' is closed. Reopen '${laterClosed.name}' first.`,
        "LATER_FISCAL_YEAR_CLOSED"
      );
    }

    await tx
      .update(fiscalYears)
      .set({ status: "open" })
      .where(eq(fiscalYears.id, fy.id));

    const reopenedPeriods = await tx
      .update(fiscalPeriods)
      .set({ status: "open", lockedBy: null, lockedAt: null })
      .where(and(eq(fiscalPeriods.fiscalYearId, fy.id), eq(fiscalPeriods.companyId, companyId)))
      .returning({ id: fiscalPeriods.id });

    const closingEntries = await tx
      .select({
        id: journalEntries.id,
        entryNumber: journalEntries.entryNumber,
        branchId: journalEntries.branchId,
      })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, companyId),
          eq(journalEntries.sourceType, "year_end_close"),
          eq(journalEntries.sourceId, fy.id),
          eq(journalEntries.status, "posted"),
          isNull(journalEntries.reversedEntryId)
        )
      );

    let reversedClosingEntryId: string | null = null;
    let reversalEntryId: string | null = null;
    let reversalEntryNumber: string | null = null;

    for (const closingJe of closingEntries) {
      const origLines = await tx
        .select()
        .from(journalLines)
        .where(eq(journalLines.entryId, closingJe.id));

      if (origLines.length === 0) continue;

      const rev = await postJournalEntry(tx, {
        companyId,
        entryDate: fy.endDate,
        branchId: closingJe.branchId,
        sourceType: "year_end_close_reversal",
        sourceId: closingJe.id,
        referenceNumber: closingJe.entryNumber,
        memo: `Reversal of ${closingJe.entryNumber}: Reopen ${fy.name}: ${data.reason}`,
        createdBy: actor.id,
        lines: origLines.map((l) => ({
          accountId: l.accountId,
          branchId: l.branchId,
          debit: num(l.creditTx),
          credit: num(l.debitTx),
          currency: l.currency,
          fxRate: num(l.fxRate),
          costCenterId: l.costCenterId,
          description: l.description ? `Reversal: ${l.description}` : "Year-end close reversal",
        })),
      });

      // Keep the original closing entry status='posted' so Original + Reversal net to 0
      // in trial balance, balance sheet, and subsequent year-end close calculations.
      await tx
        .update(journalEntries)
        .set({ reversedEntryId: rev.id })
        .where(eq(journalEntries.id, closingJe.id));

      reversedClosingEntryId = closingJe.id;
      reversalEntryId = rev.id;
      reversalEntryNumber = rev.entryNumber;
    }

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "fiscal_year.reopened",
      entityType: "accounting",
      entityId: fy.id,
      entityLabel: fy.name,
      before: { status: "closed" },
      after: {
        status: "open",
        reversedClosingEntryId,
        reversalEntryId,
        reversalEntryNumber,
        periodsReopened: reopenedPeriods.length,
      },
      details: { reason: data.reason },
      ipAddress,
    });

    return {
      fiscalYearId: fy.id,
      fiscalYearName: fy.name,
      status: "open",
      reversedClosingEntryId,
      reversalEntryId,
      reversalEntryNumber,
      periodsReopened: reopenedPeriods.length,
    };
  });
}

export const sumJournalBalanceSql = sql;
