import Fastify, { LogController, type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import { ATTACHMENT_MAX_BYTES } from "@erp/shared";
import type { DestinationStream } from "pino";
import { env } from "./config.ts";
import { AppError } from "./db/helpers.ts";
import { mapPgUniqueViolationToAppError } from "./db/unique-errors.ts";
import { buildPinoOptions, requestContext, sanitizeRequestId } from "./logging/logger.ts";
import { attachAuthHook, smokeMonitorReadOnlyHook } from "./middleware/auth.ts";
import { csrfProtectionHook } from "./middleware/csrf.ts";
import { registerIdempotencyHooks } from "./middleware/idempotency.ts";
import {
  metricsRoutes,
  observeHttpRequest,
  recordAuthEvent,
  recordDbError,
  type AuthMetricEvent,
} from "./observability/metrics.ts";
import { captureBackendException } from "./observability/sentry.ts";
import {
  createRequestTimingState,
  formatServerTimingHeader,
  runWithRequestTiming,
  summarizeRequestTiming,
  type RequestTimingState,
} from "./observability/timing.ts";
import { getPerfTimingConfig } from "./config.ts";

declare module "fastify" {
  interface FastifyRequest {
    perfTiming?: RequestTimingState;
  }
}
import { accountingRoutes } from "./routes/accounting.ts";
import { adminRoutes } from "./routes/admin.ts";
import { approvalRoutes } from "./routes/approvals.ts";
import { attachmentRoutes } from "./routes/attachments.ts";
import { auditRoutes } from "./routes/audit.ts";
import { authRoutes } from "./routes/auth.ts";
import { branchRoutes } from "./routes/branches.ts";
import { companiesRoutes } from "./routes/companies.ts";
import { einvoicingRoutes } from "./routes/einvoicing.ts";
import { eventRoutes } from "./routes/events.ts";
import { expensesRoutes } from "./routes/expenses.ts";
import { exportRoutes } from "./routes/exports.ts";
import { fixedAssetsRoutes } from "./routes/fixed-assets.ts";
import { importRoutes } from "./routes/imports.ts";
import { inventoryRoutes } from "./routes/inventory.ts";
import { manufacturingRoutes } from "./routes/manufacturing.ts";
import { notificationRoutes } from "./routes/notifications.ts";
import { posRoutes } from "./routes/pos.ts";
import { printTemplatesRoutes } from "./routes/print-templates.ts";
import { purchaseRoutes } from "./routes/purchases.ts";
import { salesRoutes } from "./routes/sales.ts";
import { savedViewsRoutes } from "./routes/saved-views.ts";
import { searchRoutes } from "./routes/search.ts";
import { sessionRoutes } from "./routes/sessions.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { taxonomyRoutes } from "./routes/taxonomy.ts";
import { trackingRoutes } from "./routes/tracking.ts";
import { treasuryRoutes } from "./routes/treasury.ts";

function resolveAuthMetricEvent(routeUrl: string | undefined): AuthMetricEvent | null {
  switch (routeUrl) {
    case "/api/auth/signup":
      return "signup";
    case "/api/auth/login":
      return "login";
    case "/api/auth/logout":
      return "logout";
    case "/api/auth/change-password":
      return "change_password";
    case "/api/auth/forgot-password":
      return "forgot_password";
    case "/api/auth/reset-password":
      return "reset_password";
    default:
      return null;
  }
}

export interface BuildAppOptions {
  logger?: boolean;
  loggerStream?: DestinationStream;
  logLevel?: string;
  enableRateLimit?: boolean;
  corsOrigin?: string;
}

export function parseCorsAllowList(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const normalized = part.trim().replace(/\/+$/, "");
    if (!normalized || normalized === "*") continue;
    seen.add(normalized);
  }
  return Array.from(seen);
}

/**
 * Builds and configures the Fastify ERP application instance cleanly without binding a port.
 * Reusable across server runtime and Vitest `app.inject()` integration tests.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const loggerConfig =
    options.logger === false && !options.loggerStream
      ? false
      : buildPinoOptions({
          level: options.logLevel ?? (env.NODE_ENV === "production" ? env.LOG_LEVEL : "debug"),
          stream: options.loggerStream,
        });

  const app = Fastify({
    trustProxy: env.TRUST_PROXY,
    genReqId: (req) => sanitizeRequestId(req.headers["x-request-id"]),
    requestIdHeader: "x-request-id",
    logController: new LogController({
      requestIdLogLabel: "reqId",
      disableRequestLogging: true,
    }),
    logger: loggerConfig,
  });

  app.addHook("onRequest", (req, _reply, done) => {
    if (getPerfTimingConfig().enabled) {
      const timing = createRequestTimingState();
      req.perfTiming = timing;
      requestContext.run({ reqId: req.id }, () => runWithRequestTiming(timing, () => done()));
      return;
    }
    requestContext.run({ reqId: req.id }, () => done());
  });

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("x-request-id", req.id);
    if (!reply.getHeader("permissions-policy")) {
      reply.header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    }
    const reqPath = req.url.split("?")[0] ?? "";
    if (reqPath.startsWith("/api/auth/") && !reply.getHeader("cache-control")) {
      reply.header("cache-control", "no-store");
    }
    if (req.perfTiming) {
      const totalMs = performance.now() - req.perfTiming.startMs;
      reply.header("server-timing", formatServerTimingHeader(req.perfTiming, totalMs));
    }
    return payload;
  });

  app.addHook("onResponse", async (req, reply) => {
    const durationMs = Math.round(reply.elapsedTime * 100) / 100;
    const path = req.url.split("?")[0] ?? req.url;
    const normalizedRoute = req.routeOptions?.url ?? (req.is404 ? "__unmatched__" : "__unknown__");

    observeHttpRequest({
      method: req.method,
      route: normalizedRoute,
      statusCode: reply.statusCode,
      durationSeconds: reply.elapsedTime / 1000,
    });

    if (req.routeOptions?.url?.startsWith("/api/auth/")) {
      const authEvent = resolveAuthMetricEvent(req.routeOptions.url);
      if (authEvent) {
        recordAuthEvent(authEvent, reply.statusCode < 400 ? "success" : "failure");
      }
    }

    const perfSummary = req.perfTiming
      ? summarizeRequestTiming(req.perfTiming, performance.now() - req.perfTiming.startMs)
      : null;

    const logFields = {
      method: req.method,
      route: normalizedRoute,
      statusCode: reply.statusCode,
      durationMs,
      userId: req.authUser?.id ?? null,
      ...(perfSummary
        ? {
            dbQueryCount: perfSummary.dbQueryCount,
            dbTimeMs: perfSummary.dbTimeMs,
            slowQueryCount: perfSummary.slowQueryCount,
            idempotencyTiming: perfSummary.idempotency,
          }
        : {}),
    };
    const isObservabilityProbe =
      path === "/health" ||
      path === "/ready" ||
      path === "/api/health" ||
      path === "/api/health/live" ||
      path === "/api/health/ready" ||
      path === "/api/metrics" ||
      (path === "/api/status" && reply.statusCode < 400);

    if (isObservabilityProbe) {
      req.log.debug(logFields, "http.health");
    } else if (reply.statusCode >= 500) {
      req.log.error(logFields, "http.request");
    } else if (reply.statusCode >= 400) {
      req.log.warn(logFields, "http.request");
    } else {
      req.log.info(logFields, "http.request");
    }
  });

  const effectiveNodeEnv = process.env.NODE_ENV ?? env.NODE_ENV;
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    frameguard: { action: "deny" },
    noSniff: true,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    crossOriginResourcePolicy: { policy: "same-site" },
    hsts: effectiveNodeEnv === "production" ? { maxAge: 31536000, includeSubDomains: true } : false,
  });

  const rateLimitActive =
    options.enableRateLimit ?? (env.NODE_ENV !== "test" && !env.DISABLE_RATE_LIMIT);

  if (rateLimitActive) {
    await app.register(rateLimit, {
      global: true,
      max: 300,
      timeWindow: "1 minute",
      allowList: (req) => {
        const path = req.url.split("?")[0] ?? "";
        return (
          path === "/health" ||
          path === "/ready" ||
          path === "/api/health" ||
          path === "/api/health/live" ||
          path === "/api/health/ready" ||
          path === "/api/metrics" ||
          path.startsWith("/api/events")
        );
      },
    });
  }

  const allowedOrigins = parseCorsAllowList(
    options.corsOrigin ?? process.env.CORS_ORIGIN ?? env.CORS_ORIGIN
  );

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      const normalizedOrigin = origin.trim().replace(/\/+$/, "");
      if (allowedOrigins.includes(normalizedOrigin)) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    credentials: true,
  });

  await app.register(cookie, {
    secret: env.AUTH_COOKIE_SECRET,
  });

  await app.register(multipart, {
    limits: {
      fileSize: ATTACHMENT_MAX_BYTES,
      files: 1,
      fields: 10,
    },
  });

  app.addHook("onRequest", csrfProtectionHook);
  app.addHook("preHandler", attachAuthHook);
  app.addHook("preHandler", smokeMonitorReadOnlyHook);
  registerIdempotencyHooks(app);

  app.setErrorHandler((err, req, reply) => {
    const normalizedRoute = req.routeOptions?.url ?? (req.is404 ? "__unmatched__" : "__unknown__");

    const mappedUnique = err instanceof AppError ? null : mapPgUniqueViolationToAppError(err);
    const effectiveErr = mappedUnique ?? err;

    if (effectiveErr instanceof AppError) {
      const logPayload = {
        code: effectiveErr.code,
        statusCode: effectiveErr.statusCode,
        userId: req.authUser?.id ?? null,
        err: effectiveErr,
      };
      if (effectiveErr.statusCode >= 500) {
        req.log.error(logPayload, "app.error");
        recordDbError("unhandled_5xx");
        captureBackendException(effectiveErr, {
          reqId: req.id,
          method: req.method,
          route: normalizedRoute,
          statusCode: effectiveErr.statusCode,
          userId: req.authUser?.id ?? null,
        });
      } else {
        req.log.warn(logPayload, "app.rejected");
      }
      if (effectiveErr.code === "ACCOUNT_LOCKED") {
        const retryAfter = (effectiveErr.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
        if (typeof retryAfter === "number" && retryAfter > 0) {
          reply.header("retry-after", String(retryAfter));
        }
      }
      return reply.status(effectiveErr.statusCode).send({
        message: effectiveErr.message,
        code: effectiveErr.code,
        details: effectiveErr.details,
        reqId: req.id,
      });
    }

    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : "Internal server error";

    if (statusCode >= 500) {
      req.log.error(
        { statusCode, userId: req.authUser?.id ?? null, err },
        "http.unhandled_error"
      );
      recordDbError("unhandled_5xx");
      captureBackendException(err, {
        reqId: req.id,
        method: req.method,
        route: normalizedRoute,
        statusCode,
        userId: req.authUser?.id ?? null,
      });
    } else {
      req.log.warn(
        { statusCode, userId: req.authUser?.id ?? null, err },
        "http.client_error"
      );
    }

    return reply.status(statusCode).send({
      message: statusCode >= 500 && env.NODE_ENV === "production" ? "Internal server error" : message,
      code: "SERVER_ERROR",
      reqId: req.id,
    });
  });

  await app.register(eventRoutes, { enableRateLimit: rateLimitActive });
  await app.register(metricsRoutes);
  await app.register(authRoutes, { enableRateLimit: rateLimitActive });
  await app.register(adminRoutes);
  await app.register(companiesRoutes);
  await app.register(settingsRoutes);
  await app.register(auditRoutes);
  await app.register(notificationRoutes);
  await app.register(branchRoutes);
  await app.register(taxonomyRoutes);
  await app.register(inventoryRoutes);
  await app.register(sessionRoutes);
  await app.register(purchaseRoutes);
  await app.register(salesRoutes);
  await app.register(accountingRoutes);
  await app.register(treasuryRoutes);
  await app.register(expensesRoutes);
  await app.register(fixedAssetsRoutes);
  await app.register(approvalRoutes);
  await app.register(trackingRoutes);
  await app.register(manufacturingRoutes);
  await app.register(posRoutes);
  await app.register(einvoicingRoutes);
  await app.register(attachmentRoutes);
  await app.register(searchRoutes);
  await app.register(exportRoutes);
  await app.register(importRoutes);
  await app.register(savedViewsRoutes);
  await app.register(printTemplatesRoutes);

  return app;
}
