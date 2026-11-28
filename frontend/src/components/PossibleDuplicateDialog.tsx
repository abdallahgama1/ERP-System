import { AlertTriangle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ApiError } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SubmitButton } from "@/components/ui/submit-button";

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

export interface PossibleDuplicateDialogProps {
  warning: PossibleDuplicateWarning | null;
  pending?: boolean;
  isSlow?: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<unknown>;
}

/**
 * Shared EN/AR confirmation modal shown when the backend rejects a financial write
 * with `409 POSSIBLE_DUPLICATE` (matching counterparty, amount, and date within 5 minutes).
 * Confirming re-submits the form with `confirmDuplicate: true` and a fresh Idempotency-Key.
 */
export function PossibleDuplicateDialog({
  warning,
  pending = false,
  isSlow = false,
  onCancel,
  onConfirm,
}: PossibleDuplicateDialogProps) {
  const { t } = useTranslation();

  return (
    <Dialog
      open={Boolean(warning)}
      onOpenChange={(open) => {
        if (!open && !pending) onCancel();
      }}
    >
      <DialogContent className="max-w-md" locked={pending} data-testid="possible-duplicate-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-amber-600 dark:text-amber-400">
            <AlertTriangle className="h-5 w-5 shrink-0" />
            {t("common.possibleDuplicateTitle", "Possible Duplicate Transaction")}
          </DialogTitle>
          <DialogDescription className="pt-1 text-foreground/90">
            {warning?.message}
          </DialogDescription>
        </DialogHeader>

        {warning && (warning.existingNumber || warning.amount !== undefined || warning.date) && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm space-y-1">
            {warning.existingNumber && (
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t("common.existingDocument", "Existing Document")}</span>
                <span className="font-mono font-semibold">{warning.existingNumber}</span>
              </div>
            )}
            {warning.amount !== undefined && (
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t("common.amount", "Amount")}</span>
                <span className="font-mono font-semibold">{warning.amount}</span>
              </div>
            )}
            {warning.date && (
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t("common.date", "Date")}</span>
                <span className="font-mono">{warning.date}</span>
              </div>
            )}
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
            {t("common.cancel", "Cancel")}
          </Button>
          <SubmitButton
            type="button"
            pending={pending}
            isSlow={isSlow}
            onClick={() => void onConfirm()}
            data-testid="confirm-possible-duplicate-btn"
          >
            {t("common.possibleDuplicateAction", "Record Anyway")}
          </SubmitButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
