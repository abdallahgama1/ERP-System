import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotificationBell } from "./NotificationBell";

const apiRequestMock = vi.fn();
const stateRef = {
  setUnread: null as null | ((val: number | ((prev: number) => number)) => void),
};

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    apiRequest: (...args: unknown[]) => apiRequestMock(...args),
  };
});

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => {
    const [unreadNotificationsCount, setUnreadNotificationsCount] = useState(0);
    stateRef.setUnread = setUnreadNotificationsCount;
    return {
      user: { id: "u-1", name: "Admin", email: "admin@test.local", role: "admin" },
      unreadNotificationsCount,
      setUnreadNotificationsCount,
      refreshUnreadNotificationsCount: async () => {
        const res = (await apiRequestMock("/api/notifications/unread-count")) as { unreadCount: number };
        setUnreadNotificationsCount(res.unreadCount);
      },
    };
  },
}));

describe("NotificationBell live unread updates & lazy menu fetch", () => {
  afterEach(() => {
    vi.clearAllMocks();
    stateRef.setUnread = null;
  });

  it("updates unread count badge live via SSE while menu is closed, then loads list on open", async () => {
    apiRequestMock.mockImplementation((url: string) => {
      if (url === "/api/notifications/unread-count") {
        return Promise.resolve({ unreadCount: 2 });
      }
      if (url.startsWith("/api/notifications?limit=20")) {
        return Promise.resolve({
          notifications: [
            {
              id: "n-1",
              type: "overdue_invoice",
              title: "Overdue Invoice INV-0001",
              message: "Past due by 5 days",
              branchId: null,
              entityType: "sales_invoice",
              entityId: "inv-1",
              createdAt: "2026-12-01T10:00:00.000Z",
              readAt: null,
            },
          ],
        });
      }
      return Promise.resolve({});
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <NotificationBell />
        </MemoryRouter>
      </QueryClientProvider>
    );

    // Closed mount: zero /api/notifications* calls, no badge yet
    expect(apiRequestMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("notification-unread-badge")).toBeNull();

    // New notification announced via SSE while menu is STILL closed
    act(() => {
      window.dispatchEvent(new CustomEvent("erp:server-event", { detail: { type: "notifications_updated" } }));
    });

    await waitFor(() => {
      expect(screen.getByTestId("notification-unread-badge")).toHaveTextContent("2");
    });
    // Full notifications list still NOT fetched yet!
    expect(apiRequestMock.mock.calls.some((c) => String(c[0]).startsWith("/api/notifications?limit="))).toBe(false);

    // Trigger dropdown open via keyboard Enter (Radix DropdownMenu handles Enter cleanly in jsdom)
    const trigger = screen.getByRole("button", { name: "Notifications" });
    fireEvent.keyDown(trigger, { key: "Enter" });

    await waitFor(() => {
      expect(apiRequestMock.mock.calls.some((c) => String(c[0]).startsWith("/api/notifications?limit=20"))).toBe(true);
    });
    expect(await screen.findByText("Overdue Invoice INV-0001")).toBeInTheDocument();
  });
});
