import { useCallback, useEffect, useRef, useState } from "react";
import type * as React from "react";
import { useMutation, type UseMutationOptions, type UseMutationResult } from "@tanstack/react-query";
import {
  ApiError,
  generateIdempotencyKey,
  runWithIdempotencyKey,
} from "@/lib/api-client";

export const DEFAULT_SLOW_THRESHOLD_MS = 3000;

export interface IdempotentActionOptions {
  /** Milliseconds before `isSlow` turns true to show a "Still working..." hint. Default 3000ms. */
  slowThresholdMs?: number;
}

export interface IdempotentActionResult<TArgs extends unknown[], TResult> {
  /** Execute the guarded async action. Synchronously ignores re-entrant calls while in flight. */
  run: (...args: TArgs) => Promise<TResult | undefined>;
  /** Convenience form submit handler (`onSubmit={action.handleSubmit}`). Prevents default and ignores repeated Enter/click. */
  handleSubmit: (e?: React.FormEvent) => Promise<TResult | undefined>;
  /** True while the action is executing. */
  isPending: boolean;
  /** True once the action has been pending for >= slowThresholdMs (default 3s). */
  isSlow: boolean;
  /**
   * Current idempotency key bound to this rendered state.
   * Atomically rotated in the same state update as `isPending: false` after success or deterministic 4xx errors,
   * so there is never a render where the submit button is enabled with a stale cached key.
   */
  idempotencyKey: string;
  /** Current idempotency key for the active user intent (reused on retry, rotated after success or reset). */
  getIdempotencyKey: () => string;
  /** Rotate the idempotency key (call when closing/resetting a form dialog). */
  resetKey: () => void;
  /** Wraps a dialog `setOpen` callback so closing is ignored while pending. */
  guardOpenChange: (onOpenChange: (open: boolean) => void) => (open: boolean) => void;
}

/**
 * Matches server-side `isCacheableIdempotencyStatus()` in `backend/src/middleware/idempotency.ts`:
 * - Server CACHES 2xx/3xx and deterministic 4xx (400, 404, 409 domain conflict, 422, etc.), so reusing
 *   the same key with an edited payload returns 422 IDEMPOTENCY_KEY_REUSE_MISMATCH -> MUST rotate.
 * - Server DOES NOT CACHE 5xx, 401, 403, 408, 429, 409 IDEMPOTENCY_IN_PROGRESS, or network aborts ->
 *   KEEP the same key so retrying safely deduplicates.
 */
function shouldRotateKeyOnError(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.status >= 500 || err.status === 401 || err.status === 403 || err.status === 408 || err.status === 429) {
      return false;
    }
    if (err.code === "IDEMPOTENCY_IN_PROGRESS") return false;
    return err.status >= 400 && err.status < 500;
  }
  return false;
}

function shouldRotateKeyOnResult(result: unknown): boolean {
  const maybeResult = result as { ok?: boolean; status?: number; code?: string } | null | undefined;
  if (maybeResult && typeof maybeResult === "object" && maybeResult.ok === false) {
    const status = maybeResult.status;
    if (
      typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      status !== 401 &&
      status !== 403 &&
      status !== 408 &&
      status !== 429 &&
      maybeResult.code !== "IDEMPOTENCY_IN_PROGRESS"
    ) {
      return true;
    }
    return false;
  }
  // Succeeded -> rotate key for the next distinct user action
  return true;
}

interface AtomicActionState {
  isPending: boolean;
  isSlow: boolean;
  idempotencyKey: string;
}

/**
 * Shared frontend duplicate-submission guard for any async form submit or action button.
 *
 * Guarantees:
 * 1. Synchronous `useRef` lock blocks same-tick double-clicks and repeated Enter/F9 presses.
 * 2. Generates ONE UUID `Idempotency-Key` per user action intent, propagates it automatically to
 *    `apiRequest` via `runWithIdempotencyKey`, reuses it on retry after transient/5xx failures,
 *    and rotates it atomically in the exact same React state update as `isPending: false` after
 *    success or deterministic 4xx errors (zero render window with button enabled + old key).
 * 3. Exposes `isPending` immediately and `isSlow` after 3 seconds for "Still working..." UX.
 */
export function useIdempotentAction<TArgs extends unknown[], TResult = unknown>(
  actionFn: (...args: TArgs) => Promise<TResult>,
  options: IdempotentActionOptions = {}
): IdempotentActionResult<TArgs, TResult> {
  const slowThresholdMs = options.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS;
  const inFlightRef = useRef(false);
  const initialKeyRef = useRef<string | null>(null);
  if (!initialKeyRef.current) {
    initialKeyRef.current = generateIdempotencyKey();
  }
  const keyRef = useRef<string>(initialKeyRef.current);
  const slowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const actionRef = useRef(actionFn);
  actionRef.current = actionFn;

  const [state, setState] = useState<AtomicActionState>(() => ({
    isPending: false,
    isSlow: false,
    idempotencyKey: keyRef.current,
  }));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (slowTimerRef.current) {
        clearTimeout(slowTimerRef.current);
        slowTimerRef.current = null;
      }
    };
  }, []);

  const getIdempotencyKey = useCallback(() => keyRef.current, []);

  const resetKey = useCallback(() => {
    const freshKey = generateIdempotencyKey();
    keyRef.current = freshKey;
    if (mountedRef.current) {
      setState((prev) => ({ ...prev, idempotencyKey: freshKey }));
    }
  }, []);

  const run = useCallback(
    async (...args: TArgs): Promise<TResult | undefined> => {
      if (inFlightRef.current) {
        return undefined;
      }
      inFlightRef.current = true;
      const key = keyRef.current;
      setState({ isPending: true, isSlow: false, idempotencyKey: key });

      if (slowTimerRef.current) clearTimeout(slowTimerRef.current);
      slowTimerRef.current = setTimeout(() => {
        if (mountedRef.current && inFlightRef.current) {
          setState((prev) => (prev.isPending ? { ...prev, isSlow: true } : prev));
        }
      }, slowThresholdMs);

      let shouldRotate = false;
      try {
        const result = await runWithIdempotencyKey(key, () => actionRef.current(...args));
        shouldRotate = shouldRotateKeyOnResult(result);
        return result;
      } catch (err) {
        shouldRotate = shouldRotateKeyOnError(err);
        throw err;
      } finally {
        if (slowTimerRef.current) {
          clearTimeout(slowTimerRef.current);
          slowTimerRef.current = null;
        }
        const nextKey = shouldRotate ? generateIdempotencyKey() : key;
        keyRef.current = nextKey;
        inFlightRef.current = false;
        if (mountedRef.current) {
          // Single atomic state update: `isPending: false` (button enabled) and rotated `idempotencyKey`
          // ALWAYS land in the exact same React render.
          setState({
            isPending: false,
            isSlow: false,
            idempotencyKey: nextKey,
          });
        }
      }
    },
    [slowThresholdMs]
  );

  const handleSubmit = useCallback(
    async (e?: React.FormEvent): Promise<TResult | undefined> => {
      if (e) {
        e.preventDefault();
      }
      if (inFlightRef.current) {
        return undefined;
      }
      return run(...([] as unknown as TArgs));
    },
    [run]
  );

  const guardOpenChange = useCallback(
    (onOpenChange: (open: boolean) => void) =>
      (open: boolean) => {
        if (!open && inFlightRef.current) {
          return;
        }
        if (!open) {
          resetKey();
        }
        onOpenChange(open);
      },
    [resetKey]
  );

  return {
    run,
    handleSubmit,
    isPending: state.isPending,
    isSlow: state.isSlow,
    idempotencyKey: state.idempotencyKey,
    getIdempotencyKey,
    resetKey,
    guardOpenChange,
  };
}

/**
 * Guarded per-item / per-action lock map for inline table action buttons
 * (e.g. Send, Void, Approve, Reject, Dispatch, Receive, Cancel).
 */
export function useActionLocks(slowThresholdMs = DEFAULT_SLOW_THRESHOLD_MS) {
  const activeSetRef = useRef<Set<string>>(new Set());
  const keysMapRef = useRef<Map<string, string>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const mountedRef = useRef(true);

  const [lockState, setLockState] = useState<{
    pendingKeys: Record<string, boolean>;
    slowKeys: Record<string, boolean>;
    idempotencyKeys: Record<string, string>;
  }>({
    pendingKeys: {},
    slowKeys: {},
    idempotencyKeys: {},
  });

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const runLocked = useCallback(
    async <TResult,>(lockId: string, fn: (idempotencyKey: string) => Promise<TResult>): Promise<TResult | undefined> => {
      if (activeSetRef.current.has(lockId)) {
        return undefined;
      }
      activeSetRef.current.add(lockId);

      let key = keysMapRef.current.get(lockId);
      if (!key) {
        key = generateIdempotencyKey();
        keysMapRef.current.set(lockId, key);
      }

      setLockState((prev) => ({
        pendingKeys: { ...prev.pendingKeys, [lockId]: true },
        slowKeys: prev.slowKeys,
        idempotencyKeys: { ...prev.idempotencyKeys, [lockId]: key! },
      }));

      const timer = setTimeout(() => {
        if (mountedRef.current && activeSetRef.current.has(lockId)) {
          setLockState((prev) =>
            prev.pendingKeys[lockId]
              ? { ...prev, slowKeys: { ...prev.slowKeys, [lockId]: true } }
              : prev
          );
        }
      }, slowThresholdMs);
      timersRef.current.set(lockId, timer);

      let shouldRotate = false;
      try {
        const result = await runWithIdempotencyKey(key, () => fn(key));
        shouldRotate = shouldRotateKeyOnResult(result);
        return result;
      } catch (err) {
        shouldRotate = shouldRotateKeyOnError(err);
        throw err;
      } finally {
        const activeTimer = timersRef.current.get(lockId);
        if (activeTimer) {
          clearTimeout(activeTimer);
          timersRef.current.delete(lockId);
        }
        const nextKey = shouldRotate ? generateIdempotencyKey() : key;
        keysMapRef.current.set(lockId, nextKey);
        activeSetRef.current.delete(lockId);
        if (mountedRef.current) {
          setLockState((prev) => {
            const nextPending = { ...prev.pendingKeys };
            delete nextPending[lockId];
            const nextSlow = { ...prev.slowKeys };
            delete nextSlow[lockId];
            return {
              pendingKeys: nextPending,
              slowKeys: nextSlow,
              idempotencyKeys: { ...prev.idempotencyKeys, [lockId]: nextKey },
            };
          });
        }
      }
    },
    [slowThresholdMs]
  );

  const isPending = useCallback(
    (lockId?: string) => {
      if (!lockId) return Object.keys(lockState.pendingKeys).length > 0;
      return Boolean(lockState.pendingKeys[lockId]);
    },
    [lockState.pendingKeys]
  );

  const isSlow = useCallback(
    (lockId?: string) => {
      if (!lockId) return Object.keys(lockState.slowKeys).length > 0;
      return Boolean(lockState.slowKeys[lockId]);
    },
    [lockState.slowKeys]
  );

  return {
    runLocked,
    isPending,
    isSlow,
    hasAnyPending: Object.keys(lockState.pendingKeys).length > 0,
  };
}

/**
 * TanStack Query `useMutation` wrapper adding synchronous double-submit protection,
 * intent-scoped `Idempotency-Key` propagation on BOTH `mutate` and `mutateAsync`,
 * atomic key rotation on the same render that re-enables the button after 4xx/success,
 * and 3-second slow-network feedback.
 */
export function useIdempotentMutation<TData = unknown, TError = Error, TVariables = void, TContext = unknown>(
  options: UseMutationOptions<TData, TError, TVariables, TContext> & IdempotentActionOptions
): Omit<UseMutationResult<TData, TError, TVariables, TContext>, "isPending"> & {
  isPending: boolean;
  run: (variables: TVariables) => Promise<TData | undefined>;
  isSlow: boolean;
  idempotencyKey: string;
  getIdempotencyKey: () => string;
  resetKey: () => void;
  guardOpenChange: (onOpenChange: (open: boolean) => void) => (open: boolean) => void;
} {
  const { slowThresholdMs = DEFAULT_SLOW_THRESHOLD_MS, mutationFn, ...restOptions } = options;
  const inFlightRef = useRef(false);
  const inFlightPromiseRef = useRef<Promise<TData> | null>(null);
  const initialKeyRef = useRef<string | null>(null);
  if (!initialKeyRef.current) {
    initialKeyRef.current = generateIdempotencyKey();
  }
  const keyRef = useRef<string>(initialKeyRef.current);
  const nextKeyAfterFlightRef = useRef<string>(initialKeyRef.current);
  const slowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const [state, setState] = useState<AtomicActionState>(() => ({
    isPending: false,
    isSlow: false,
    idempotencyKey: keyRef.current,
  }));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (slowTimerRef.current) {
        clearTimeout(slowTimerRef.current);
        slowTimerRef.current = null;
      }
    };
  }, []);

  const getIdempotencyKey = useCallback(() => keyRef.current, []);

  const resetKey = useCallback(() => {
    const freshKey = generateIdempotencyKey();
    keyRef.current = freshKey;
    nextKeyAfterFlightRef.current = freshKey;
    if (mountedRef.current) {
      setState((prev) => ({ ...prev, idempotencyKey: freshKey }));
    }
  }, []);

  const wrappedMutationFn = mutationFn
    ? async (variables: TVariables): Promise<TData> => {
        const key = keyRef.current;
        let shouldRotate = false;
        try {
          const result = await runWithIdempotencyKey(key, () => mutationFn(variables));
          shouldRotate = shouldRotateKeyOnResult(result);
          return result;
        } catch (err) {
          shouldRotate = shouldRotateKeyOnError(err);
          throw err;
        } finally {
          const nextKey = shouldRotate ? generateIdempotencyKey() : key;
          keyRef.current = nextKey;
          nextKeyAfterFlightRef.current = nextKey;
        }
      }
    : undefined;

  const mutation = useMutation({
    ...restOptions,
    ...(wrappedMutationFn ? { mutationFn: wrappedMutationFn } : {}),
  });

  const startPendingWindow = useCallback(() => {
    inFlightRef.current = true;
    const key = keyRef.current;
    nextKeyAfterFlightRef.current = key;
    setState({ isPending: true, isSlow: false, idempotencyKey: key });
    if (slowTimerRef.current) clearTimeout(slowTimerRef.current);
    slowTimerRef.current = setTimeout(() => {
      if (mountedRef.current && inFlightRef.current) {
        setState((prev) => (prev.isPending ? { ...prev, isSlow: true } : prev));
      }
    }, slowThresholdMs);
  }, [slowThresholdMs]);

  const stopPendingWindow = useCallback(() => {
    if (slowTimerRef.current) {
      clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
    }
    const nextKey = nextKeyAfterFlightRef.current;
    keyRef.current = nextKey;
    inFlightRef.current = false;
    inFlightPromiseRef.current = null;
    if (mountedRef.current) {
      // Single atomic update: `isPending: false` and rotated `idempotencyKey` commit together.
      // Because `isPending` returned by this hook is `mutation.isPending || state.isPending`,
      // the button remains disabled until BOTH TanStack Query AND this atomic update settle.
      setState({
        isPending: false,
        isSlow: false,
        idempotencyKey: nextKey,
      });
    }
  }, []);

  const guardedMutateAsync: typeof mutation.mutateAsync = useCallback(
    (variables, mutateOptions) => {
      if (inFlightRef.current && inFlightPromiseRef.current) {
        return inFlightPromiseRef.current;
      }
      startPendingWindow();
      const promise = mutation.mutateAsync(variables, mutateOptions).finally(stopPendingWindow);
      inFlightPromiseRef.current = promise;
      return promise;
    },
    [mutation, startPendingWindow, stopPendingWindow]
  );

  const guardedMutate: typeof mutation.mutate = useCallback(
    (variables, mutateOptions) => {
      if (inFlightRef.current) return;
      startPendingWindow();
      const origSettled = mutateOptions?.onSettled;
      mutation.mutate(variables, {
        ...mutateOptions,
        onSettled: (...args) => {
          stopPendingWindow();
          origSettled?.(...args);
        },
      });
    },
    [mutation, startPendingWindow, stopPendingWindow]
  );

  const run = useCallback(
    async (variables: TVariables): Promise<TData | undefined> => {
      if (inFlightRef.current) return undefined;
      return guardedMutateAsync(variables);
    },
    [guardedMutateAsync]
  );

  const guardOpenChange = useCallback(
    (onOpenChange: (open: boolean) => void) =>
      (open: boolean) => {
        if (!open && inFlightRef.current) return;
        if (!open) resetKey();
        onOpenChange(open);
      },
    [resetKey]
  );

  return {
    ...mutation,
    mutate: guardedMutate,
    mutateAsync: guardedMutateAsync,
    isPending: mutation.isPending || state.isPending,
    isSlow: state.isSlow,
    idempotencyKey: state.idempotencyKey,
    getIdempotencyKey,
    run,
    resetKey,
    guardOpenChange,
  };
}
