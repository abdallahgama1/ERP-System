import { roundCurrency } from "@erp/shared";
import { sql } from "drizzle-orm";
import { DEFAULT_COMPANY_ID } from "../../drizzle/schema.ts";
import type { DbOrTx } from "../auth/permissions.ts";
import { AppError, num } from "../db/helpers.ts";

export interface CustomerCreditSummary {
  customerId: string;
  customerName: string;
  creditLimit: number | null;
  openAr: number;
  unbilledConfirmedSo: number;
  unappliedCredits: number;
  currentExposure: number;
}

export async function getCustomerCreditSummary(
  tx: DbOrTx,
  customerId: string,
  options: { lock?: boolean; excludeSoId?: string | null; companyId?: string; skipExposureIfUnlimited?: boolean } = {}
): Promise<CustomerCreditSummary> {
  const lockClause = options.lock ? sql`FOR UPDATE` : sql``;
  const companyFilter = options.companyId ? sql`AND company_id = ${options.companyId}` : sql``;
  const custRows = await tx.execute<{
    id: string;
    company_id: string;
    name: string;
    credit_limit: string | null;
  }>(sql`
    SELECT id, company_id, name, credit_limit
    FROM customers
    WHERE id = ${customerId}
    ${companyFilter}
    ${lockClause}
  `);

  const cust = custRows[0];
  if (!cust) {
    throw new AppError(404, "Customer not found", "NOT_FOUND");
  }

  const companyId = options.companyId || cust.company_id || DEFAULT_COMPANY_ID;
  const creditLimit = cust.credit_limit === null ? null : num(cust.credit_limit);

  if (options.skipExposureIfUnlimited && creditLimit === null) {
    return {
      customerId: cust.id,
      customerName: cust.name,
      creditLimit: null,
      openAr: 0,
      unbilledConfirmedSo: 0,
      unappliedCredits: 0,
      currentExposure: 0,
    };
  }

  const excludeSoClause = options.excludeSoId ? sql`AND so.id <> ${options.excludeSoId}::uuid` : sql``;
  const [agg] = await tx.execute<{
    open_ar: string;
    unbilled_so: string;
    total_paid: string;
    total_allocated: string;
    open_credit_notes: string;
    unapplied_ret: string;
  }>(sql`
    SELECT
      (
        SELECT coalesce(sum(greatest(0, si.total_amount - si.paid_amount - si.credit_applied_amount - si.retainer_applied_amount)), 0)
        FROM sales_invoices si
        WHERE si.company_id = ${companyId}::uuid
          AND si.customer_id = ${customerId}::uuid
          AND si.status NOT IN ('Draft', 'Cancelled', 'Paid')
      ) AS open_ar,
      (
        SELECT coalesce(sum(so.total_amount), 0)
        FROM sales_orders so
        WHERE so.company_id = ${companyId}::uuid
          AND so.customer_id = ${customerId}::uuid
          ${excludeSoClause}
          AND so.status IN ('Confirmed', 'Partially Fulfilled')
          AND NOT EXISTS (
            SELECT 1 FROM sales_invoices si
            WHERE si.so_id = so.id
              AND si.company_id = ${companyId}::uuid
              AND si.status <> 'Cancelled'
          )
      ) AS unbilled_so,
      (
        SELECT coalesce(sum(rp.amount), 0)
        FROM received_payments rp
        WHERE rp.company_id = ${companyId}::uuid
          AND rp.customer_id = ${customerId}::uuid
          AND rp.status = 'Posted'
      ) AS total_paid,
      (
        SELECT coalesce(sum(rpa.amount), 0)
        FROM received_payment_allocations rpa
        INNER JOIN received_payments rp ON rp.id = rpa.payment_id
        WHERE rp.company_id = ${companyId}::uuid
          AND rp.customer_id = ${customerId}::uuid
          AND rp.status = 'Posted'
      ) AS total_allocated,
      (
        SELECT coalesce(sum(greatest(0, sr.total_amount - sr.applied_amount)), 0)
        FROM sales_returns sr
        WHERE sr.company_id = ${companyId}::uuid
          AND sr.customer_id = ${customerId}::uuid
          AND sr.status <> 'Cancelled'
      ) AS open_credit_notes,
      (
        SELECT coalesce(sum(greatest(0, ri.paid_amount - ri.applied_amount)), 0)
        FROM retainer_invoices ri
        WHERE ri.company_id = ${companyId}::uuid
          AND ri.customer_id = ${customerId}::uuid
          AND ri.status IN ('Paid', 'Partially Applied')
      ) AS unapplied_ret
  `);

  const openAr = roundCurrency(num(agg?.open_ar), 4);
  const unbilledConfirmedSo = roundCurrency(num(agg?.unbilled_so), 4);
  const unappliedPay = Math.max(0, roundCurrency(num(agg?.total_paid) - num(agg?.total_allocated), 4));
  const unappliedCredits = roundCurrency(
    unappliedPay + num(agg?.open_credit_notes) + num(agg?.unapplied_ret),
    4
  );
  const currentExposure = Math.max(0, roundCurrency(openAr + unbilledConfirmedSo - unappliedCredits, 4));

  return {
    customerId: cust.id,
    customerName: cust.name,
    creditLimit,
    openAr,
    unbilledConfirmedSo,
    unappliedCredits,
    currentExposure,
  };
}

/**
 * Acquires FOR UPDATE lock on the customer row and validates projected credit exposure
 * against credit_limit (NULL = unlimited, 0 = strict COD, >0 = capped).
 */
export async function assertCustomerCreditLimit(
  tx: DbOrTx,
  customerId: string,
  additionalAmount: number,
  excludeSoId?: string | null,
  companyId?: string
): Promise<CustomerCreditSummary> {
  const summary = await getCustomerCreditSummary(tx, customerId, {
    lock: true,
    excludeSoId,
    companyId,
    skipExposureIfUnlimited: true,
  });
  if (summary.creditLimit === null) {
    return summary;
  }

  const projectedExposure = roundCurrency(summary.currentExposure + Math.max(0, additionalAmount), 4);
  if (projectedExposure > summary.creditLimit + 0.01) {
    throw new AppError(
      400,
      `Credit limit exceeded for ${summary.customerName}: projected exposure ${projectedExposure.toFixed(2)} exceeds limit ${summary.creditLimit.toFixed(2)}`,
      "CREDIT_LIMIT_EXCEEDED",
      {
        customerId: summary.customerId,
        creditLimit: summary.creditLimit,
        currentExposure: summary.currentExposure,
        additionalAmount,
        projectedExposure,
      }
    );
  }

  return summary;
}
