import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { BranchProvider, useBranch, useBranchSettled } from "./BranchContext";

const mockApiRequest = vi.fn();

vi.mock("@/lib/api-client", () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
  buildApiUrl: (p: string) => p,
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: {
      id: "user-1",
      name: "Test Admin",
      email: "admin@test.local",
      role: "admin",
      branchScopeMode: "all",
      branchIds: [],
      defaultBranchId: null,
      activeCompanyId: "00000000-0000-4000-8000-000000000001",
    },
    activeCompanyId: "00000000-0000-4000-8000-000000000001",
    refreshUser: vi.fn(),
  }),
}));

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function GatedListConsumer({ onFetch }: { onFetch: (branchId: string) => void }) {
  const { activeBranchId, isSettled, branchError, retryBranches } = useBranch();
  const settledHook = useBranchSettled();

  const listQuery = useQuery({
    queryKey: ["test-list", activeBranchId],
    enabled: settledHook,
    queryFn: async () => {
      onFetch(activeBranchId);
      return { items: [`item-for-${activeBranchId}`] };
    },
  });

  if (!isSettled) {
    return <div data-testid="state">waiting-for-branches</div>;
  }

  return (
    <div>
      <div data-testid="state">settled</div>
      <div data-testid="active-branch">{activeBranchId}</div>
      {branchError && (
        <div role="alert" data-testid="branch-error">
          {branchError.message}
          <button type="button" onClick={() => void retryBranches()}>
            Retry
          </button>
        </div>
      )}
      <div data-testid="list-status">{listQuery.isLoading ? "loading" : listQuery.data?.items.join(",")}</div>
    </div>
  );
}

describe("BranchContext settled gate & failure path", () => {
  beforeEach(() => {
    mockApiRequest.mockReset();
  });

  it("holds gated list queries while /api/branches is slow and fires ONCE with resolved saved branch", async () => {
    const branchesDef = makeDeferred<{ branches: Array<{ id: string; code: string; name: string; branchType: string; location: string; isDefault: boolean; isActive: boolean }> }>();
    const prefsDef = makeDeferred<{ preferences: { activeBranchId: string | null } }>();

    mockApiRequest.mockImplementation((url: string) => {
      if (url === "/api/branches") return branchesDef.promise;
      if (url === "/api/settings/preferences") return prefsDef.promise;
      return Promise.resolve({});
    });

    const fetchedBranches: string[] = [];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <BranchProvider>
          <GatedListConsumer onFetch={(b) => fetchedBranches.push(b)} />
        </BranchProvider>
      </QueryClientProvider>
    );

    // While slow branch & preference calls are pending, list query must NOT fire
    expect(screen.getByTestId("state").textContent).toBe("waiting-for-branches");
    expect(fetchedBranches).toEqual([]);

    // Resolve branches + saved preference pointing to branch-b
    branchesDef.resolve({
      branches: [
        { id: "branch-a", code: "BR-A", name: "HQ", branchType: "hq_warehouse", location: "Cairo", isDefault: true, isActive: true },
        { id: "branch-b", code: "BR-B", name: "Retail", branchType: "retail", location: "Alex", isDefault: false, isActive: true },
      ],
    });
    prefsDef.resolve({ preferences: { activeBranchId: "branch-b" } });

    await waitFor(() => {
      expect(screen.getByTestId("state").textContent).toBe("settled");
      expect(screen.getByTestId("active-branch").textContent).toBe("branch-b");
      expect(screen.getByTestId("list-status").textContent).toBe("item-for-branch-b");
    });

    // Zero duplicate fetch with "all" before branch-b settled!
    expect(fetchedBranches).toEqual(["branch-b"]);
  });

  it("settles cleanly with error banner & fallback scope when /api/branches fails instead of loading forever, and recovers on Retry", async () => {
    let branchAttempt = 0;
    mockApiRequest.mockImplementation((url: string) => {
      if (url === "/api/branches") {
        branchAttempt++;
        if (branchAttempt === 1) {
          return Promise.reject(new Error("Branches service unavailable (503)"));
        }
        return Promise.resolve({
          branches: [
            { id: "branch-hq", code: "HQ-01", name: "HQ", branchType: "hq_warehouse", location: "Cairo", isDefault: true, isActive: true },
          ],
        });
      }
      if (url === "/api/settings/preferences") {
        return Promise.resolve({ preferences: { activeBranchId: "branch-hq" } });
      }
      return Promise.resolve({});
    });

    const fetchedBranches: string[] = [];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <BranchProvider>
          <GatedListConsumer onFetch={(b) => fetchedBranches.push(b)} />
        </BranchProvider>
      </QueryClientProvider>
    );

    // Must settle and show error + fallback scope ("all") rather than hanging on waiting-for-branches!
    await waitFor(() => {
      expect(screen.getByTestId("state").textContent).toBe("settled");
      expect(screen.getByTestId("branch-error").textContent).toContain("Branches service unavailable (503)");
      expect(screen.getByTestId("active-branch").textContent).toBe("all");
      expect(screen.getByTestId("list-status").textContent).toBe("item-for-all");
    });

    // Click Retry -> recovers to branch-hq and clears error alert
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.queryByTestId("branch-error")).toBeNull();
      expect(screen.getByTestId("active-branch").textContent).toBe("branch-hq");
    });
  });
});
