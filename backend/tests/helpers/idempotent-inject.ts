import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

/**
 * Wraps `app.inject` in non-idempotency integration tests so every POST request
 * automatically carries a fresh `Idempotency-Key` header unless the test explicitly
 * sets one. Keeps `IDEMPOTENCY_REQUIRED=true` active across the entire test suite.
 */
export function attachDefaultIdempotencyKeyToInject(app: FastifyInstance): FastifyInstance {
  const origInject = app.inject.bind(app);
  app.inject = ((opts: unknown, cb?: unknown) => {
    if (opts && typeof opts === "object" && !Array.isArray(opts)) {
      const reqOpts = opts as { method?: string; headers?: Record<string, unknown> };
      if (String(reqOpts.method ?? "GET").toUpperCase() === "POST") {
        const headers = { ...(reqOpts.headers ?? {}) };
        const hasKey = Object.keys(headers).some((k) => k.toLowerCase() === "idempotency-key");
        if (!hasKey) {
          headers["idempotency-key"] = `test-${randomUUID()}`;
        }
        return (origInject as (o: unknown, c?: unknown) => unknown)({ ...reqOpts, headers }, cb);
      }
    }
    return (origInject as (o: unknown, c?: unknown) => unknown)(opts, cb);
  }) as typeof app.inject;
  return app;
}
