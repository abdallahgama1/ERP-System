import { and, asc, desc, eq, gte, ilike, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import {
  buildOffsetPageInfo,
  calculateLineAmounts,
  offsetPageQuerySchema,
  type SalesInvoiceStatusShared,
  type invoiceSchema,
} from "@erp/shared";
import {
  customers,
  products,
  salesInvoiceLines,
  salesInvoices,
  salesOrderLines,
  salesOrders,
} from "../../drizzle/schema.ts";
import { AppError, nextDocNumber, num, toNumeric, writeAuditLog } from "../db/helpers.ts";
import type { AppDatabase } from "../db/index.ts";
import { assertBranchAccess } from "../middleware/auth.ts";
import { assertCustomerCreditLimit } from "./credit-limit.service.ts";
import { assertNoDuplicateSalesInvoice } from "./duplicate-guard.ts";
import { applyInvoiceEInvoiceMetadata } from "./einvoicing.service.ts";
import { getGlAccountMap, postMappedJournal, reverseJournalEntriesForSource } from "./gl.service.ts";
import { consumeTrackedStock, linkConsumedAllocations } from "./lots-serials.service.ts";
import { buildBranchScopeCondition, groupByKey } from "./query-helpers.ts";
import {
  actorCompanyId,
  applyBranchStockMovement,
  applyBranchStockMovementsBatch,
  assertBranchInCompany,
  lockBranchProductsBatch,
  type RequestActor,
  type StockChangeInput,
} from "./stock-locks.ts";

export interface SalesInvoiceListQuery {
  page?: string | number;
  pageSize?: string | number;
  status?: string;
  customerId?: string;
  branchId?: string;
  fromDate?: string;
  toDate?: string;
  q?: string;
  search?: string;
}

export async function listSalesInvoices(
  db: AppDatabase,
  actor: RequestActor,
  query: SalesInvoiceListQuery = {}
) {
  const companyId = actorCompanyId(actor);
  const hasExplicitPaging = query.page !== undefined || query.pageSize !== undefined;
  const parsed = offsetPageQuerySchema.safeParse({
    page: query.page ?? 1,
    pageSize: query.pageSize ?? (hasExplicitPaging ? 50 : 200),
  });
  const page = parsed.success ? parsed.data.page : 1;
  const pageSize = parsed.success ? parsed.data.pageSize : 200;

  if (query.branchId) {
    assertBranchAccess(actor, query.branchId);
  }

  const extraConditions: SQL[] = [];
  if (query.status && query.status !== "all") {
    extraConditions.push(eq(salesInvoices.status, query.status as SalesInvoiceStatusShared));
  }
  if (query.customerId) {
    extraConditions.push(eq(salesInvoices.customerId, query.customerId));
  }
  if (query.fromDate) {
    extraConditions.push(gte(salesInvoices.invoiceDate, new Date(query.fromDate)));
  }
  if (query.toDate) {
    extraConditions.push(lte(salesInvoices.invoiceDate, new Date(query.toDate)));
  }
  const term = (query.q ?? query.search)?.trim();
  if (term) {
    const pattern = `%${term}%`;
    const matchedCustomers = await db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.companyId, companyId), ilike(customers.name, pattern)));
    const customerIds = matchedCustomers.map((c) => c.id);
    if (customerIds.length > 0) {
      extraConditions.push(
        or(ilike(salesInvoices.invoiceNumber, pattern), inArray(salesInvoices.customerId, customerIds))!
      );
    } else {
      extraConditions.push(ilike(salesInvoices.invoiceNumber, pattern));
    }
  }

  const scopeCond = buildBranchScopeCondition(salesInvoices.branchId, actor, query.branchId);
  if (scopeCond === "EMPTY") {
    return { items: [], pageInfo: buildOffsetPageInfo(page, pageSize, 0) };
  }

  const whereConds: SQL[] = [eq(salesInvoices.companyId, companyId)];
  if (scopeCond) whereConds.push(scopeCond);
  whereConds.push(...extraConditions);
  const whereClause = and(...whereConds);

  const [[countRow], headerRows] = await Promise.all([
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(salesInvoices)
      .where(whereClause),
    db
      .select({
        inv: salesInvoices,
        customerName: customers.name,
        soNumber: salesOrders.soNumber,
      })
      .from(salesInvoices)
      .leftJoin(customers, and(eq(customers.id, salesInvoices.customerId), eq(customers.companyId, companyId)))
      .leftJoin(salesOrders, and(eq(salesOrders.id, salesInvoices.soId), eq(salesOrders.companyId, companyId)))
      .where(whereClause)
      .orderBy(desc(salesInvoices.createdAt), desc(salesInvoices.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);

  const pageInfo = buildOffsetPageInfo(page, pageSize, countRow?.total ?? 0);
  if (headerRows.length === 0) return { items: [], pageInfo };

  const lineRows = await db
    .select({
      line: salesInvoiceLines,
      productName: products.name,
      productSku: products.sku,
    })
    .from(salesInvoiceLines)
    .leftJoin(products, and(eq(products.id, salesInvoiceLines.productId), eq(products.companyId, companyId)))
    .where(
      inArray(
        salesInvoiceLines.invoiceId,
        headerRows.map((h) => h.inv.id)
      )
    );
  const linesMap = groupByKey(lineRows, (r) => r.line.invoiceId);

  const items = headerRows.map(({ inv, customerName, soNumber }) => ({
    ...inv,
    customerName: customerName ?? "",
    soNumber: soNumber ?? null,
    fxRate: num(inv.fxRate),
    subtotal: num(inv.subtotal),
    taxTotal: num(inv.taxTotal),
    totalAmount: num(inv.totalAmount),
    paidAmount: num(inv.paidAmount),
    creditAppliedAmount: num(inv.creditAppliedAmount),
    retainerAppliedAmount: num(inv.retainerAppliedAmount),
    invoiceDate: inv.invoiceDate.toISOString(),
    dueDate: inv.dueDate.toISOString(),
    createdAt: inv.createdAt.toISOString(),
    lines: (linesMap.get(inv.id) ?? []).map(({ line: l, productName, productSku }) => ({
      ...l,
      productName: productName ?? l.description ?? "",
      productSku: productSku ?? "",
      quantity: num(l.quantity),
      unitPrice: num(l.unitPrice),
      unitCostSnapshot: num(l.unitCostSnapshot),
      discount: num(l.discount),
      taxRate: num(l.taxRate),
      taxAmount: num(l.taxAmount),
      lineTotal: num(l.lineTotal),
    })),
  }));

  return { items, pageInfo };
}

export async function getSalesInvoiceById(db: AppDatabase, actor: RequestActor, id: string) {
  const companyId = actorCompanyId(actor);
  const [row] = await db
    .select({
      inv: salesInvoices,
      customerName: customers.name,
      soNumber: salesOrders.soNumber,
    })
    .from(salesInvoices)
    .leftJoin(customers, and(eq(customers.id, salesInvoices.customerId), eq(customers.companyId, companyId)))
    .leftJoin(salesOrders, and(eq(salesOrders.id, salesInvoices.soId), eq(salesOrders.companyId, companyId)))
    .where(and(eq(salesInvoices.id, id), eq(salesInvoices.companyId, companyId)))
    .limit(1);
  if (!row) throw new AppError(404, "Invoice not found", "NOT_FOUND");
  const { inv, customerName, soNumber } = row;
  assertBranchAccess(actor, inv.branchId);

  const lineRows = await db
    .select({
      line: salesInvoiceLines,
      productName: products.name,
      productSku: products.sku,
    })
    .from(salesInvoiceLines)
    .leftJoin(products, and(eq(products.id, salesInvoiceLines.productId), eq(products.companyId, companyId)))
    .where(eq(salesInvoiceLines.invoiceId, inv.id));

  return {
    ...inv,
    customerName: customerName ?? "",
    soNumber: soNumber ?? null,
    fxRate: num(inv.fxRate),
    subtotal: num(inv.subtotal),
    taxTotal: num(inv.taxTotal),
    totalAmount: num(inv.totalAmount),
    paidAmount: num(inv.paidAmount),
    creditAppliedAmount: num(inv.creditAppliedAmount),
    retainerAppliedAmount: num(inv.retainerAppliedAmount),
    invoiceDate: inv.invoiceDate.toISOString(),
    dueDate: inv.dueDate.toISOString(),
    createdAt: inv.createdAt.toISOString(),
    lines: lineRows.map(({ line: l, productName, productSku }) => ({
      ...l,
      productName: productName ?? l.description ?? "",
      productSku: productSku ?? "",
      quantity: num(l.quantity),
      unitPrice: num(l.unitPrice),
      unitCostSnapshot: num(l.unitCostSnapshot),
      discount: num(l.discount),
      taxRate: num(l.taxRate),
      taxAmount: num(l.taxAmount),
      lineTotal: num(l.lineTotal),
    })),
  };
}

export async function createSalesInvoice(
  db: AppDatabase,
  actor: RequestActor,
  data: z.infer<typeof invoiceSchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  assertBranchAccess(actor, data.branchId);

  return db.transaction(async (tx) => {
    await assertBranchInCompany(tx, data.branchId, companyId);
    const [cust] = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.id, data.customerId), eq(customers.companyId, companyId)))
      .limit(1);
    if (!cust) throw new AppError(404, "Customer not found", "NOT_FOUND");

    if (data.soId) {
      const [so] = await tx
        .select({ id: salesOrders.id })
        .from(salesOrders)
        .where(and(eq(salesOrders.id, data.soId), eq(salesOrders.companyId, companyId)))
        .limit(1);
      if (!so) throw new AppError(404, "Sales order not found", "NOT_FOUND");
    }

    const lineProdIds = Array.from(new Set(data.lines.map((l) => l.productId).filter((pid): pid is string => Boolean(pid))));
    const productsById = new Map<string, typeof products.$inferSelect>();
    if (lineProdIds.length > 0) {
      const validProds = await tx
        .select()
        .from(products)
        .where(and(eq(products.companyId, companyId), inArray(products.id, lineProdIds)));
      if (validProds.length !== lineProdIds.length) {
        throw new AppError(404, "One or more products not found in active company", "NOT_FOUND");
      }
      for (const p of validProds) {
        productsById.set(p.id, p);
      }
    }

    let subtotal = 0;
    let taxTotal = 0;
    const computedLines = data.lines.map((l) => {
      const { taxable, taxAmount, lineTotal } = calculateLineAmounts(
        { quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount, taxRate: l.taxRate },
        4
      );
      subtotal += taxable;
      taxTotal += taxAmount;
      return { ...l, taxAmount, lineTotal };
    });

    const invoiceDate = data.invoiceDate ? new Date(data.invoiceDate) : new Date();
    await assertNoDuplicateSalesInvoice(tx, {
      companyId,
      customerId: data.customerId,
      amount: subtotal + taxTotal,
      invoiceDate,
      confirmDuplicate: data.confirmDuplicate,
    });

    const shouldDeduct = data.status === "Sent";
    if (shouldDeduct) {
      await assertCustomerCreditLimit(tx, data.customerId, subtotal + taxTotal, data.soId ?? null, companyId);
    }

    const sorted = [...computedLines].sort((a, b) => (a.productId ?? "").localeCompare(b.productId ?? ""));

    // Batch-lock branch_products BEFORE acquiring document_sequences row lock so stock validation
    // and lock contention never stretch sequence lock hold time.
    const stockItemsToLock: Array<{ productId: string; fallbackCost: number }> = [];
    if (shouldDeduct) {
      for (const line of sorted) {
        if (!line.productId) continue;
        const prod = productsById.get(line.productId);
        if (!prod) throw new AppError(404, `Product ${line.productId} not found`, "NOT_FOUND");
        if (prod.itemType !== "non_stock" && prod.itemType !== "service") {
          stockItemsToLock.push({ productId: line.productId, fallbackCost: num(prod.costPrice) });
        }
      }
    }
    const prelockedStock =
      shouldDeduct && stockItemsToLock.length > 0
        ? await lockBranchProductsBatch(tx, data.branchId, stockItemsToLock, companyId)
        : undefined;

    // Pre-fetch GL map before acquiring sequence lock so sequence lock is held only for final writes
    const glMap = shouldDeduct ? await getGlAccountMap(tx, companyId) : undefined;

    // Acquire document_sequences lock as late as possible (right before INSERT)
    const invoiceNumber = await nextDocNumber(tx, "INV", "INV-", null, companyId);

    const [inv] = await tx
      .insert(salesInvoices)
      .values({
        companyId,
        invoiceNumber,
        customerId: data.customerId,
        branchId: data.branchId,
        soId: data.soId ?? null,
        status: data.status,
        invoiceDate,
        dueDate: new Date(data.dueDate),
        currency: data.currency,
        fxRate: toNumeric(data.fxRate, 6),
        subtotal: toNumeric(subtotal, 4),
        taxTotal: toNumeric(taxTotal, 4),
        totalAmount: toNumeric(subtotal + taxTotal, 4),
        notes: data.notes,
        createdBy: actor.id,
      })
      .returning();

    let totalCogsVal = 0;
    const stockChangeSpecs: StockChangeInput[] = [];
    const stockChangeMeta: Array<{
      lineIdx: number;
      tracked: Awaited<ReturnType<typeof consumeTrackedStock>>;
    }> = [];

    if (shouldDeduct) {
      for (let i = 0; i < sorted.length; i++) {
        const line = sorted[i]!;
        if (!line.productId) continue;
        const prod = productsById.get(line.productId)!;
        const isStockItem = prod.itemType !== "non_stock" && prod.itemType !== "service";
        if (!isStockItem) continue;

        const tracked = await consumeTrackedStock(tx, {
          companyId,
          product: prod,
          branchId: data.branchId,
          quantity: line.quantity,
          lotAllocations: line.lotAllocations,
          serialNumbers: line.serialNumbers,
          serialNextStatus: "sold",
          soldInvoiceId: inv.id,
        });

        stockChangeMeta.push({ lineIdx: i, tracked });
        stockChangeSpecs.push({
          companyId,
          branchId: data.branchId,
          productId: line.productId,
          qtyDelta: -line.quantity,
          fallbackCost: num(prod.costPrice),
          movementType: "sales_invoice",
          movementUnitCost: tracked.tracked ? tracked.unitCost : undefined,
          referenceType: "sales_invoice",
          referenceId: inv.id,
          referenceNumber: inv.invoiceNumber,
          insufficientStockMessage: `Insufficient stock for ${prod.name}: requested ${line.quantity}`,
          notes: `Sales invoice ${inv.invoiceNumber}`,
          actorId: actor.id,
        });
      }
    }

    const lineUnitCosts = new Array<number>(sorted.length).fill(0);
    if (stockChangeSpecs.length > 0) {
      const movedList = await applyBranchStockMovementsBatch(tx, data.branchId, stockChangeSpecs, {
        companyId,
        prelocked: prelockedStock,
      });
      for (let k = 0; k < movedList.length; k++) {
        const moved = movedList[k]!;
        const meta = stockChangeMeta[k]!;
        if (meta.tracked.tracked) {
          await linkConsumedAllocations(tx, moved.movementId, meta.tracked.allocations);
        }
        lineUnitCosts[meta.lineIdx] = meta.tracked.tracked ? meta.tracked.unitCost : moved.movementCost;
        totalCogsVal += meta.tracked.tracked ? meta.tracked.totalCost : Math.abs(moved.totalValueDelta);
      }
    }

    if (sorted.length > 0) {
      await tx.insert(salesInvoiceLines).values(
        sorted.map((line, i) => ({
          invoiceId: inv.id,
          productId: line.productId ?? null,
          description: line.description,
          quantity: toNumeric(line.quantity, 4),
          unitPrice: toNumeric(line.unitPrice, 4),
          unitCostSnapshot: toNumeric(lineUnitCosts[i] ?? 0, 4),
          discount: toNumeric(line.discount, 4),
          taxRate: toNumeric(line.taxRate, 4),
          taxAmount: toNumeric(line.taxAmount, 4),
          lineTotal: toNumeric(line.lineTotal, 4),
        }))
      );
    }

    if (shouldDeduct) {
      await postMappedJournal(tx, {
        companyId,
        branchId: inv.branchId,
        entryDate: inv.invoiceDate,
        sourceType: "sales_invoice",
        sourceId: inv.id,
        referenceNumber: inv.invoiceNumber,
        memo: `Sales invoice ${inv.invoiceNumber}`,
        createdBy: actor.id,
        preloadedGlMap: glMap,
        skipBranchCheck: true,
        lines: [
          { mappingKey: "accounts_receivable", debit: subtotal + taxTotal, currency: data.currency, fxRate: data.fxRate },
          { mappingKey: "sales_revenue", credit: subtotal, currency: data.currency, fxRate: data.fxRate },
          { mappingKey: "output_vat", credit: taxTotal, currency: data.currency, fxRate: data.fxRate },
        ],
      });

      if (totalCogsVal > 0.0001) {
        await postMappedJournal(tx, {
          companyId,
          branchId: inv.branchId,
          entryDate: inv.invoiceDate,
          sourceType: "sales_invoice",
          sourceId: inv.id,
          referenceNumber: inv.invoiceNumber,
          memo: `Sales invoice COGS ${inv.invoiceNumber}`,
          createdBy: actor.id,
          preloadedGlMap: glMap,
          skipBranchCheck: true,
          lines: [
            { mappingKey: "cogs", debit: totalCogsVal },
            { mappingKey: "inventory_asset", credit: totalCogsVal },
          ],
        });
      }

      const einv = await applyInvoiceEInvoiceMetadata(tx, inv.id);
      inv.eInvoiceStatus = einv.eInvoiceStatus;
      inv.icv = einv.icv;
      inv.invoiceHash = einv.invoiceHash;
      inv.prevInvoiceHash = einv.prevInvoiceHash;
      inv.qrTlv = einv.qrTlv;
    }

    if (data.soId && shouldDeduct) {
      const soLines = await tx.select().from(salesOrderLines).where(eq(salesOrderLines.soId, data.soId));
      for (const line of sorted) {
        if (!line.productId) continue;
        const match = soLines.find((sl) => sl.productId === line.productId);
        if (match) {
          await tx
            .update(salesOrderLines)
            .set({ invoicedQty: toNumeric(num(match.invoicedQty) + line.quantity, 4) })
            .where(eq(salesOrderLines.id, match.id));
        }
      }
      const refreshed = await tx.select().from(salesOrderLines).where(eq(salesOrderLines.soId, data.soId));
      const allFulfilled = refreshed.every((sl) => num(sl.invoicedQty) >= num(sl.quantity));
      await tx
        .update(salesOrders)
        .set({ status: allFulfilled ? "Fulfilled" : "Partially Fulfilled", updatedAt: new Date() })
        .where(and(eq(salesOrders.id, data.soId), eq(salesOrders.companyId, companyId)));
    }

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: inv.branchId,
      action: "sales_invoice.created",
      entityType: "sales",
      entityId: inv.id,
      entityLabel: inv.invoiceNumber,
      ipAddress,
    });

    return inv;
  });
}

export async function sendSalesInvoice(db: AppDatabase, actor: RequestActor, id: string, ipAddress?: string) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const invRows = await tx.execute<{
      id: string;
      invoice_number: string;
      customer_id: string;
      branch_id: string;
      so_id: string | null;
      status: string;
      invoice_date: Date;
      currency: string;
      fx_rate: string;
      subtotal: string;
      tax_total: string;
      total_amount: string;
    }>(sql`
      SELECT id, invoice_number, customer_id, branch_id, so_id, status, invoice_date, currency, fx_rate, subtotal, tax_total, total_amount
      FROM sales_invoices WHERE id = ${id} AND company_id = ${companyId} FOR UPDATE
    `);
    const inv = invRows[0];
    if (!inv) throw new AppError(404, "Invoice not found", "NOT_FOUND");
    assertBranchAccess(actor, inv.branch_id);
    if (inv.status !== "Draft") {
      throw new AppError(400, "Only Draft invoices can be posted/sent", "INVALID_STATUS");
    }
    await assertCustomerCreditLimit(tx, inv.customer_id, num(inv.total_amount), inv.so_id, companyId);

    const lines = await tx
      .select()
      .from(salesInvoiceLines)
      .where(eq(salesInvoiceLines.invoiceId, id))
      .orderBy(asc(salesInvoiceLines.productId));

    let totalCogsVal = 0;
    for (const line of lines) {
      if (!line.productId) continue;
      const qty = num(line.quantity);
      const [prod] = await tx
        .select()
        .from(products)
        .where(and(eq(products.id, line.productId), eq(products.companyId, companyId)))
        .limit(1);
      if (!prod) throw new AppError(404, `Product ${line.productId} not found`, "NOT_FOUND");
      if (prod.itemType === "non_stock" || prod.itemType === "service") continue;

      const tracked = await consumeTrackedStock(tx, {
        companyId,
        product: prod,
        branchId: inv.branch_id,
        quantity: qty,
        serialNextStatus: "sold",
        soldInvoiceId: inv.id,
      });

      const moved = await applyBranchStockMovement(tx, {
        companyId,
        branchId: inv.branch_id,
        productId: line.productId,
        qtyDelta: -qty,
        fallbackCost: num(prod.costPrice),
        movementType: "sales_invoice",
        movementUnitCost: tracked.tracked ? tracked.unitCost : undefined,
        referenceType: "sales_invoice",
        referenceId: inv.id,
        referenceNumber: inv.invoice_number,
        insufficientStockMessage: `Insufficient stock for ${prod.name}: requested ${qty}`,
        notes: `Posted sales invoice ${inv.invoice_number}`,
        actorId: actor.id,
      });
      if (tracked.tracked) {
        await linkConsumedAllocations(tx, moved.movementId, tracked.allocations);
      }
      totalCogsVal += tracked.tracked ? tracked.totalCost : Math.abs(moved.totalValueDelta);

      await tx
        .update(salesInvoiceLines)
        .set({ unitCostSnapshot: toNumeric(tracked.tracked ? tracked.unitCost : moved.movementCost, 4) })
        .where(eq(salesInvoiceLines.id, line.id));
    }

    const [res] = await tx
      .update(salesInvoices)
      .set({ status: "Sent", updatedAt: new Date() })
      .where(and(eq(salesInvoices.id, id), eq(salesInvoices.companyId, companyId)))
      .returning();

    const fxRate = num(inv.fx_rate) || 1;
    await postMappedJournal(tx, {
      companyId,
      branchId: inv.branch_id,
      entryDate: new Date(inv.invoice_date),
      sourceType: "sales_invoice",
      sourceId: id,
      referenceNumber: inv.invoice_number,
      memo: `Sales invoice ${inv.invoice_number}`,
      createdBy: actor.id,
      lines: [
        { mappingKey: "accounts_receivable", debit: num(inv.total_amount), currency: inv.currency, fxRate },
        { mappingKey: "sales_revenue", credit: num(inv.subtotal), currency: inv.currency, fxRate },
        { mappingKey: "output_vat", credit: num(inv.tax_total), currency: inv.currency, fxRate },
      ],
    });

    if (totalCogsVal > 0.0001) {
      await postMappedJournal(tx, {
        companyId,
        branchId: inv.branch_id,
        entryDate: new Date(inv.invoice_date),
        sourceType: "sales_invoice",
        sourceId: id,
        referenceNumber: inv.invoice_number,
        memo: `Sales invoice COGS ${inv.invoice_number}`,
        createdBy: actor.id,
        lines: [
          { mappingKey: "cogs", debit: totalCogsVal },
          { mappingKey: "inventory_asset", credit: totalCogsVal },
        ],
      });
    }

    await applyInvoiceEInvoiceMetadata(tx, id);

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: inv.branch_id,
      action: "sales_invoice.sent",
      entityType: "sales",
      entityId: id,
      entityLabel: inv.invoice_number,
      ipAddress,
    });

    return res;
  });
}

export async function voidSalesInvoice(
  db: AppDatabase,
  actor: RequestActor,
  id: string,
  reason: string,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const [inv] = await tx
      .select()
      .from(salesInvoices)
      .where(and(eq(salesInvoices.id, id), eq(salesInvoices.companyId, companyId)))
      .limit(1);
    if (!inv) throw new AppError(404, "Invoice not found", "NOT_FOUND");
    assertBranchAccess(actor, inv.branchId);
    if (inv.status === "Cancelled") throw new AppError(400, "Invoice is already voided", "ALREADY_VOIDED");
    if (num(inv.paidAmount) > 0 || num(inv.creditAppliedAmount) > 0 || num(inv.retainerAppliedAmount) > 0) {
      throw new AppError(400, "Cannot void invoice with applied payments, credits, or retainers", "INVOICE_SETTLED");
    }

    if (inv.status !== "Draft") {
      const lines = await tx
        .select()
        .from(salesInvoiceLines)
        .where(eq(salesInvoiceLines.invoiceId, id))
        .orderBy(asc(salesInvoiceLines.productId));

      for (const line of lines) {
        if (!line.productId) continue;
        const [prod] = await tx
          .select({ itemType: products.itemType })
          .from(products)
          .where(and(eq(products.id, line.productId), eq(products.companyId, companyId)))
          .limit(1);
        if (prod && (prod.itemType === "non_stock" || prod.itemType === "service")) continue;
        const qty = num(line.quantity);
        const unitCost = num(line.unitCostSnapshot);
        await applyBranchStockMovement(tx, {
          companyId,
          branchId: inv.branchId,
          productId: line.productId,
          qtyDelta: qty,
          unitCostForWmac: unitCost,
          fallbackCost: unitCost,
          recomputeAvgCost: true,
          movementType: "adjustment_in",
          movementUnitCost: unitCost,
          referenceType: "sales_invoice_void",
          referenceId: inv.id,
          referenceNumber: inv.invoiceNumber,
          notes: `Voided invoice ${inv.invoiceNumber}: ${reason}`,
          actorId: actor.id,
        });
      }
    }

    const [res] = await tx
      .update(salesInvoices)
      .set({
        status: "Cancelled",
        voidReason: reason,
        voidedAt: new Date(),
        voidedBy: actor.id,
        updatedAt: new Date(),
      })
      .where(and(eq(salesInvoices.id, id), eq(salesInvoices.companyId, companyId)))
      .returning();

    await reverseJournalEntriesForSource(tx, "sales_invoice", id, actor.id, reason, companyId);

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: inv.branchId,
      action: "sales_invoice.voided",
      entityType: "sales",
      entityId: id,
      entityLabel: inv.invoiceNumber,
      details: { reason },
      ipAddress,
    });

    return res;
  });
}
