import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronsUpDown, Search, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { Customer } from "@/types";

interface CustomerComboboxProps {
  customers: Customer[];
  value: string | null;
  selectedLabel?: string;
  ariaLabel?: string;
  onSelect: (customer: Customer) => void;
  onSearchChange?: (query: string) => void;
  isLoading?: boolean;
  disabled?: boolean;
}

export const CustomerCombobox = ({
  customers,
  value,
  selectedLabel,
  ariaLabel,
  onSelect,
  onSearchChange,
  isLoading = false,
  disabled = false,
}: CustomerComboboxProps) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const selected = customers.find((c) => c.id === value);
  const displayLabel = selected?.displayName ?? (value ? selectedLabel : undefined);

  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? customers.filter(
        (c) =>
          c.displayName.toLowerCase().includes(q) ||
          (c.taxNumber?.toLowerCase().includes(q) ?? false)
      )
    : customers;

  useEffect(() => {
    if (open) {
      setActiveIndex(filtered.length > 0 ? 0 : -1);
      const timer = window.setTimeout(() => searchInputRef.current?.focus(), 0);
      return () => window.clearTimeout(timer);
    } else {
      setActiveIndex(-1);
    }
  }, [open, filtered.length]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen && searchQuery) {
      setSearchQuery("");
      onSearchChange?.("");
    }
  };

  const commitSelection = (customer: Customer) => {
    onSelect(customer);
    setOpen(false);
    setSearchQuery("");
    onSearchChange?.("");
  };

  const handleSearchInputChange = (nextValue: string) => {
    setSearchQuery(nextValue);
    setActiveIndex(0);
    onSearchChange?.(nextValue);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev < filtered.length - 1 ? prev + 1 : 0));
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev > 0 ? prev - 1 : filtered.length - 1));
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = filtered[activeIndex >= 0 ? activeIndex : 0];
      if (chosen) {
        commitSelection(chosen);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleOpenChange(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel ?? t("salesOrders.customer", "Customer")}
          className="w-full justify-between"
          disabled={disabled}
        >
          {displayLabel ? (
            <span className="truncate">{displayLabel}</span>
          ) : (
            <span className="text-muted-foreground">{t("salesOrders.selectCustomer")}</span>
          )}
          <ChevronsUpDown className="ms-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[300px] p-0 z-[60]" align="start">
        <div className="border-b p-2">
          <div className="relative">
            <Search className="absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => handleSearchInputChange(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={t("salesOrders.searchCustomer")}
              aria-label={t("salesOrders.searchCustomer")}
              className="ps-9"
            />
          </div>
        </div>
        <div role="listbox" className="max-h-[200px] overflow-y-auto p-1">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 text-center">
              <Users className="h-8 w-8 text-muted-foreground" />
              <p className="mt-2 text-sm text-muted-foreground">
                {isLoading
                  ? t("common.loading", "Loading...")
                  : customers.length === 0 && !q
                    ? t("salesOrders.noCustomersAvailable")
                    : t("salesOrders.noCustomerResults")}
              </p>
            </div>
          ) : (
            filtered.map((c, index) => (
              <div
                key={c.id}
                role="option"
                aria-selected={value === c.id}
                data-highlighted={index === activeIndex ? "true" : "false"}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded-sm px-3 py-2 text-sm hover:bg-accent",
                  (value === c.id || index === activeIndex) && "bg-accent"
                )}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => commitSelection(c)}
              >
                <Check className={cn("h-4 w-4 shrink-0", value === c.id ? "opacity-100" : "opacity-0")} />
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate">{c.displayName}</p>
                  {c.taxNumber && <p className="text-xs text-muted-foreground truncate">{c.taxNumber}</p>}
                </div>
              </div>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
};
