// Shared lazy chunk loaders and idempotent prefetch helpers so login/session
// bootstrapping warms AppLayout and route chunks in parallel with API fetches
// without adding bytes to cold unauthenticated /login paint.

export const loadAppLayout = () =>
  import("@/components/layout/AppLayout").then((m) => ({ default: m.AppLayout }));

export const loadSignup = () => import("@/pages/Signup");
export const loadResetPassword = () => import("@/pages/ResetPassword");
export const loadPosRegister = () => import("@/pages/pos/PosRegister");

export const loadDashboard = () => import("@/pages/Dashboard");
export const loadProducts = () => import("@/pages/Products");
export const loadBranches = () => import("@/pages/Branches");
export const loadVendors = () => import("@/pages/purchases/Vendors");
export const loadPurchaseOrders = () => import("@/pages/purchases/PurchaseOrders");
export const loadPurchaseOrderForm = () => import("@/pages/purchases/PurchaseOrderForm");
export const loadVendorBills = () => import("@/pages/purchases/VendorBills");
export const loadCustomers = () => import("@/pages/sales/Customers");
export const loadSalesOrders = () => import("@/pages/sales/SalesOrders");
export const loadSalesOrderForm = () => import("@/pages/sales/SalesOrderForm");
export const loadInvoices = () => import("@/pages/sales/Invoices");
export const loadJournalEntries = () => import("@/pages/accounting/JournalEntries");
export const loadExpenses = () => import("@/pages/expenses/Expenses");

const PUBLIC_AUTH_PATHS = new Set(["/login", "/signup", "/reset-password"]);

const EXACT_ROUTE_LOADERS: Record<string, () => Promise<unknown>> = {
  "/": loadDashboard,
  "/products": loadProducts,
  "/branches": loadBranches,
  "/purchases/vendors": loadVendors,
  "/purchases/orders": loadPurchaseOrders,
  "/purchases/orders/new": loadPurchaseOrderForm,
  "/purchases/bills": loadVendorBills,
  "/sales/customers": loadCustomers,
  "/sales/orders": loadSalesOrders,
  "/sales/orders/new": loadSalesOrderForm,
  "/sales/invoices": loadInvoices,
  "/accounting/journal-entries": loadJournalEntries,
  "/expenses": loadExpenses,
};

let shellPrefetched = false;
let authPrefetched = false;

export function prefetchBackOfficeShell(): void {
  if (typeof window === "undefined" || shellPrefetched) return;
  shellPrefetched = true;
  void loadAppLayout().catch(() => {
    shellPrefetched = false;
  });
}

export function prefetchAuthChunks(): void {
  if (typeof window === "undefined" || authPrefetched) return;
  authPrefetched = true;
  void Promise.all([loadSignup(), loadResetPassword()]).catch(() => {
    authPrefetched = false;
  });
}

export function prefetchRouteForPathname(pathname: string): void {
  if (typeof window === "undefined") return;
  if (PUBLIC_AUTH_PATHS.has(pathname)) return;
  if (pathname === "/pos" || pathname.startsWith("/pos/")) {
    void loadPosRegister().catch(() => {});
    return;
  }

  prefetchBackOfficeShell();

  const exactLoader = EXACT_ROUTE_LOADERS[pathname];
  if (exactLoader) {
    void exactLoader().catch(() => {});
    return;
  }

  if (pathname.startsWith("/sales/orders/")) {
    void loadSalesOrderForm().catch(() => {});
  } else if (pathname.startsWith("/purchases/orders/")) {
    void loadPurchaseOrderForm().catch(() => {});
  }
}

export function scheduleLoginIdlePrefetch(): () => void {
  if (typeof window === "undefined") return () => {};

  let idleId: number | null = null;
  let fallbackTimer: number | null = null;

  const timerId = window.setTimeout(() => {
    const run = () => {
      prefetchBackOfficeShell();
      prefetchAuthChunks();
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      idleId = win.requestIdleCallback(run, { timeout: 2000 });
    } else {
      fallbackTimer = window.setTimeout(run, 100);
    }
  }, 2500);

  return () => {
    window.clearTimeout(timerId);
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
    }
    const win = window as Window & {
      cancelIdleCallback?: (id: number) => void;
    };
    if (idleId !== null && typeof win.cancelIdleCallback === "function") {
      win.cancelIdleCallback(idleId);
    }
  };
}
