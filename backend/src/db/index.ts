import { AsyncLocalStorage } from "node:async_hooks";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../../drizzle/schema.ts";
import { env, resolvePostgresPoolConfig } from "../config.ts";
import { wrapPostgresClientForTiming } from "../observability/timing.ts";
import { AppError } from "./helpers.ts";

export type AppDatabase = ReturnType<typeof drizzle<typeof schema>>;
export type AppTransaction = Parameters<Parameters<AppDatabase["transaction"]>[0]>[0];

let sqlClient: ReturnType<typeof postgres> | null = null;
let dbInstance: AppDatabase | null = null;
const activeTxStorage = new AsyncLocalStorage<AppDatabase>();

if (env.DATABASE_URL) {
  const poolCfg = resolvePostgresPoolConfig(env.DATABASE_URL);
  sqlClient = postgres(env.DATABASE_URL, {
    max: poolCfg.max,
    idle_timeout: poolCfg.idle_timeout,
    connect_timeout: poolCfg.connect_timeout,
    prepare: poolCfg.prepare,
  });
  dbInstance = drizzle(wrapPostgresClientForTiming(sqlClient), { schema });
}

export function isDatabaseConfigured(): boolean {
  return Boolean(dbInstance && sqlClient);
}

/**
 * Always returns the root database pool (bypassing any active request-scoped transaction).
 * Used by infrastructure helpers (such as idempotency key claim/release) that must commit
 * independently of the route transaction.
 */
export function getBaseDb(): AppDatabase {
  if (!dbInstance) {
    throw new AppError(
      503,
      "Database is not configured. Set DATABASE_URL in .env and run npm run db:push.",
      "DATABASE_NOT_CONFIGURED"
    );
  }
  return dbInstance;
}

/**
 * Returns the active request-scoped transaction when executing inside `runWithActiveTx`,
 * or the root database instance otherwise. Nested `db.transaction()` calls automatically
 * become PostgreSQL SAVEPOINTs inside the enclosing transaction.
 */
export function getDb(): AppDatabase {
  return activeTxStorage.getStore() ?? getBaseDb();
}

export function runWithActiveTx<T>(tx: AppTransaction | AppDatabase, fn: () => Promise<T>): Promise<T> {
  return activeTxStorage.run(tx as unknown as AppDatabase, fn);
}

export async function checkDatabaseConnection(): Promise<{
  configured: boolean;
  connected: boolean;
  error?: string;
}> {
  if (!sqlClient) {
    return {
      configured: false,
      connected: false,
      error: "DATABASE_URL is missing in .env",
    };
  }
  try {
    await sqlClient`SELECT 1`;
    return { configured: true, connected: true };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      error: err instanceof Error ? err.message : "Database connection failed",
    };
  }
}

export async function closeDatabase(): Promise<void> {
  if (sqlClient) {
    await sqlClient.end({ timeout: 5 });
  }
}
