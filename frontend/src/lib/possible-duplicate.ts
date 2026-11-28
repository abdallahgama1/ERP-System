import { ApiError } from "@/lib/api-client";

export interface PossibleDuplicateWarning {
  entityType?: string;
  existingId?: string;
  existingNumber?: string;
  amount?: number;
  date?: string;
  windowMinutes?: number;
  message: string;
}

export function extractPossibleDuplicateWarning(err: unknown): PossibleDuplicateWarning | null {
  if (!(err instanceof ApiError) || err.status !== 409 || err.code !== "POSSIBLE_DUPLICATE") {
    return null;
  }
  const details = (err.details ?? {}) as {
    entityType?: string;
    existingId?: string;
    existingNumber?: string;
    amount?: number;
    date?: string;
    windowMinutes?: number;
  };
  return {
    entityType: details.entityType,
    existingId: details.existingId,
    existingNumber: details.existingNumber,
    amount: details.amount,
    date: details.date,
    windowMinutes: details.windowMinutes,
    message: err.message,
  };
}
