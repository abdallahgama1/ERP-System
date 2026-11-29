import { useState } from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, fireEvent, waitFor, screen, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useIdempotentAction, useIdempotentMutation } from "./useIdempotentSubmit";
import { ApiError, getActiveIdempotencyKey } from "@/lib/api-client";

interface RenderSnapshot {
  isPending: boolean;
  disabled: boolean;
  idempotencyKey: string;
}

/**
 * Simulated backend idempotency store matching `backend/src/middleware/idempotency.ts`:
 * - Caches 2xx and deterministic 4xx (400, 409) by key + payload.
 * - Returns 422 IDEMPOTENCY_KEY_REUSE_MISMATCH if a cached key is reused with a different payload.
 * - Does NOT cache 5xx, so reusing the same key on 500 retry succeeds cleanly.
 */
function createMockIdempotentServer(handlers: Array<(payload: { name: string }, key: string) => { status: number; code?: string }>) {
  const store = new Map<string, { payloadJson: string; status: number }>();
  const calls: Array<{ key: string; payload: { name: string }; status: number }> = [];
  let idx = 0;

  return {
    calls,
    post: async (payload: { name: string }) => {
      const key = getActiveIdempotencyKey();
      if (!key) throw new ApiError(400, { message: "Missing key", code: "IDEMPOTENCY_KEY_REQUIRED" });
      const payloadJson = JSON.stringify(payload);
      const existing = store.get(key);
      if (existing) {
        if (existing.payloadJson !== payloadJson) {
          calls.push({ key, payload, status: 422 });
          throw new ApiError(422, {
            message: "Idempotency-Key reused with different payload",
            code: "IDEMPOTENCY_KEY_REUSE_MISMATCH",
          });
        }
        calls.push({ key, payload, status: existing.status });
        if (existing.status >= 400) {
          throw new ApiError(existing.status, { message: "Replayed error", code: "REPLAYED_ERROR" });
        }
        return { ok: true, id: "created-1" };
      }

      const handler = handlers[idx++] ?? (() => ({ status: 201 }));
      const res: { status: number; code?: string } = handler(payload, key);
      calls.push({ key, payload, status: res.status });
      if (res.status < 500 && res.status !== 401 && res.status !== 403 && res.status !== 408 && res.status !== 429) {
        store.set(key, { payloadJson, status: res.status });
      }
      if (res.status >= 400) {
        throw new ApiError(res.status, { message: `HTTP ${res.status}`, code: res.code ?? "ERR" });
      }
      return { ok: true, id: `created-${idx}` };
    },
  };
}

describe("useIdempotentAction & useIdempotentMutation atomic key rotation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  for (const errorStatus of [400, 409] as const) {
    it(`useIdempotentAction: after ${errorStatus}, the VERY FIRST render with button enabled already carries a new key, and immediate payload edit + submit succeeds without 422`, async () => {
      const server = createMockIdempotentServer([
        () => ({ status: errorStatus, code: errorStatus === 409 ? "DUPLICATE_BRANCH_NAME" : "VALIDATION_ERROR" }),
        () => ({ status: 201 }),
      ]);
      const renders: RenderSnapshot[] = [];

      function TestForm() {
        const [name, setName] = useState("Branch A");
        const [lastOutcome, setLastOutcome] = useState<string>("idle");
        const action = useIdempotentAction(async () => {
          try {
            await server.post({ name });
            setLastOutcome("success");
          } catch (err) {
            setLastOutcome(`err:${err instanceof ApiError ? err.status : "unknown"}`);
            throw err;
          }
        });

        renders.push({
          isPending: action.isPending,
          disabled: action.isPending,
          idempotencyKey: action.idempotencyKey,
        });

        return (
          <div>
            <input
              aria-label="Branch Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              type="button"
              disabled={action.isPending}
              data-idempotency-key={action.idempotencyKey}
              onClick={() => {
                void action.run().catch(() => {});
              }}
            >
              Submit
            </button>
            <span data-testid="outcome">{lastOutcome}</span>
          </div>
        );
      }

      render(<TestForm />);
      const btn = screen.getByRole("button", { name: "Submit" });
      const initialKey = btn.getAttribute("data-idempotency-key")!;
      expect(initialKey).toBeTruthy();

      const preClickRenderCount = renders.length;
      fireEvent.click(btn);

      // Wait for first attempt to settle and button to re-enable
      await waitFor(() => {
        expect(screen.getByTestId("outcome").textContent).toBe(`err:${errorStatus}`);
        expect(btn).not.toBeDisabled();
      });

      // Inspect EVERY render that happened since click:
      // Once pending started, find the VERY FIRST render where button is enabled again (`disabled === false`).
      const postClickRenders = renders.slice(preClickRenderCount);
      const firstPendingIdx = postClickRenders.findIndex((r) => r.disabled);
      expect(firstPendingIdx).toBeGreaterThanOrEqual(0);
      const firstEnabledAfterError = postClickRenders.slice(firstPendingIdx + 1).find((r) => !r.disabled);
      expect(firstEnabledAfterError).toBeDefined();
      // Atomic guarantee: zero render where button is enabled with the old key!
      expect(firstEnabledAfterError!.idempotencyKey).not.toBe(initialKey);
      expect(
        postClickRenders
          .slice(firstPendingIdx + 1)
          .some((r) => !r.disabled && r.idempotencyKey === initialKey)
      ).toBe(false);

      // Immediately change payload and click submit without waiting
      fireEvent.change(screen.getByLabelText("Branch Name"), { target: { value: "Branch B" } });
      fireEvent.click(btn);

      await waitFor(() => {
        expect(screen.getByTestId("outcome").textContent).toBe("success");
      });

      expect(server.calls).toHaveLength(2);
      expect(server.calls[0].status).toBe(errorStatus);
      expect(server.calls[1].status).toBe(201);
      expect(server.calls[1].key).not.toBe(server.calls[0].key);
    });

    it(`useIdempotentMutation: after ${errorStatus}, the VERY FIRST render with button enabled already carries a new key, and immediate payload edit + submit succeeds without 422`, async () => {
      const server = createMockIdempotentServer([
        () => ({ status: errorStatus, code: errorStatus === 409 ? "DUPLICATE_NAME" : "VALIDATION_ERROR" }),
        () => ({ status: 201 }),
      ]);
      const renders: RenderSnapshot[] = [];
      const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
      });

      function TestMutationForm() {
        const [name, setName] = useState("Item A");
        const [lastOutcome, setLastOutcome] = useState<string>("idle");
        const mutation = useIdempotentMutation({
          mutationFn: (payload: { name: string }) => server.post(payload),
          onSuccess: () => setLastOutcome("success"),
          onError: (err) => setLastOutcome(`err:${err instanceof ApiError ? err.status : "unknown"}`),
        });

        renders.push({
          isPending: mutation.isPending,
          disabled: mutation.isPending,
          idempotencyKey: mutation.idempotencyKey,
        });

        return (
          <div>
            <input
              aria-label="Item Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              type="button"
              disabled={mutation.isPending}
              data-idempotency-key={mutation.idempotencyKey}
              onClick={() => mutation.mutate({ name })}
            >
              Save
            </button>
            <span data-testid="outcome">{lastOutcome}</span>
          </div>
        );
      }

      render(
        <QueryClientProvider client={queryClient}>
          <TestMutationForm />
        </QueryClientProvider>
      );

      const btn = screen.getByRole("button", { name: "Save" });
      const initialKey = btn.getAttribute("data-idempotency-key")!;
      const preClickRenderCount = renders.length;

      fireEvent.click(btn);

      await waitFor(() => {
        expect(screen.getByTestId("outcome").textContent).toBe(`err:${errorStatus}`);
        expect(btn).not.toBeDisabled();
      });

      const postClickRenders = renders.slice(preClickRenderCount);
      const firstPendingIdx = postClickRenders.findIndex((r) => r.disabled);
      expect(firstPendingIdx).toBeGreaterThanOrEqual(0);
      const firstEnabledAfterError = postClickRenders.slice(firstPendingIdx + 1).find((r) => !r.disabled);
      expect(firstEnabledAfterError).toBeDefined();
      expect(firstEnabledAfterError!.idempotencyKey).not.toBe(initialKey);
      expect(
        postClickRenders
          .slice(firstPendingIdx + 1)
          .some((r) => !r.disabled && r.idempotencyKey === initialKey)
      ).toBe(false);

      // Immediately mutate payload and resubmit without waiting
      fireEvent.change(screen.getByLabelText("Item Name"), { target: { value: "Item B" } });
      fireEvent.click(btn);

      await waitFor(() => {
        expect(screen.getByTestId("outcome").textContent).toBe("success");
      });

      expect(server.calls).toHaveLength(2);
      expect(server.calls[0].status).toBe(errorStatus);
      expect(server.calls[1].status).toBe(201);
      expect(server.calls[1].key).not.toBe(server.calls[0].key);
    });
  }

  it("keeps the EXACT same idempotencyKey across a 500 failure so retry deduplicates", async () => {
    const server = createMockIdempotentServer([
      () => ({ status: 500, code: "SERVER_ERROR" }),
      () => ({ status: 201 }),
    ]);

    function Test500() {
      const [status, setStatus] = useState("idle");
      const action = useIdempotentAction(async () => {
        try {
          await server.post({ name: "Retryable Branch" });
          setStatus("success");
        } catch (err) {
          setStatus(`err:${err instanceof ApiError ? err.status : "unknown"}`);
          throw err;
        }
      });

      return (
        <div>
          <button
            type="button"
            disabled={action.isPending}
            data-idempotency-key={action.idempotencyKey}
            onClick={() => {
              void action.run().catch(() => {});
            }}
          >
            Submit
          </button>
          <span data-testid="status">{status}</span>
        </div>
      );
    }

    render(<Test500 />);
    const btn = screen.getByRole("button", { name: "Submit" });
    const firstKey = btn.getAttribute("data-idempotency-key")!;

    await act(async () => {
      fireEvent.click(btn);
    });

    await waitFor(() => {
      expect(screen.getByTestId("status").textContent).toBe("err:500");
      expect(btn).not.toBeDisabled();
    });

    expect(btn.getAttribute("data-idempotency-key")).toBe(firstKey);

    await act(async () => {
      fireEvent.click(btn);
    });

    await waitFor(() => {
      expect(screen.getByTestId("status").textContent).toBe("success");
    });

    expect(server.calls).toHaveLength(2);
    expect(server.calls[1].key).toBe(server.calls[0].key);
  });
});
