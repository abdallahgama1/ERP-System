import { and, desc, eq, gte, ne, sql } from "drizzle-orm";
import {
  expenseClaims,
  paymentsMade,
  receivedPayments,
  salesInvoices,
} from "../../drizzle/schema.ts";
import type { DbOrTx } from "../auth/permissions.ts";
import { AppError, num } from "../db/helpers.ts";

export const POSSIBLE_DUPLICATE_WINDOW_MINUTES = 5;
const POSSIBLE_DUPLICATE_WINDOW_MS = POSSIBLE_DUPLICATE_WINDOW_MINUTES * 60 * 1000;

export type PossibleDuplicateEntityType =
  | "sales_invoice"
  | "received_payment"
  | "payment_made"
  | "expense_claim";

export interface PossibleDuplicateDetails {
  canOverride: true;
  entityType: PossibleDuplicateEntityType;
  existingId: string;
  existingNumber: string;
  amount: number;
  date: string;
  createdAt: string;
  windowMinutes: number;
  messageEn: string;
  messageAr: string;
}

function utcDateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function throwPossibleDuplicate(params: {
  entityType: PossibleDuplicateEntityType;
  labelEn: string;
  labelAr: string;
  existingId: string;
  existingNumber: string;
  amount: number;
  date: string;
  createdAt: Date;
}): never {
  const formattedAmt = Number(params.amount.toFixed(2));
  const messageEn = `A matching ${params.labelEn} (${params.existingNumber}) for ${formattedAmt} on ${params.date} was already recorded within the last ${POSSIBLE_DUPLICATE_WINDOW_MINUTES} minutes. Confirm if this is intentionally a second transaction.`;
  const messageAr = `يوجد ${params.labelAr} مطابق (${params.existingNumber}) بنفس المبلغ (${formattedAmt}) والتاريخ (${params.date}) تم تسجيله خلال آخر ${POSSIBLE_DUPLICATE_WINDOW_MINUTES} دقائق. يرجى التأكيد إذا كانت هذه عملية جديدة مقصودة.`;

  const details: PossibleDuplicateDetails = {
    canOverride: true,
    entityType: params.entityType,
    existingId: params.existingId,
    existingNumber: params.existingNumber,
    amount: formattedAmt,
    date: params.date,
    createdAt: params.createdAt.toISOString(),
    windowMinutes: POSSIBLE_DUPLICATE_WINDOW_MINUTES,
    messageEn,
    messageAr,
  };

  throw new AppError(409, messageEn, "POSSIBLE_DUPLICATE", details);
}

export async function assertNoDuplicateSalesInvoice(
  tx: DbOrTx,
  params: {
    companyId: string;
    customerId: string;
    amount: number;
    invoiceDate: Date;
    confirmDuplicate?: boolean;
  }
): Promise<void> {
  if (params.confirmDuplicate) return;
  const cutoff = new Date(Date.now() - POSSIBLE_DUPLICATE_WINDOW_MS);
  const targetDate = utcDateKey(params.invoiceDate);

  const [match] = await tx
    .select({
      id: salesInvoices.id,
      invoiceNumber: salesInvoices.invoiceNumber,
      totalAmount: salesInvoices.totalAmount,
      invoiceDate: salesInvoices.invoiceDate,
      createdAt: salesInvoices.createdAt,
    })
    .from(salesInvoices)
    .where(
      and(
        eq(salesInvoices.companyId, params.companyId),
        eq(salesInvoices.customerId, params.customerId),
        ne(salesInvoices.status, "Cancelled"),
        ne(salesInvoices.source, "opening_balance"),
        gte(salesInvoices.createdAt, cutoff),
        sql`ABS(${salesInvoices.totalAmount}::numeric - ${params.amount}::numeric) <= 0.01`,
        sql`TO_CHAR(${salesInvoices.invoiceDate} AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${targetDate}`
      )
    )
    .orderBy(desc(salesInvoices.createdAt))
    .limit(1);

  if (match) {
    throwPossibleDuplicate({
      entityType: "sales_invoice",
      labelEn: "sales invoice",
      labelAr: "فاتورة مبيعات",
      existingId: match.id,
      existingNumber: match.invoiceNumber,
      amount: num(match.totalAmount),
      date: utcDateKey(match.invoiceDate),
      createdAt: match.createdAt,
    });
  }
}

export async function assertNoDuplicateReceivedPayment(
  tx: DbOrTx,
  params: {
    companyId: string;
    customerId: string;
    amount: number;
    paymentDate: Date;
    confirmDuplicate?: boolean;
  }
): Promise<void> {
  if (params.confirmDuplicate) return;
  const cutoff = new Date(Date.now() - POSSIBLE_DUPLICATE_WINDOW_MS);
  const targetDate = utcDateKey(params.paymentDate);

  const [match] = await tx
    .select({
      id: receivedPayments.id,
      paymentNumber: receivedPayments.paymentNumber,
      amount: receivedPayments.amount,
      paymentDate: receivedPayments.paymentDate,
      createdAt: receivedPayments.createdAt,
    })
    .from(receivedPayments)
    .where(
      and(
        eq(receivedPayments.companyId, params.companyId),
        eq(receivedPayments.customerId, params.customerId),
        ne(receivedPayments.status, "Voided"),
        gte(receivedPayments.createdAt, cutoff),
        sql`ABS(${receivedPayments.amount}::numeric - ${params.amount}::numeric) <= 0.01`,
        sql`TO_CHAR(${receivedPayments.paymentDate} AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${targetDate}`
      )
    )
    .orderBy(desc(receivedPayments.createdAt))
    .limit(1);

  if (match) {
    throwPossibleDuplicate({
      entityType: "received_payment",
      labelEn: "received payment",
      labelAr: "تحصيل عميل",
      existingId: match.id,
      existingNumber: match.paymentNumber,
      amount: num(match.amount),
      date: utcDateKey(match.paymentDate),
      createdAt: match.createdAt,
    });
  }
}

export async function assertNoDuplicatePaymentMade(
  tx: DbOrTx,
  params: {
    companyId: string;
    vendorId: string;
    amount: number;
    paymentDate: Date;
    confirmDuplicate?: boolean;
  }
): Promise<void> {
  if (params.confirmDuplicate) return;
  const cutoff = new Date(Date.now() - POSSIBLE_DUPLICATE_WINDOW_MS);
  const targetDate = utcDateKey(params.paymentDate);

  const [match] = await tx
    .select({
      id: paymentsMade.id,
      paymentNumber: paymentsMade.paymentNumber,
      amount: paymentsMade.amount,
      paymentDate: paymentsMade.paymentDate,
      createdAt: paymentsMade.createdAt,
    })
    .from(paymentsMade)
    .where(
      and(
        eq(paymentsMade.companyId, params.companyId),
        eq(paymentsMade.vendorId, params.vendorId),
        ne(paymentsMade.status, "Voided"),
        gte(paymentsMade.createdAt, cutoff),
        sql`ABS(${paymentsMade.amount}::numeric - ${params.amount}::numeric) <= 0.01`,
        sql`TO_CHAR(${paymentsMade.paymentDate} AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${targetDate}`
      )
    )
    .orderBy(desc(paymentsMade.createdAt))
    .limit(1);

  if (match) {
    throwPossibleDuplicate({
      entityType: "payment_made",
      labelEn: "vendor payment",
      labelAr: "سداد مورد",
      existingId: match.id,
      existingNumber: match.paymentNumber,
      amount: num(match.amount),
      date: utcDateKey(match.paymentDate),
      createdAt: match.createdAt,
    });
  }
}

export async function assertNoDuplicateExpenseClaim(
  tx: DbOrTx,
  params: {
    companyId: string;
    payeeName: string;
    submittedBy: string;
    amount: number;
    claimDate: Date;
    confirmDuplicate?: boolean;
  }
): Promise<void> {
  if (params.confirmDuplicate) return;
  const cutoff = new Date(Date.now() - POSSIBLE_DUPLICATE_WINDOW_MS);
  const targetDate = utcDateKey(params.claimDate);
  const normalizedPayee = params.payeeName.trim().toLowerCase();

  const [match] = await tx
    .select({
      id: expenseClaims.id,
      claimNumber: expenseClaims.claimNumber,
      totalAmount: expenseClaims.totalAmount,
      claimDate: expenseClaims.claimDate,
      createdAt: expenseClaims.createdAt,
    })
    .from(expenseClaims)
    .where(
      and(
        eq(expenseClaims.companyId, params.companyId),
        ne(expenseClaims.status, "rejected"),
        gte(expenseClaims.createdAt, cutoff),
        sql`ABS(${expenseClaims.totalAmount}::numeric - ${params.amount}::numeric) <= 0.01`,
        sql`TO_CHAR(${expenseClaims.claimDate} AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ${targetDate}`,
        normalizedPayee
          ? sql`lower(btrim(${expenseClaims.payeeName})) = ${normalizedPayee}`
          : eq(expenseClaims.submittedBy, params.submittedBy)
      )
    )
    .orderBy(desc(expenseClaims.createdAt))
    .limit(1);

  if (match) {
    throwPossibleDuplicate({
      entityType: "expense_claim",
      labelEn: "expense claim",
      labelAr: "مصروف",
      existingId: match.id,
      existingNumber: match.claimNumber,
      amount: num(match.totalAmount),
      date: utcDateKey(match.claimDate),
      createdAt: match.createdAt,
    });
  }
}
