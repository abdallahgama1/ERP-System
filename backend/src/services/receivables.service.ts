import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  calculateLineAmounts,
  roundCurrency,
  type applyAmountSchema,
  type receivedPaymentSchema,
  type retainerSchema,
  type salesReturnSchema,
} from "@erp/shared";
import {
  creditNoteApplications,
  customers,
  products,
  receivedPaymentAllocations,
  receivedPayments,
  retainerApplications,
  retainerInvoices,
  salesInvoices,
  salesReturnLines,
  salesReturns,
} from "../../drizzle/schema.ts";
import { AppError, nextDocNumber, num, toNumeric, writeAuditLog } from "../db/helpers.ts";
import type { AppDatabase } from "../db/index.ts";
import { assertBranchAccess } from "../middleware/auth.ts";
import { assertNoDuplicateReceivedPayment } from "./duplicate-guard.ts";
import { applySalesReturnEInvoiceMetadata } from "./einvoicing.service.ts";
import { getGlAccountMap, postMappedJournal, reverseJournalEntriesForSource } from "./gl.service.ts";
import { buildBranchScopeCondition, groupByKey, listBranchScoped } from "./query-helpers.ts";
import {
  actorCompanyId,
  applyBranchStockMovementsBatch,
  assertBranchInCompany,
  lockBranchProductsBatch,
  type RequestActor,
  type StockChangeInput,
} from "./stock-locks.ts";

export async function listReceivedPayments(
  db: AppDatabase,
  actor: RequestActor,
  rawQuery?: { branchId?: string; page?: string | number; pageSize?: string | number; limit?: string | number }
) {
  const companyId = actorCompanyId(actor);
  const requestedBranchId =
    rawQuery?.branchId && rawQuery.branchId !== "all" ? String(rawQuery.branchId).trim() : undefined;
  if (requestedBranchId) {
    assertBranchAccess(actor, requestedBranchId);
  }
  const scopeCond = buildBranchScopeCondition(receivedPayments.branchId, actor, requestedBranchId, true);
  if (scopeCond === "EMPTY") return [];

  const companyCond = eq(receivedPayments.companyId, companyId);
  const whereClause = scopeCond ? and(companyCond, scopeCond) : companyCond;

  const pageSizeRaw = Number(rawQuery?.pageSize ?? rawQuery?.limit ?? 500);
  const limit = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(Math.trunc(pageSizeRaw), 500) : 500;
  const pageRaw = Number(rawQuery?.page ?? 1);
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.trunc(pageRaw) : 1;

  const list = await db
    .select()
    .from(receivedPayments)
    .where(whereClause)
    .orderBy(desc(receivedPayments.createdAt), desc(receivedPayments.id))
    .limit(limit)
    .offset((page - 1) * limit);
  if (list.length === 0) return [];

  const allocs = await db
    .select()
    .from(receivedPaymentAllocations)
    .where(inArray(receivedPaymentAllocations.paymentId, list.map((p) => p.id)));
  const allocMap = groupByKey(allocs, (a) => a.paymentId);

  return list.map((p) => ({
    ...p,
    amount: num(p.amount),
    fxRate: num(p.fxRate),
    paymentDate: p.paymentDate.toISOString(),
    createdAt: p.createdAt.toISOString(),
    allocations: (allocMap.get(p.id) ?? []).map((a) => ({
      invoiceId: a.invoiceId,
      amount: num(a.amount),
    })),
  }));
}

export async function createReceivedPayment(
  db: AppDatabase,
  actor: RequestActor,
  data: z.infer<typeof receivedPaymentSchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  const totalAllocated = data.allocations.reduce((s, a) => s + a.amount, 0);
  if (totalAllocated > data.amount + 0.0001) {
    throw new AppError(400, "Allocated amount exceeds payment amount", "INVALID_ALLOCATION");
  }
  if (data.branchId) assertBranchAccess(actor, data.branchId);

  return db.transaction(async (tx) => {
    if (data.branchId) {
      await assertBranchInCompany(tx, data.branchId, companyId);
    }
    const [cust] = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.id, data.customerId), eq(customers.companyId, companyId)))
      .limit(1);
    if (!cust) throw new AppError(404, "Customer not found", "NOT_FOUND");

    const paymentDate = data.paymentDate ? new Date(data.paymentDate) : new Date();
    await assertNoDuplicateReceivedPayment(tx, {
      companyId,
      customerId: data.customerId,
      amount: data.amount,
      paymentDate,
      confirmDuplicate: data.confirmDuplicate,
    });

    // Lock and validate ALL allocated invoices in 1 set-based query BEFORE acquiring document_sequences lock
    let allocatedTxSum = 0;
    let allocatedArBaseSum = 0;
    const invoiceUpdates: Array<{ id: string; nextPaid: number; nextStatus: string }> = [];
    const allocationRows: Array<{ invoiceId: string; amount: number }> = [];

    if (data.allocations.length > 0) {
      const uniqueInvIds = Array.from(new Set(data.allocations.map((a) => a.invoiceId))).sort((a, b) =>
        a.localeCompare(b)
      );
      const invIdListSql = sql.join(
        uniqueInvIds.map((id) => sql`${id}::uuid`),
        sql`, `
      );
      const lockedInvs = await tx.execute<{
        id: string;
        currency: string;
        fx_rate: string;
        total_amount: string;
        paid_amount: string;
        credit_applied_amount: string;
        retainer_applied_amount: string;
        status: string;
      }>(sql`
        SELECT id, currency, fx_rate, total_amount, paid_amount, credit_applied_amount, retainer_applied_amount, status
        FROM sales_invoices
        WHERE company_id = ${companyId}::uuid AND id IN (${invIdListSql})
        ORDER BY id ASC
        FOR UPDATE
      `);
      const invById = new Map(
        lockedInvs.map((inv) => [
          inv.id,
          {
            ...inv,
            runningPaid: num(inv.paid_amount),
          },
        ])
      );

      for (const alloc of data.allocations) {
        const inv = invById.get(alloc.invoiceId);
        if (!inv) throw new AppError(404, "Referenced invoice not found", "NOT_FOUND");
        if (inv.status === "Cancelled") throw new AppError(400, "Cannot apply payment to voided invoice", "INVALID_STATUS");

        const settled = inv.runningPaid + num(inv.credit_applied_amount) + num(inv.retainer_applied_amount);
        const balance = num(inv.total_amount) - settled;
        if (alloc.amount > balance + 0.0001) {
          throw new AppError(400, "Payment allocation exceeds invoice balance", "OVERPAYMENT");
        }

        const nextPaid = inv.runningPaid + alloc.amount;
        const nextTotalSettled = settled + alloc.amount;
        const nextStatus = nextTotalSettled >= num(inv.total_amount) - 0.0001 ? "Paid" : "Partially Paid";
        inv.runningPaid = nextPaid;

        allocationRows.push({ invoiceId: inv.id, amount: alloc.amount });
        allocatedTxSum = roundCurrency(allocatedTxSum + alloc.amount, 4);
        const invFx = inv.currency.toUpperCase() === data.currency.toUpperCase() ? num(inv.fx_rate) : data.fxRate;
        allocatedArBaseSum = roundCurrency(allocatedArBaseSum + alloc.amount * invFx, 4);

        const existingUpd = invoiceUpdates.find((u) => u.id === inv.id);
        if (existingUpd) {
          existingUpd.nextPaid = nextPaid;
          existingUpd.nextStatus = nextStatus;
        } else {
          invoiceUpdates.push({ id: inv.id, nextPaid, nextStatus });
        }
      }
    }

    const glMap = await getGlAccountMap(tx, companyId);

    // Acquire document_sequences lock as late as possible (right before INSERT)
    const paymentNumber = await nextDocNumber(tx, "RPAY", "RP-", null, companyId);
    const [rp] = await tx
      .insert(receivedPayments)
      .values({
        companyId,
        paymentNumber,
        customerId: data.customerId,
        branchId: data.branchId ?? null,
        paymentDate,
        amount: toNumeric(data.amount, 4),
        currency: data.currency,
        fxRate: toNumeric(data.fxRate, 6),
        paymentMethod: data.paymentMethod,
        reference: data.reference,
        status: "Posted",
        notes: data.notes,
        createdBy: actor.id,
      })
      .returning();

    if (invoiceUpdates.length === 1) {
      const only = invoiceUpdates[0]!;
      await tx
        .update(salesInvoices)
        .set({ paidAmount: toNumeric(only.nextPaid, 4), status: only.nextStatus as "Paid" | "Partially Paid", updatedAt: new Date() })
        .where(and(eq(salesInvoices.id, only.id), eq(salesInvoices.companyId, companyId)));
    } else if (invoiceUpdates.length > 1) {
      const valuesSql = sql.join(
        invoiceUpdates.map((u) => sql`(${u.id}::uuid, ${toNumeric(u.nextPaid, 4)}::numeric, ${u.nextStatus}::text)`),
        sql`, `
      );
      await tx.execute(sql`
        UPDATE sales_invoices AS si
        SET paid_amount = v.paid_amount, status = v.status, updated_at = now()
        FROM (VALUES ${valuesSql}) AS v(id, paid_amount, status)
        WHERE si.id = v.id AND si.company_id = ${companyId}::uuid
      `);
    }

    if (allocationRows.length > 0) {
      await tx.insert(receivedPaymentAllocations).values(
        allocationRows.map((a) => ({
          paymentId: rp.id,
          invoiceId: a.invoiceId,
          amount: toNumeric(a.amount, 4),
        }))
      );
    }

    const unallocatedTx = Math.max(0, roundCurrency(data.amount - allocatedTxSum, 4));
    const cashBase = roundCurrency(data.amount * data.fxRate, 4);
    const arCreditBase = roundCurrency(allocatedArBaseSum + unallocatedTx * data.fxRate, 4);
    const realizedFxGainLoss = roundCurrency(cashBase - arCreditBase, 4);

    if (Math.abs(realizedFxGainLoss) >= 0.01) {
      await postMappedJournal(tx, {
        companyId,
        branchId: rp.branchId,
        entryDate: rp.paymentDate,
        sourceType: "received_payment",
        sourceId: rp.id,
        referenceNumber: rp.paymentNumber,
        memo: `Customer payment received ${rp.paymentNumber} (with realized FX)`,
        createdBy: actor.id,
        preloadedGlMap: glMap,
        skipBranchCheck: true,
        lines: [
          { mappingKey: "default_cash_bank", debit: cashBase, fxRate: 1 },
          { mappingKey: "accounts_receivable", credit: arCreditBase, fxRate: 1 },
          {
            mappingKey: "realized_fx",
            debit: realizedFxGainLoss < 0 ? Math.abs(realizedFxGainLoss) : 0,
            credit: realizedFxGainLoss > 0 ? realizedFxGainLoss : 0,
            fxRate: 1,
            description: `Realized FX ${realizedFxGainLoss > 0 ? "gain" : "loss"} on ${rp.paymentNumber}`,
          },
        ],
      });
    } else {
      await postMappedJournal(tx, {
        companyId,
        branchId: rp.branchId,
        entryDate: rp.paymentDate,
        sourceType: "received_payment",
        sourceId: rp.id,
        referenceNumber: rp.paymentNumber,
        memo: `Customer payment received ${rp.paymentNumber}`,
        createdBy: actor.id,
        preloadedGlMap: glMap,
        skipBranchCheck: true,
        lines: [
          { mappingKey: "default_cash_bank", debit: data.amount, currency: data.currency, fxRate: data.fxRate },
          { mappingKey: "accounts_receivable", credit: data.amount, currency: data.currency, fxRate: data.fxRate },
        ],
      });
    }

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: rp.branchId,
      action: "received_payment.created",
      entityType: "sales",
      entityId: rp.id,
      entityLabel: rp.paymentNumber,
      details: { amount: data.amount },
      ipAddress,
    });

    return rp;
  });
}

export async function voidReceivedPayment(
  db: AppDatabase,
  actor: RequestActor,
  id: string,
  reason: string,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const [rp] = await tx
      .select()
      .from(receivedPayments)
      .where(and(eq(receivedPayments.id, id), eq(receivedPayments.companyId, companyId)))
      .limit(1);
    if (!rp) throw new AppError(404, "Payment not found", "NOT_FOUND");
    if (rp.status === "Voided") throw new AppError(400, "Payment is already voided", "ALREADY_VOIDED");

    const allocs = await tx
      .select()
      .from(receivedPaymentAllocations)
      .where(eq(receivedPaymentAllocations.paymentId, id));

    for (const alloc of allocs) {
      const invRows = await tx.execute<{
        id: string;
        total_amount: string;
        paid_amount: string;
        credit_applied_amount: string;
        retainer_applied_amount: string;
      }>(sql`
        SELECT id, total_amount, paid_amount, credit_applied_amount, retainer_applied_amount
        FROM sales_invoices WHERE id = ${alloc.invoiceId} AND company_id = ${companyId} FOR UPDATE
      `);
      const inv = invRows[0];
      if (!inv) continue;
      const nextPaid = Math.max(0, num(inv.paid_amount) - num(alloc.amount));
      const totalSettled = nextPaid + num(inv.credit_applied_amount) + num(inv.retainer_applied_amount);
      const nextStatus = totalSettled <= 0.0001 ? "Sent" : "Partially Paid";

      await tx
        .update(salesInvoices)
        .set({ paidAmount: toNumeric(nextPaid, 4), status: nextStatus, updatedAt: new Date() })
        .where(and(eq(salesInvoices.id, inv.id), eq(salesInvoices.companyId, companyId)));
    }

    const [res] = await tx
      .update(receivedPayments)
      .set({ status: "Voided", voidReason: reason, voidedAt: new Date(), voidedBy: actor.id })
      .where(and(eq(receivedPayments.id, id), eq(receivedPayments.companyId, companyId)))
      .returning();

    await reverseJournalEntriesForSource(tx, "received_payment", id, actor.id, reason, companyId);

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: rp.branchId,
      action: "received_payment.voided",
      entityType: "sales",
      entityId: id,
      entityLabel: rp.paymentNumber,
      details: { reason },
      ipAddress,
    });
    return res;
  });
}

export async function listSalesReturns(db: AppDatabase, actor: RequestActor) {
  const headers = (await listBranchScoped(
    db,
    salesReturns,
    salesReturns.branchId,
    salesReturns.createdAt,
    actor
  )) as Array<typeof salesReturns.$inferSelect>;
  if (headers.length === 0) return [];

  const lines = await db
    .select()
    .from(salesReturnLines)
    .where(inArray(salesReturnLines.returnId, headers.map((h) => h.id)));
  const linesMap = groupByKey(lines, (l) => l.returnId);

  return headers.map((r) => ({
    ...r,
    subtotal: num(r.subtotal),
    taxTotal: num(r.taxTotal),
    totalAmount: num(r.totalAmount),
    appliedAmount: num(r.appliedAmount),
    returnDate: r.returnDate.toISOString(),
    createdAt: r.createdAt.toISOString(),
    lines: (linesMap.get(r.id) ?? []).map((l) => ({
      ...l,
      quantity: num(l.quantity),
      unitPrice: num(l.unitPrice),
      unitCostSnapshot: num(l.unitCostSnapshot),
      taxRate: num(l.taxRate),
      taxAmount: num(l.taxAmount),
      lineTotal: num(l.lineTotal),
    })),
  }));
}

export async function createSalesReturn(
  db: AppDatabase,
  actor: RequestActor,
  data: z.infer<typeof salesReturnSchema>,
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

    if (data.invoiceId) {
      const [inv] = await tx
        .select({ id: salesInvoices.id })
        .from(salesInvoices)
        .where(and(eq(salesInvoices.id, data.invoiceId), eq(salesInvoices.companyId, companyId)))
        .limit(1);
      if (!inv) throw new AppError(404, "Invoice not found", "NOT_FOUND");
    }

    let subtotal = 0;
    let taxTotal = 0;
    const computed = data.lines.map((l) => {
      const { taxable, taxAmount, lineTotal } = calculateLineAmounts(
        { quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate },
        4
      );
      subtotal += taxable;
      taxTotal += taxAmount;
      return { ...l, taxAmount, lineTotal };
    });

    const sorted = [...computed].sort((a, b) => a.productId.localeCompare(b.productId));
    const uniqueProdIds = Array.from(new Set(sorted.map((l) => l.productId)));
    const prodRows = await tx
      .select()
      .from(products)
      .where(and(eq(products.companyId, companyId), inArray(products.id, uniqueProdIds)));
    const prodById = new Map(prodRows.map((p) => [p.id, p]));
    for (const line of sorted) {
      if (!prodById.has(line.productId)) {
        throw new AppError(404, `Product ${line.productId} not found`, "NOT_FOUND");
      }
    }

    const prelocked = data.restockItems
      ? await lockBranchProductsBatch(
          tx,
          data.branchId,
          sorted.map((l) => ({ productId: l.productId, fallbackCost: num(prodById.get(l.productId)!.costPrice) })),
          companyId
        )
      : undefined;
    const glMap = await getGlAccountMap(tx, companyId);

    const returnNumber = await nextDocNumber(tx, "SRET", "SRTN-", null, companyId);
    const creditNoteNumber = await nextDocNumber(tx, "CN", "CN-", null, companyId);

    const [ret] = await tx
      .insert(salesReturns)
      .values({
        companyId,
        returnNumber,
        creditNoteNumber,
        customerId: data.customerId,
        branchId: data.branchId,
        invoiceId: data.invoiceId ?? null,
        status: "Open",
        returnDate: data.returnDate ? new Date(data.returnDate) : new Date(),
        reason: data.reason,
        restockItems: data.restockItems,
        subtotal: toNumeric(subtotal, 4),
        taxTotal: toNumeric(taxTotal, 4),
        totalAmount: toNumeric(subtotal + taxTotal, 4),
        appliedAmount: "0",
        notes: data.notes,
        createdBy: actor.id,
      })
      .returning();

    let totalRestockVal = 0;
    const lineCosts = sorted.map((l) => num(prodById.get(l.productId)!.costPrice));
    if (data.restockItems && sorted.length > 0) {
      const restockSpecs: StockChangeInput[] = sorted.map((line, i) => ({
        companyId,
        branchId: data.branchId,
        productId: line.productId,
        qtyDelta: line.quantity,
        fallbackCost: lineCosts[i]!,
        recomputeAvgCost: true,
        movementType: "sales_return",
        referenceType: "sales_return",
        referenceId: ret.id,
        referenceNumber: ret.returnNumber,
        notes: `Sales return ${ret.returnNumber} restocked`,
        actorId: actor.id,
      }));
      const movedList = await applyBranchStockMovementsBatch(tx, data.branchId, restockSpecs, {
        companyId,
        prelocked,
      });
      for (let i = 0; i < movedList.length; i++) {
        lineCosts[i] = movedList[i]!.movementCost;
        totalRestockVal += Math.abs(movedList[i]!.totalValueDelta);
      }
    }

    if (sorted.length > 0) {
      await tx.insert(salesReturnLines).values(
        sorted.map((line, i) => ({
          returnId: ret.id,
          productId: line.productId,
          quantity: toNumeric(line.quantity, 4),
          unitPrice: toNumeric(line.unitPrice, 4),
          unitCostSnapshot: toNumeric(lineCosts[i]!, 4),
          taxRate: toNumeric(line.taxRate, 4),
          taxAmount: toNumeric(line.taxAmount, 4),
          lineTotal: toNumeric(line.lineTotal, 4),
        }))
      );
    }

    await postMappedJournal(tx, {
      companyId,
      branchId: ret.branchId,
      entryDate: ret.returnDate,
      sourceType: "sales_return",
      sourceId: ret.id,
      referenceNumber: ret.creditNoteNumber,
      memo: `Sales return & credit note ${ret.creditNoteNumber}`,
      createdBy: actor.id,
      preloadedGlMap: glMap,
      skipBranchCheck: true,
      lines: [
        { mappingKey: "sales_revenue", debit: subtotal },
        { mappingKey: "output_vat", debit: taxTotal },
        { mappingKey: "accounts_receivable", credit: subtotal + taxTotal },
      ],
    });

    if (totalRestockVal > 0.0001) {
      await postMappedJournal(tx, {
        companyId,
        branchId: ret.branchId,
        entryDate: ret.returnDate,
        sourceType: "sales_return",
        sourceId: ret.id,
        referenceNumber: ret.returnNumber,
        memo: `Sales return restock ${ret.returnNumber}`,
        createdBy: actor.id,
        preloadedGlMap: glMap,
        skipBranchCheck: true,
        lines: [
          { mappingKey: "inventory_asset", debit: totalRestockVal },
          { mappingKey: "cogs", credit: totalRestockVal },
        ],
      });
    }

    const etaMeta = await applySalesReturnEInvoiceMetadata(tx, ret.id, companyId);

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: ret.branchId,
      action: "sales_return.created",
      entityType: "sales",
      entityId: ret.id,
      entityLabel: `${ret.returnNumber} (${ret.creditNoteNumber})`,
      ipAddress,
    });
    return {
      ...ret,
      etaDocumentUuid: etaMeta.etaDocumentUuid,
      eInvoiceStatus: etaMeta.eInvoiceStatus,
      eInvoicePayloadJson: etaMeta.eInvoicePayloadJson,
    };
  });
}

export async function applySalesReturnCredit(
  db: AppDatabase,
  actor: RequestActor,
  id: string,
  data: z.infer<typeof applyAmountSchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  await db.transaction(async (tx) => {
    const retRows = await tx.execute<{
      id: string;
      credit_note_number: string;
      customer_id: string;
      total_amount: string;
      applied_amount: string;
    }>(
      sql`SELECT id, credit_note_number, customer_id, total_amount, applied_amount FROM sales_returns WHERE id = ${id} AND company_id = ${companyId} FOR UPDATE`
    );
    const ret = retRows[0];
    if (!ret) throw new AppError(404, "Credit note not found", "NOT_FOUND");

    const creditRemaining = num(ret.total_amount) - num(ret.applied_amount);
    if (data.amount > creditRemaining + 0.0001) {
      throw new AppError(400, "Amount exceeds remaining credit note balance", "EXCEEDS_CREDIT");
    }

    const invRows = await tx.execute<{
      id: string;
      customer_id: string;
      total_amount: string;
      paid_amount: string;
      credit_applied_amount: string;
      retainer_applied_amount: string;
      status: string;
    }>(sql`
      SELECT id, customer_id, total_amount, paid_amount, credit_applied_amount, retainer_applied_amount, status
      FROM sales_invoices WHERE id = ${data.invoiceId} AND company_id = ${companyId} FOR UPDATE
    `);
    const inv = invRows[0];
    if (!inv) throw new AppError(404, "Target invoice not found", "NOT_FOUND");
    if (inv.customer_id !== ret.customer_id) {
      throw new AppError(400, "Credit note and invoice belong to different customers", "CUSTOMER_MISMATCH");
    }

    const settled = num(inv.paid_amount) + num(inv.credit_applied_amount) + num(inv.retainer_applied_amount);
    const invBalance = num(inv.total_amount) - settled;
    if (data.amount > invBalance + 0.0001) {
      throw new AppError(400, "Amount exceeds remaining invoice balance", "EXCEEDS_INVOICE_BALANCE");
    }

    const nextApplied = num(ret.applied_amount) + data.amount;
    const nextCreditOnInv = num(inv.credit_applied_amount) + data.amount;
    const nextInvStatus = settled + data.amount >= num(inv.total_amount) - 0.0001 ? "Paid" : "Partially Paid";

    await tx
      .update(salesReturns)
      .set({
        appliedAmount: toNumeric(nextApplied, 4),
        status: nextApplied >= num(ret.total_amount) - 0.0001 ? "Applied" : "Open",
      })
      .where(and(eq(salesReturns.id, id), eq(salesReturns.companyId, companyId)));

    await tx
      .update(salesInvoices)
      .set({
        creditAppliedAmount: toNumeric(nextCreditOnInv, 4),
        status: nextInvStatus,
        updatedAt: new Date(),
      })
      .where(and(eq(salesInvoices.id, inv.id), eq(salesInvoices.companyId, companyId)));

    await tx.insert(creditNoteApplications).values({
      returnId: id,
      invoiceId: inv.id,
      amount: toNumeric(data.amount, 4),
      createdBy: actor.id,
    });

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "credit_note.applied",
      entityType: "sales",
      entityId: id,
      entityLabel: ret.credit_note_number,
      details: { invoiceId: inv.id, amount: data.amount },
      ipAddress,
    });
  });
}

export async function listRetainerInvoices(db: AppDatabase, actor: RequestActor) {
  const companyId = actorCompanyId(actor);
  const scopeCond = buildBranchScopeCondition(retainerInvoices.branchId, actor, undefined, true);
  if (scopeCond === "EMPTY") return [];

  const companyCond = eq(retainerInvoices.companyId, companyId);
  const whereClause = scopeCond ? and(companyCond, scopeCond) : companyCond;

  const list = await db
    .select()
    .from(retainerInvoices)
    .where(whereClause)
    .orderBy(desc(retainerInvoices.createdAt));
  return list.map((r) => ({
    ...r,
    fxRate: num(r.fxRate),
    amount: num(r.amount),
    paidAmount: num(r.paidAmount),
    appliedAmount: num(r.appliedAmount),
    issueDate: r.issueDate.toISOString(),
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function createRetainerInvoice(
  db: AppDatabase,
  actor: RequestActor,
  data: z.infer<typeof retainerSchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  if (data.branchId) assertBranchAccess(actor, data.branchId);

  return db.transaction(async (tx) => {
    if (data.branchId) {
      await assertBranchInCompany(tx, data.branchId, companyId);
    }
    const [cust] = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.id, data.customerId), eq(customers.companyId, companyId)))
      .limit(1);
    if (!cust) throw new AppError(404, "Customer not found", "NOT_FOUND");

    const retainerNumber = await nextDocNumber(tx, "RET", "RET-", null, companyId);
    const paidAmount = data.status === "Paid" ? data.amount : 0;
    const [row] = await tx
      .insert(retainerInvoices)
      .values({
        companyId,
        retainerNumber,
        customerId: data.customerId,
        branchId: data.branchId ?? null,
        status: data.status,
        issueDate: data.issueDate ? new Date(data.issueDate) : new Date(),
        currency: data.currency,
        fxRate: toNumeric(data.fxRate, 6),
        amount: toNumeric(data.amount, 4),
        paidAmount: toNumeric(paidAmount, 4),
        appliedAmount: "0",
        notes: data.notes,
        createdBy: actor.id,
      })
      .returning();

    if (data.status === "Paid") {
      await postMappedJournal(tx, {
        companyId,
        branchId: row.branchId,
        entryDate: row.issueDate,
        sourceType: "retainer",
        sourceId: row.id,
        referenceNumber: row.retainerNumber,
        memo: `Customer retainer received ${row.retainerNumber}`,
        createdBy: actor.id,
        lines: [
          { mappingKey: "default_cash_bank", debit: data.amount, currency: data.currency, fxRate: data.fxRate },
          { mappingKey: "retainer_liability", credit: data.amount, currency: data.currency, fxRate: data.fxRate },
        ],
      });
    }

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: row.branchId,
      action: "retainer.created",
      entityType: "sales",
      entityId: row.id,
      entityLabel: row.retainerNumber,
      ipAddress,
    });
    return row;
  });
}

export async function sendRetainerInvoice(db: AppDatabase, actor: RequestActor, id: string, ipAddress?: string) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const [ret] = await tx
      .select()
      .from(retainerInvoices)
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)))
      .limit(1);
    if (!ret) throw new AppError(404, "Retainer not found", "NOT_FOUND");
    if (ret.status !== "Draft") throw new AppError(400, "Only Draft retainers can be sent", "INVALID_STATUS");
    const [res] = await tx
      .update(retainerInvoices)
      .set({ status: "Sent" })
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)))
      .returning();
    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: ret.branchId,
      action: "retainer.sent",
      entityType: "sales",
      entityId: id,
      entityLabel: ret.retainerNumber,
      ipAddress,
    });
    return res;
  });
}

export async function cancelRetainerInvoice(db: AppDatabase, actor: RequestActor, id: string, ipAddress?: string) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const [ret] = await tx
      .select()
      .from(retainerInvoices)
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)))
      .limit(1);
    if (!ret) throw new AppError(404, "Retainer not found", "NOT_FOUND");
    if (num(ret.paidAmount) > 0 || num(ret.appliedAmount) > 0) {
      throw new AppError(400, "Cannot cancel a paid or applied retainer invoice", "RETAINER_IN_USE");
    }
    const [res] = await tx
      .update(retainerInvoices)
      .set({ status: "Cancelled" })
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)))
      .returning();
    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: ret.branchId,
      action: "retainer.cancelled",
      entityType: "sales",
      entityId: id,
      entityLabel: ret.retainerNumber,
      ipAddress,
    });
    return res;
  });
}

export async function deleteRetainerInvoice(db: AppDatabase, actor: RequestActor, id: string, ipAddress?: string) {
  const companyId = actorCompanyId(actor);
  await db.transaction(async (tx) => {
    const [ret] = await tx
      .select()
      .from(retainerInvoices)
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)))
      .limit(1);
    if (!ret) throw new AppError(404, "Retainer not found", "NOT_FOUND");
    if (ret.status !== "Draft") {
      throw new AppError(400, "Only Draft retainer invoices can be deleted", "IMMUTABLE_DOCUMENT");
    }
    await tx.delete(retainerInvoices).where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)));
    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: ret.branchId,
      action: "retainer.deleted",
      entityType: "sales",
      entityId: id,
      entityLabel: ret.retainerNumber,
      ipAddress,
    });
  });
}

export async function recordRetainerPayment(db: AppDatabase, actor: RequestActor, id: string, ipAddress?: string) {
  const companyId = actorCompanyId(actor);
  return db.transaction(async (tx) => {
    const [ret] = await tx
      .select()
      .from(retainerInvoices)
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)))
      .limit(1);
    if (!ret) throw new AppError(404, "Retainer not found", "NOT_FOUND");
    const [res] = await tx
      .update(retainerInvoices)
      .set({ paidAmount: ret.amount, status: "Paid" })
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)))
      .returning();

    if (ret.status !== "Paid") {
      const amt = num(ret.amount);
      const fx = num(ret.fxRate) || 1;
      await postMappedJournal(tx, {
        companyId,
        branchId: ret.branchId,
        entryDate: new Date(),
        sourceType: "retainer",
        sourceId: id,
        referenceNumber: ret.retainerNumber,
        memo: `Retainer payment recorded ${ret.retainerNumber}`,
        createdBy: actor.id,
        lines: [
          { mappingKey: "default_cash_bank", debit: amt, currency: ret.currency, fxRate: fx },
          { mappingKey: "retainer_liability", credit: amt, currency: ret.currency, fxRate: fx },
        ],
      });
    }

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      branchId: ret.branchId,
      action: "retainer.paid",
      entityType: "sales",
      entityId: id,
      entityLabel: ret.retainerNumber,
      ipAddress,
    });
    return res;
  });
}

export async function applyRetainer(
  db: AppDatabase,
  actor: RequestActor,
  id: string,
  data: z.infer<typeof applyAmountSchema>,
  ipAddress?: string
) {
  const companyId = actorCompanyId(actor);
  await db.transaction(async (tx) => {
    const retRows = await tx.execute<{
      id: string;
      retainer_number: string;
      customer_id: string;
      paid_amount: string;
      applied_amount: string;
    }>(
      sql`SELECT id, retainer_number, customer_id, paid_amount, applied_amount FROM retainer_invoices WHERE id = ${id} AND company_id = ${companyId} FOR UPDATE`
    );
    const ret = retRows[0];
    if (!ret) throw new AppError(404, "Retainer not found", "NOT_FOUND");

    const available = num(ret.paid_amount) - num(ret.applied_amount);
    if (data.amount > available + 0.0001) {
      throw new AppError(400, "Amount exceeds available paid retainer balance", "EXCEEDS_RETAINER");
    }

    const invRows = await tx.execute<{
      id: string;
      customer_id: string;
      total_amount: string;
      paid_amount: string;
      credit_applied_amount: string;
      retainer_applied_amount: string;
    }>(sql`
      SELECT id, customer_id, total_amount, paid_amount, credit_applied_amount, retainer_applied_amount
      FROM sales_invoices WHERE id = ${data.invoiceId} AND company_id = ${companyId} FOR UPDATE
    `);
    const inv = invRows[0];
    if (!inv) throw new AppError(404, "Target invoice not found", "NOT_FOUND");
    if (inv.customer_id !== ret.customer_id) {
      throw new AppError(400, "Retainer and invoice belong to different customers", "CUSTOMER_MISMATCH");
    }

    const settled = num(inv.paid_amount) + num(inv.credit_applied_amount) + num(inv.retainer_applied_amount);
    const balance = num(inv.total_amount) - settled;
    if (data.amount > balance + 0.0001) {
      throw new AppError(400, "Amount exceeds invoice balance", "EXCEEDS_INVOICE_BALANCE");
    }

    const nextApplied = num(ret.applied_amount) + data.amount;
    const nextInvRetainer = num(inv.retainer_applied_amount) + data.amount;
    const nextInvStatus = settled + data.amount >= num(inv.total_amount) - 0.0001 ? "Paid" : "Partially Paid";

    await tx
      .update(retainerInvoices)
      .set({
        appliedAmount: toNumeric(nextApplied, 4),
        status: nextApplied >= num(ret.paid_amount) - 0.0001 ? "Applied" : "Partially Applied",
      })
      .where(and(eq(retainerInvoices.id, id), eq(retainerInvoices.companyId, companyId)));

    await tx
      .update(salesInvoices)
      .set({
        retainerAppliedAmount: toNumeric(nextInvRetainer, 4),
        status: nextInvStatus,
        updatedAt: new Date(),
      })
      .where(and(eq(salesInvoices.id, inv.id), eq(salesInvoices.companyId, companyId)));

    await tx.insert(retainerApplications).values({
      retainerId: id,
      invoiceId: inv.id,
      amount: toNumeric(data.amount, 4),
      createdBy: actor.id,
    });

    await postMappedJournal(tx, {
      companyId,
      sourceType: "retainer_application",
      sourceId: id,
      referenceNumber: ret.retainer_number,
      memo: `Applied retainer ${ret.retainer_number} to invoice`,
      createdBy: actor.id,
      lines: [
        { mappingKey: "retainer_liability", debit: data.amount },
        { mappingKey: "accounts_receivable", credit: data.amount },
      ],
    });

    await writeAuditLog(tx, {
      companyId,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      action: "retainer.applied",
      entityType: "sales",
      entityId: id,
      entityLabel: ret.retainer_number,
      details: { invoiceId: inv.id, amount: data.amount },
      ipAddress,
    });
  });
}
