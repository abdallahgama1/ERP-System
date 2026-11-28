import type { ZodType, ZodTypeDef } from "zod";
import { computeWmac, roundCurrency, type AppRole, type BranchScopeMode } from "@erp/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { branches, branchProducts, DEFAULT_COMPANY_ID, stockMovements, type MovementType } from "../../drizzle/schema.ts";
import type { DbOrTx } from "../auth/permissions.ts";
import { AppError, num, toNumeric } from "../db/helpers.ts";

export { computeWmac };

export interface RequestActor {
  id: string;
  name: string;
  role: AppRole;
  activeCompanyId?: string;
  branchScopeMode: BranchScopeMode;
  branchIds: string[];
}

export function actorCompanyId(actor?: Pick<RequestActor, "activeCompanyId"> | null): string {
  return actor?.activeCompanyId || DEFAULT_COMPANY_ID;
}

export async function assertBranchInCompany(
  tx: DbOrTx,
  branchId: string,
  companyId: string
): Promise<void> {
  const [row] = await tx
    .select({ id: branches.id, companyId: branches.companyId })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  if (!row || row.companyId !== companyId) {
    throw new AppError(404, "Branch not found in active company", "NOT_FOUND");
  }
}

export async function assertBranchesInCompany(
  tx: DbOrTx,
  branchIds: string[],
  companyId: string
): Promise<void> {
  const uniqueIds = Array.from(new Set(branchIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;
  const rows = await tx
    .select({ id: branches.id })
    .from(branches)
    .where(and(eq(branches.companyId, companyId), inArray(branches.id, uniqueIds)));
  if (rows.length !== uniqueIds.length) {
    throw new AppError(404, "Branch not found in active company", "NOT_FOUND");
  }
}

export function parseOrThrow<TOut>(
  schema: ZodType<TOut, ZodTypeDef, unknown>,
  input: unknown,
  fallbackMessage = "Validation error"
): TOut {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(400, parsed.error.issues[0]?.message ?? fallbackMessage, "VALIDATION_ERROR");
  }
  return parsed.data;
}

/**
 * Acquires deterministic row lock on (branchId, productId) inside a DB transaction,
 * creating the branch_products row on demand if none exists yet.
 */
export async function lockBranchProduct(
  tx: DbOrTx,
  branchId: string,
  productId: string,
  fallbackCost = 0,
  companyId?: string
): Promise<{
  id: string;
  companyId: string;
  qtyOnHand: number;
  qtyReserved: number;
  avgCost: number;
}> {
  let effectiveCompanyId = companyId;
  if (!effectiveCompanyId) {
    const [b] = await tx
      .select({ companyId: branches.companyId })
      .from(branches)
      .where(eq(branches.id, branchId))
      .limit(1);
    effectiveCompanyId = b?.companyId ?? DEFAULT_COMPANY_ID;
  }

  await tx
    .insert(branchProducts)
    .values({
      companyId: effectiveCompanyId,
      branchId,
      productId,
      qtyOnHand: "0",
      qtyReserved: "0",
      avgCost: toNumeric(fallbackCost, 4),
    })
    .onConflictDoNothing();

  const rows = await tx.execute<{
    id: string;
    company_id: string;
    qty_on_hand: string;
    qty_reserved: string;
    avg_cost: string;
  }>(sql`
    SELECT id, company_id, qty_on_hand, qty_reserved, avg_cost
    FROM branch_products
    WHERE branch_id = ${branchId} AND product_id = ${productId}
    FOR UPDATE
  `);

  const row = rows[0];
  if (!row) {
    throw new AppError(500, "Failed to lock branch inventory row");
  }

  return {
    id: row.id,
    companyId: row.company_id || effectiveCompanyId,
    qtyOnHand: num(row.qty_on_hand),
    qtyReserved: num(row.qty_reserved),
    avgCost: num(row.avg_cost),
  };
}

export interface StockChangeInput {
  companyId?: string;
  branchId: string;
  productId: string;
  qtyDelta: number;
  unitCostForWmac?: number;
  fallbackCost?: number;
  recomputeAvgCost?: boolean;
  rejectNegative?: boolean;
  insufficientStockMessage?: string;
  movementType: MovementType;
  movementUnitCost?: number;
  referenceType: string;
  referenceId: string;
  referenceNumber: string;
  notes: string;
  actorId: string;
}

/**
 * Atomically locks branch inventory, validates non-negative stock when subtracting,
 * updates qtyOnHand & WMAC avgCost, and appends an immutable stock_movements ledger row.
 */
export async function applyBranchStockMovement(
  tx: DbOrTx,
  input: StockChangeInput
): Promise<{
  movementId: string;
  previousQty: number;
  rawNewQty: number;
  newQty: number;
  previousAvgCost: number;
  newAvgCost: number;
  movementCost: number;
  totalValueDelta: number;
}> {
  const fallback = input.fallbackCost ?? input.unitCostForWmac ?? 0;
  const bp = await lockBranchProduct(tx, input.branchId, input.productId, fallback, input.companyId);
  const previousQty = bp.qtyOnHand;
  const rawNewQty = previousQty + input.qtyDelta;

  if (input.rejectNegative !== false && rawNewQty < -0.0001) {
    throw new AppError(
      400,
      input.insufficientStockMessage ??
        `Insufficient stock for product ${input.productId}: available ${previousQty}, requested change ${input.qtyDelta}`,
      "INSUFFICIENT_STOCK"
    );
  }

  // Zero-stock residual clamp: eliminate fractional qty/penny residuals when hitting zero
  const isZeroingOut = Math.abs(rawNewQty) < 0.0001 && input.qtyDelta < 0;
  const newQty = isZeroingOut ? 0 : Math.max(0, rawNewQty);

  const incomingCost = input.unitCostForWmac ?? (bp.avgCost > 0 ? bp.avgCost : fallback);
  const newAvgCost =
    input.qtyDelta > 0 && input.recomputeAvgCost
      ? computeWmac(previousQty, bp.avgCost, input.qtyDelta, incomingCost)
      : bp.avgCost > 0
        ? bp.avgCost
        : fallback;

  await tx
    .update(branchProducts)
    .set({
      qtyOnHand: toNumeric(newQty, 4),
      ...(input.qtyDelta > 0 && input.recomputeAvgCost ? { avgCost: toNumeric(newAvgCost, 4) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(branchProducts.id, bp.id));

  const movementCost =
    input.movementUnitCost ?? (input.qtyDelta > 0 ? incomingCost : bp.avgCost > 0 ? bp.avgCost : fallback);

  // Sweep full carrying value cleanly when inventory hits zero
  const totalValueDelta = isZeroingOut
    ? -roundCurrency(previousQty * bp.avgCost, 4)
    : roundCurrency(input.qtyDelta * movementCost, 4);

  const [movementRow] = await tx
    .insert(stockMovements)
    .values({
      companyId: input.companyId ?? bp.companyId,
      branchId: input.branchId,
      productId: input.productId,
      movementType: input.movementType,
      qtyDelta: toNumeric(input.qtyDelta, 4),
      unitCost: toNumeric(movementCost, 4),
      balanceAfter: toNumeric(newQty, 4),
      avgCostAfter: toNumeric(newAvgCost, 4),
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      referenceNumber: input.referenceNumber,
      notes: input.notes,
      createdBy: input.actorId,
    })
    .returning({ id: stockMovements.id });

  return {
    movementId: movementRow.id,
    previousQty,
    rawNewQty,
    newQty,
    previousAvgCost: bp.avgCost,
    newAvgCost,
    movementCost,
    totalValueDelta,
  };
}

export interface LockedBranchProduct {
  id: string;
  companyId: string;
  branchId: string;
  productId: string;
  qtyOnHand: number;
  qtyReserved: number;
  avgCost: number;
}

export interface StockMovementBatchResult {
  movementId: string;
  previousQty: number;
  rawNewQty: number;
  newQty: number;
  previousAvgCost: number;
  newAvgCost: number;
  movementCost: number;
  totalValueDelta: number;
}

/**
 * Batch-locks all (branchId, productId) rows in deterministic product_id order using
 * 1 set-based INSERT ... ON CONFLICT DO NOTHING + 1 SELECT ... FOR UPDATE.
 */
export async function lockBranchProductsBatch(
  tx: DbOrTx,
  branchId: string,
  items: Array<{ productId: string; fallbackCost?: number }>,
  companyId?: string
): Promise<Map<string, LockedBranchProduct>> {
  const result = new Map<string, LockedBranchProduct>();
  if (items.length === 0) return result;

  let effectiveCompanyId = companyId;
  if (!effectiveCompanyId) {
    const [b] = await tx
      .select({ companyId: branches.companyId })
      .from(branches)
      .where(eq(branches.id, branchId))
      .limit(1);
    effectiveCompanyId = b?.companyId ?? DEFAULT_COMPANY_ID;
  }

  // Deduplicate & sort by productId for deadlock-free lock ordering
  const dedup = new Map<string, number>();
  for (const item of items) {
    if (!dedup.has(item.productId)) {
      dedup.set(item.productId, item.fallbackCost ?? 0);
    }
  }
  const sortedProductIds = Array.from(dedup.keys()).sort((a, b) => a.localeCompare(b));

  await tx
    .insert(branchProducts)
    .values(
      sortedProductIds.map((productId) => ({
        companyId: effectiveCompanyId!,
        branchId,
        productId,
        qtyOnHand: "0",
        qtyReserved: "0",
        avgCost: toNumeric(dedup.get(productId) ?? 0, 4),
      }))
    )
    .onConflictDoNothing();

  const idListSql = sql.join(
    sortedProductIds.map((id) => sql`${id}::uuid`),
    sql`, `
  );
  const rows = await tx.execute<{
    id: string;
    company_id: string;
    branch_id: string;
    product_id: string;
    qty_on_hand: string;
    qty_reserved: string;
    avg_cost: string;
  }>(sql`
    SELECT id, company_id, branch_id, product_id, qty_on_hand, qty_reserved, avg_cost
    FROM branch_products
    WHERE branch_id = ${branchId}::uuid
      AND product_id IN (${idListSql})
    ORDER BY product_id ASC
    FOR UPDATE
  `);

  for (const row of rows) {
    result.set(row.product_id, {
      id: row.id,
      companyId: row.company_id || effectiveCompanyId,
      branchId: row.branch_id,
      productId: row.product_id,
      qtyOnHand: num(row.qty_on_hand),
      qtyReserved: num(row.qty_reserved),
      avgCost: num(row.avg_cost),
    });
  }

  if (result.size !== sortedProductIds.length) {
    throw new AppError(500, "Failed to lock all branch inventory rows");
  }

  return result;
}

/**
 * Applies a batch of stock movements for a single branch using set-based SQL:
 * - Reuses `prelocked` rows (or acquires them in 1 batch)
 * - Evaluates every movement sequentially in-memory (identical WMAC, zero-stock clamp,
 *   and duplicate-product running balances to sequential `applyBranchStockMovement`)
 * - Performs 1 set-based UPDATE on `branch_products`
 * - Performs 1 set-based INSERT into `stock_movements` RETURNING id
 */
export async function applyBranchStockMovementsBatch(
  tx: DbOrTx,
  branchId: string,
  changes: StockChangeInput[],
  options: { companyId?: string; prelocked?: Map<string, LockedBranchProduct> } = {}
): Promise<StockMovementBatchResult[]> {
  if (changes.length === 0) return [];

  const companyId = options.companyId ?? changes[0]?.companyId;
  let lockedMap = options.prelocked;
  if (!lockedMap) {
    lockedMap = await lockBranchProductsBatch(
      tx,
      branchId,
      changes.map((c) => ({
        productId: c.productId,
        fallbackCost: c.fallbackCost ?? c.unitCostForWmac ?? 0,
      })),
      companyId
    );
  } else {
    // Ensure any product missing from prelocked is locked
    const missing = changes.filter((c) => !lockedMap!.has(c.productId));
    if (missing.length > 0) {
      const extra = await lockBranchProductsBatch(
        tx,
        branchId,
        missing.map((c) => ({
          productId: c.productId,
          fallbackCost: c.fallbackCost ?? c.unitCostForWmac ?? 0,
        })),
        companyId
      );
      for (const [k, v] of extra) {
        lockedMap.set(k, v);
      }
    }
  }

  // Track mutable running state per productId so multiple lines for the same product
  // produce exact sequential balanceAfter / avgCostAfter snapshots.
  const stateByProduct = new Map<
    string,
    { id: string; companyId: string; qtyOnHand: number; avgCost: number; updateAvgCost: boolean }
  >();
  for (const [productId, row] of lockedMap) {
    stateByProduct.set(productId, {
      id: row.id,
      companyId: row.companyId,
      qtyOnHand: row.qtyOnHand,
      avgCost: row.avgCost,
      updateAvgCost: false,
    });
  }

  const movementInserts: Array<typeof stockMovements.$inferInsert> = [];
  const computedResults: Array<Omit<StockMovementBatchResult, "movementId">> = [];
  const dirtyProductIds = new Set<string>();

  for (const input of changes) {
    const state = stateByProduct.get(input.productId);
    if (!state) {
      throw new AppError(500, `Missing locked branch inventory row for product ${input.productId}`);
    }
    const fallback = input.fallbackCost ?? input.unitCostForWmac ?? 0;
    const previousQty = state.qtyOnHand;
    const previousAvgCost = state.avgCost;
    const rawNewQty = previousQty + input.qtyDelta;

    if (input.rejectNegative !== false && rawNewQty < -0.0001) {
      throw new AppError(
        400,
        input.insufficientStockMessage ??
          `Insufficient stock for product ${input.productId}: available ${previousQty}, requested change ${input.qtyDelta}`,
        "INSUFFICIENT_STOCK"
      );
    }

    const isZeroingOut = Math.abs(rawNewQty) < 0.0001 && input.qtyDelta < 0;
    const newQty = isZeroingOut ? 0 : Math.max(0, rawNewQty);

    const incomingCost = input.unitCostForWmac ?? (previousAvgCost > 0 ? previousAvgCost : fallback);
    const shouldRecomputeAvg = input.qtyDelta > 0 && Boolean(input.recomputeAvgCost);
    const newAvgCost = shouldRecomputeAvg
      ? computeWmac(previousQty, previousAvgCost, input.qtyDelta, incomingCost)
      : previousAvgCost > 0
        ? previousAvgCost
        : fallback;

    const movementCost =
      input.movementUnitCost ??
      (input.qtyDelta > 0 ? incomingCost : previousAvgCost > 0 ? previousAvgCost : fallback);

    const totalValueDelta = isZeroingOut
      ? -roundCurrency(previousQty * previousAvgCost, 4)
      : roundCurrency(input.qtyDelta * movementCost, 4);

    state.qtyOnHand = newQty;
    if (shouldRecomputeAvg) {
      state.avgCost = newAvgCost;
      state.updateAvgCost = true;
    }
    dirtyProductIds.add(input.productId);

    movementInserts.push({
      companyId: input.companyId ?? state.companyId,
      branchId: input.branchId,
      productId: input.productId,
      movementType: input.movementType,
      qtyDelta: toNumeric(input.qtyDelta, 4),
      unitCost: toNumeric(movementCost, 4),
      balanceAfter: toNumeric(newQty, 4),
      avgCostAfter: toNumeric(newAvgCost, 4),
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      referenceNumber: input.referenceNumber,
      notes: input.notes,
      createdBy: input.actorId,
    });

    computedResults.push({
      previousQty,
      rawNewQty,
      newQty,
      previousAvgCost,
      newAvgCost,
      movementCost,
      totalValueDelta,
    });
  }

  // 1. Set-based UPDATE on branch_products
  const dirtyStates = Array.from(dirtyProductIds).map((pid) => stateByProduct.get(pid)!);
  if (dirtyStates.length === 1) {
    const only = dirtyStates[0]!;
    await tx
      .update(branchProducts)
      .set({
        qtyOnHand: toNumeric(only.qtyOnHand, 4),
        ...(only.updateAvgCost ? { avgCost: toNumeric(only.avgCost, 4) } : {}),
        updatedAt: new Date(),
      })
      .where(eq(branchProducts.id, only.id));
  } else if (dirtyStates.length > 1) {
    const valuesSql = sql.join(
      dirtyStates.map(
        (s) =>
          sql`(${s.id}::uuid, ${toNumeric(s.qtyOnHand, 4)}::numeric, ${toNumeric(s.avgCost, 4)}::numeric, ${s.updateAvgCost}::boolean)`
      ),
      sql`, `
    );
    await tx.execute(sql`
      UPDATE branch_products AS bp
      SET
        qty_on_hand = v.qty_on_hand,
        avg_cost = CASE WHEN v.update_avg_cost THEN v.avg_cost ELSE bp.avg_cost END,
        updated_at = now()
      FROM (VALUES ${valuesSql}) AS v(id, qty_on_hand, avg_cost, update_avg_cost)
      WHERE bp.id = v.id
    `);
  }

  // 2. Set-based INSERT into stock_movements RETURNING id
  const insertedMovements = await tx
    .insert(stockMovements)
    .values(movementInserts)
    .returning({ id: stockMovements.id });

  return computedResults.map((res, idx) => ({
    ...res,
    movementId: insertedMovements[idx]!.id,
  }));
}
