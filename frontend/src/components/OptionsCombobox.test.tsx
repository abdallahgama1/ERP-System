import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CustomerCombobox } from "./sales/CustomerCombobox";
import { VendorCombobox } from "./purchases/VendorCombobox";
import type { Customer, Vendor } from "@/types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

const first100Customers: Customer[] = Array.from({ length: 100 }, (_, i) => ({
  id: `cust-${i + 1}`,
  displayName: `Alpha Customer ${String(i + 1).padStart(3, "0")}`,
  customerType: "business",
  currency: "USD",
  paymentTerms: "NET30",
  createdAt: "",
  updatedAt: "",
}));

const customer450: Customer = {
  id: "cust-450",
  displayName: "Zeta Customer 450",
  customerType: "business",
  currency: "USD",
  paymentTerms: "NET30",
  createdAt: "",
  updatedAt: "",
};

const first100Vendors: Vendor[] = Array.from({ length: 100 }, (_, i) => ({
  id: `vend-${i + 1}`,
  displayName: `Alpha Vendor ${String(i + 1).padStart(3, "0")}`,
  currency: "USD",
  paymentTerms: "NET30",
  payablesBalance: 0,
  createdAt: "",
  updatedAt: "",
}));

const vendor450: Vendor = {
  id: "vend-450",
  displayName: "Zeta Vendor 450",
  currency: "USD",
  paymentTerms: "NET30",
  payablesBalance: 0,
  createdAt: "",
  updatedAt: "",
};

describe("Options Comboboxes (Beyond First 100 + Keyboard Search)", () => {
  it("displays selected customer and vendor names even when IDs are outside the first 100 options", () => {
    render(
      <>
        <CustomerCombobox
          customers={first100Customers}
          value={customer450.id}
          selectedLabel={customer450.displayName}
          ariaLabel="Customer"
          onSelect={() => {}}
        />
        <VendorCombobox
          vendors={first100Vendors}
          value={vendor450.id}
          selectedLabel={vendor450.displayName}
          ariaLabel="Vendor"
          onSelect={() => {}}
        />
      </>
    );

    expect(screen.getByRole("combobox", { name: "Customer" })).toHaveTextContent("Zeta Customer 450");
    expect(screen.getByRole("combobox", { name: "Vendor" })).toHaveTextContent("Zeta Vendor 450");
  });

  it("supports server-backed search-as-you-type and keyboard ArrowDown/Up/Enter selection", async () => {
    const onSelect = vi.fn();
    const onSearchChange = vi.fn();

    function Harness() {
      const [query, setQuery] = useState("");
      const [val, setVal] = useState<string | null>(null);
      const list = query.includes("450") ? [customer450] : first100Customers;
      return (
        <CustomerCombobox
          customers={list}
          value={val}
          selectedLabel={val === customer450.id ? customer450.displayName : undefined}
          ariaLabel="Customer"
          onSearchChange={(q) => {
            setQuery(q);
            onSearchChange(q);
          }}
          onSelect={(c) => {
            setVal(c.id);
            onSelect(c);
          }}
        />
      );
    }

    render(<Harness />);

    const trigger = screen.getByRole("combobox", { name: "Customer" });
    fireEvent.click(trigger);

    const searchInput = await screen.findByPlaceholderText("salesOrders.searchCustomer");
    fireEvent.change(searchInput, { target: { value: "Zeta Customer 450" } });

    expect(onSearchChange).toHaveBeenCalledWith("Zeta Customer 450");
    const opt = await screen.findByRole("option", { name: /Zeta Customer 450/i });
    expect(opt).toBeVisible();

    fireEvent.keyDown(searchInput, { key: "ArrowDown" });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(customer450));
    expect(screen.getByRole("combobox", { name: "Customer" })).toHaveTextContent("Zeta Customer 450");
  });
});
