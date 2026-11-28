import { AsyncLocalStorage } from "node:async_hooks";
import { getPerfTimingConfig } from "../config.ts";
import { getRequestContext, rootLogger } from "../logging/logger.ts";

export interface IdempotencyTimingBreakdown {
  totalMs: number;
  lockWaitMs: number;
  lookupMs: number;
  insertInProgressMs: number;
  completionUpdateMs: number;
  outcome: "none" | "acquired" | "replay" | "recovered" | "wait_timeout";
}

export interface CapturedQuerySample {
  sql: string;
  durationMs: number;
}

export interface RequestTimingState {
  startMs: number;
  dbQueryCount: number;
  dbTimeMs: number;
  slowQueryCount: number;
  idempotency: IdempotencyTimingBreakdown;
  capturedQueries: CapturedQuerySample[] | null;
}

const requestTimingStorage = new AsyncLocalStorage<RequestTimingState>();

export function createRequestTimingState(): RequestTimingState {
  const captureQueries = process.env.PERF_CAPTURE_QUERIES === "true";
  return {
    startMs: performance.now(),
    dbQueryCount: 0,
    dbTimeMs: 0,
    slowQueryCount: 0,
    idempotency: {
      totalMs: 0,
      lockWaitMs: 0,
      lookupMs: 0,
      insertInProgressMs: 0,
      completionUpdateMs: 0,
      outcome: "none",
    },
    capturedQueries: captureQueries ? [] : null,
  };
}

export function runWithRequestTiming<T>(state: RequestTimingState, fn: () => T): T {
  return requestTimingStorage.run(state, fn);
}

export function getRequestTiming(): RequestTimingState | undefined {
  return requestTimingStorage.getStore();
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function compactSql(rawSql: string): string {
  const oneLine = rawSql.replace(/\s+/g, " ").trim();
  return oneLine.length > 500 ? `${oneLine.slice(0, 500)}...` : oneLine;
}

export function recordDbQueryTiming(rawSql: string, durationMs: number): void {
  const state = requestTimingStorage.getStore();
  if (state) {
    state.dbQueryCount += 1;
    state.dbTimeMs += durationMs;
    if (state.capturedQueries) {
      state.capturedQueries.push({ sql: compactSql(rawSql), durationMs: roundMs(durationMs) });
    }
  }

  const { slowQueryThresholdMs } = getPerfTimingConfig();
  if (slowQueryThresholdMs > 0 && durationMs >= slowQueryThresholdMs) {
    if (state) state.slowQueryCount += 1;
    const reqCtx = getRequestContext();
    rootLogger.warn(
      {
        reqId: reqCtx?.reqId ?? null,
        durationMs: roundMs(durationMs),
        thresholdMs: slowQueryThresholdMs,
        sql: compactSql(rawSql),
      },
      "db.slow_query"
    );
  }
}

export function addIdempotencyTiming(
  patch: Partial<Omit<IdempotencyTimingBreakdown, "outcome">> & {
    outcome?: IdempotencyTimingBreakdown["outcome"];
  }
): void {
  const state = requestTimingStorage.getStore();
  if (!state) return;
  if (patch.totalMs) state.idempotency.totalMs += patch.totalMs;
  if (patch.lockWaitMs) state.idempotency.lockWaitMs += patch.lockWaitMs;
  if (patch.lookupMs) state.idempotency.lookupMs += patch.lookupMs;
  if (patch.insertInProgressMs) state.idempotency.insertInProgressMs += patch.insertInProgressMs;
  if (patch.completionUpdateMs) state.idempotency.completionUpdateMs += patch.completionUpdateMs;
  if (patch.outcome) state.idempotency.outcome = patch.outcome;
}

export function summarizeRequestTiming(state: RequestTimingState, totalMs: number) {
  return {
    totalMs: roundMs(totalMs),
    dbQueryCount: state.dbQueryCount,
    dbTimeMs: roundMs(state.dbTimeMs),
    slowQueryCount: state.slowQueryCount,
    idempotency: {
      totalMs: roundMs(state.idempotency.totalMs),
      lockWaitMs: roundMs(state.idempotency.lockWaitMs),
      lookupMs: roundMs(state.idempotency.lookupMs),
      insertInProgressMs: roundMs(state.idempotency.insertInProgressMs),
      completionUpdateMs: roundMs(state.idempotency.completionUpdateMs),
      outcome: state.idempotency.outcome,
    },
  };
}

export function formatServerTimingHeader(state: RequestTimingState, totalMs: number): string {
  const parts: string[] = [
    `total;dur=${roundMs(totalMs)}`,
    `db;dur=${roundMs(state.dbTimeMs)};desc="queries=${state.dbQueryCount}"`,
  ];
  const idemp = state.idempotency;
  if (idemp.outcome !== "none" || idemp.totalMs > 0 || idemp.completionUpdateMs > 0) {
    parts.push(`idemp;dur=${roundMs(idemp.totalMs)};desc="${idemp.outcome}"`);
    parts.push(`idemp_lock;dur=${roundMs(idemp.lockWaitMs)}`);
    parts.push(`idemp_lookup;dur=${roundMs(idemp.lookupMs)}`);
    parts.push(`idemp_insert;dur=${roundMs(idemp.insertInProgressMs)}`);
    parts.push(`idemp_complete;dur=${roundMs(idemp.completionUpdateMs)}`);
  }
  return parts.join(", ");
}

function shouldInstrumentQueries(): boolean {
  if (requestTimingStorage.getStore()) return true;
  return getPerfTimingConfig().slowQueryThresholdMs > 0;
}

/**
 * Lightweight transparent Proxy around a `postgres-js` client / transaction / savepoint.
 * Captures exact duration and SQL text for every query executed via Drizzle (`unsafe`),
 * and recursively wraps nested `begin()` / `savepoint()` transaction clients.
 * No-op fast path when neither request timing nor slow-query logging is active.
 */
export function wrapPostgresClientForTiming<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);

      if (prop === "unsafe" && typeof value === "function") {
        return function wrappedUnsafe(query: string, params?: unknown[], opts?: unknown) {
          if (!shouldInstrumentQueries()) {
            return (value as (...args: unknown[]) => unknown).call(target, query, params, opts);
          }
          const startMs = performance.now();
          const pending = (value as (...args: unknown[]) => unknown).call(target, query, params, opts) as
            | (PromiseLike<unknown> & { then: PromiseLike<unknown>["then"] })
            | null
            | undefined;

          if (pending && typeof pending.then === "function") {
            let recorded = false;
            const finalize = () => {
              if (recorded) return;
              recorded = true;
              recordDbQueryTiming(String(query), performance.now() - startMs);
            };
            const origThen = pending.then.bind(pending);
            pending.then = ((onFulfilled?: ((v: unknown) => unknown) | null, onRejected?: ((e: unknown) => unknown) | null) =>
              origThen(
                (val: unknown) => {
                  finalize();
                  return onFulfilled ? onFulfilled(val) : val;
                },
                (err: unknown) => {
                  finalize();
                  if (onRejected) return onRejected(err);
                  throw err;
                }
              )) as typeof pending.then;
          }
          return pending;
        };
      }

      if ((prop === "begin" || prop === "savepoint") && typeof value === "function") {
        return function wrappedTx(...args: unknown[]) {
          const wrappedArgs = args.map((arg) =>
            typeof arg === "function"
              ? (txClient: object) => (arg as (c: object) => unknown)(wrapPostgresClientForTiming(txClient))
              : arg
          );
          return (value as (...a: unknown[]) => unknown).apply(target, wrappedArgs);
        };
      }

      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
