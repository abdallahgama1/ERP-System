import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { DEFAULT_COMPANY_ID, idempotencyKeys } from "../../drizzle/schema.ts";
import { getIdempotencyConfig } from "../config.ts";
import { AppError } from "../db/helpers.ts";
import { getBaseDb, isDatabaseConfigured, runWithActiveTx } from "../db/index.ts";
import { addIdempotencyTiming } from "../observability/timing.ts";

declare module "fastify" {
  interface FastifyRequest {
    idempotencyRecordId: string | null;
    idempotencyFinalized: boolean;
    idempotencyReplayed: boolean;
    idempotencyCompletedInTx: boolean;
  }
}

const VALID_IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;

/**
 * Auth, session, one-time reset link issuance, notification read-state, and transient verification POST routes
 * are excluded from idempotency caching (never cache credentials/cookies/reset tokens or harmless read-markers).
 */
const IDEMPOTENCY_EXCLUDED_PREFIXES = [
  "/api/auth/",
  "/api/pos/override/",
  "/api/pos/manager-override",
  "/api/pos/terminal/",
  "/api/notifications/",
];

const IDEMPOTENCY_EXCLUDED_EXACT = new Set(["/api/audit-logs"]);

const IDEMPOTENCY_EXCLUDED_PATTERNS: readonly RegExp[] = [
  /^\/api\/users\/[^/]+\/reset-token$/,
];

/**
 * Routes that perform external network/SMTP/ClamAV/multipart file I/O should not hold an open
 * PostgreSQL transaction across the external call; they still enforce Idempotency-Key and finalize in onSend.
 */
const IDEMPOTENCY_EXTERNAL_IO_ROUTE_PATTERNS: readonly RegExp[] = [
  /^\/api\/einvoicing\/submissions\/retry$/,
  /^\/api\/einvoicing\/submissions\/[^/]+\/retry$/,
  /^\/api\/einvoicing\/submissions\/process-now$/,
  /^\/api\/documents\/[^/]+\/[^/]+\/email$/,
  /^\/api\/attachments$/,
];

/**
 * POST routes that create records (including auto-generated codes/numbers) or post financial/stock effects.
 * When IDEMPOTENCY_REQUIRED=true, these routes MUST include a valid Idempotency-Key header
 * (excluding dryRun=true import previews).
 */
const IDEMPOTENCY_REQUIRED_ROUTE_PATTERNS: readonly RegExp[] = [
  // Accounting & GL
  /^\/api\/accounting\/accounts$/,
  /^\/api\/accounting\/cost-centers$/,
  /^\/api\/accounting\/journal-entries$/,
  /^\/api\/accounting\/journal-entries\/[^/]+\/reverse$/,
  /^\/api\/accounting\/fiscal-years$/,
  /^\/api\/accounting\/fiscal-years\/[^/]+\/close$/,
  /^\/api\/accounting\/fiscal-years\/[^/]+\/reopen$/,
  /^\/api\/accounting\/fx-revaluation$/,
  /^\/api\/tax-codes$/,
  /^\/api\/currencies\/rates$/,
  // Approvals
  /^\/api\/approvals\/requests\/[^/]+\/decision$/,
  // Admin & Master Data Creates
  /^\/api\/branches$/,
  /^\/api\/companies$/,
  /^\/api\/companies\/[^/]+\/members$/,
  /^\/api\/custom-roles$/,
  /^\/api\/users$/,
  /^\/api\/taxonomy$/,
  /^\/api\/print-templates$/,
  /^\/api\/saved-views$/,
  /^\/api\/attachments$/,
  /^\/api\/documents\/[^/]+\/[^/]+\/email$/,
  // E-Invoicing
  /^\/api\/einvoicing\/submissions\/retry$/,
  /^\/api\/einvoicing\/submissions\/[^/]+\/retry$/,
  /^\/api\/einvoicing\/submissions\/process-now$/,
  // Expenses
  /^\/api\/expenses$/,
  /^\/api\/expenses\/[^/]+\/submit$/,
  /^\/api\/expenses\/[^/]+\/review$/,
  /^\/api\/expenses\/[^/]+\/pay$/,
  // Fixed Assets
  /^\/api\/fixed-assets$/,
  /^\/api\/fixed-assets\/depreciate$/,
  /^\/api\/fixed-assets\/[^/]+\/dispose$/,
  // Imports (dryRun=true previews are excluded dynamically)
  /^\/api\/imports\/opening-balances$/,
  /^\/api\/imports\/opening-balances\/reverse$/,
  /^\/api\/imports\/chart_of_accounts\/replace-default$/,
  /^\/api\/imports\/[^/]+$/,
  // Inventory & Stock
  /^\/api\/products$/,
  /^\/api\/branch-products\/adjust-level$/,
  /^\/api\/adjustments$/,
  /^\/api\/write-offs$/,
  /^\/api\/transfers$/,
  /^\/api\/transfers\/[^/]+\/dispatch$/,
  /^\/api\/transfers\/[^/]+\/receive$/,
  /^\/api\/transfers\/[^/]+\/cancel$/,
  // Stock-Take Sessions
  /^\/api\/sessions$/,
  /^\/api\/sessions\/[^/]+\/complete$/,
  /^\/api\/sessions\/[^/]+\/cancel$/,
  // Manufacturing
  /^\/api\/manufacturing\/boms$/,
  /^\/api\/manufacturing\/work-orders$/,
  /^\/api\/manufacturing\/work-orders\/[^/]+\/issue$/,
  /^\/api\/manufacturing\/work-orders\/[^/]+\/complete$/,
  /^\/api\/manufacturing\/work-orders\/[^/]+\/cancel$/,
  // POS
  /^\/api\/pos\/terminals$/,
  /^\/api\/pos\/shifts\/open$/,
  /^\/api\/pos\/shifts\/[^/]+\/cash-movement$/,
  /^\/api\/pos\/shifts\/[^/]+\/close$/,
  /^\/api\/pos\/checkout$/,
  /^\/api\/pos\/sync$/,
  /^\/api\/pos\/returns$/,
  // Purchasing & Payables
  /^\/api\/vendors$/,
  /^\/api\/purchase-orders$/,
  /^\/api\/purchase-orders\/[^/]+\/issue$/,
  /^\/api\/purchase-orders\/[^/]+\/cancel$/,
  /^\/api\/purchase-receives$/,
  /^\/api\/vendor-bills$/,
  /^\/api\/vendor-bills\/[^/]+\/void$/,
  /^\/api\/payments-made$/,
  /^\/api\/payments-made\/[^/]+\/void$/,
  /^\/api\/purchase-returns$/,
  // Sales & Receivables
  /^\/api\/customers$/,
  /^\/api\/sales-orders$/,
  /^\/api\/sales-orders\/[^/]+\/confirm$/,
  /^\/api\/sales-orders\/[^/]+\/fulfill$/,
  /^\/api\/sales-orders\/[^/]+\/cancel$/,
  /^\/api\/sales-invoices$/,
  /^\/api\/sales-invoices\/[^/]+\/send$/,
  /^\/api\/sales-invoices\/[^/]+\/void$/,
  /^\/api\/received-payments$/,
  /^\/api\/received-payments\/[^/]+\/void$/,
  /^\/api\/sales-returns$/,
  /^\/api\/sales-returns\/[^/]+\/apply$/,
  /^\/api\/retainer-invoices$/,
  /^\/api\/retainer-invoices\/[^/]+\/send$/,
  /^\/api\/retainer-invoices\/[^/]+\/cancel$/,
  /^\/api\/retainer-invoices\/[^/]+\/record-payment$/,
  /^\/api\/retainer-invoices\/[^/]+\/apply$/,
  // Treasury
  /^\/api\/treasury\/accounts$/,
  /^\/api\/treasury\/transfers$/,
  /^\/api\/treasury\/accounts\/[^/]+\/statements\/import-csv$/,
  /^\/api\/treasury\/statement-lines\/[^/]+\/reconcile$/,
  /^\/api\/treasury\/statement-lines\/[^/]+\/unreconcile$/,
];

const SENSITIVE_RESPONSE_KEY_RE =
  /^(password|passwordhash|token|rawtoken|resettoken|resetpath|tokenhash|secret|totpsecret|totpsecretencrypted|recoverycodes|recoverycodeshashes|mfachallengetoken|mfaencryptionkey|authcookiesecret|smtppass|etaclientsecret|etasignertoken|s3secretaccesskey|backupencryptionkey|pinhash|pospin)$/i;

export function isIdempotencyExcludedPath(reqPath: string): boolean {
  if (IDEMPOTENCY_EXCLUDED_EXACT.has(reqPath)) return true;
  if (IDEMPOTENCY_EXCLUDED_PREFIXES.some((prefix) => reqPath.startsWith(prefix))) return true;
  return IDEMPOTENCY_EXCLUDED_PATTERNS.some((re) => re.test(reqPath));
}

export function isExternalIoIdempotencyPath(reqPath: string): boolean {
  return IDEMPOTENCY_EXTERNAL_IO_ROUTE_PATTERNS.some((re) => re.test(reqPath));
}

export function isDryRunPreviewRequest(reqPath: string, body: unknown): boolean {
  if (!reqPath.startsWith("/api/imports/")) return false;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return (body as { dryRun?: unknown }).dryRun === true;
  }
  return false;
}

export function isIdempotencyRequiredForRoute(reqPath: string, body: unknown): boolean {
  if (isIdempotencyExcludedPath(reqPath)) return false;
  if (isDryRunPreviewRequest(reqPath, body)) return false;
  return IDEMPOTENCY_REQUIRED_ROUTE_PATTERNS.some((re) => re.test(reqPath));
}

function canonicalizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return String(value);
  if (typeof value !== "object") return value;
  if (depth >= 20) return "[MAX_DEPTH]";
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeValue(v, depth + 1);
    }
  }
  return sorted;
}

export function computeIdempotencyRequestHash(input: {
  method: string;
  path: string;
  query: unknown;
  body: unknown;
  isMultipart?: boolean;
  contentLength?: string | undefined;
}): string {
  const payload = input.isMultipart
    ? {
        method: input.method.toUpperCase(),
        path: input.path,
        query: canonicalizeValue(input.query ?? {}),
        multipart: true,
        contentLength: input.contentLength ?? "",
      }
    : {
        method: input.method.toUpperCase(),
        path: input.path,
        query: canonicalizeValue(input.query ?? {}),
        body: canonicalizeValue(input.body ?? null),
      };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

export function computeIdempotencyAdvisoryLockKey(scope: {
  companyId: string;
  userId: string;
  method: string;
  path: string;
  key: string;
}): string {
  const digest = createHash("sha256")
    .update(`idemp:${scope.companyId}:${scope.userId}:${scope.method}:${scope.path}:${scope.key}`, "utf8")
    .digest();
  // Signed 64-bit integer for pg_advisory_xact_lock(bigint)
  return digest.readBigInt64BE(0).toString();
}

export function scrubSecretsFromStoredResponse(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return String(value);
  if (typeof value !== "object") return value;
  if (depth >= 16) return "[MAX_DEPTH]";
  if (Array.isArray(value)) {
    return value.map((item) => scrubSecretsFromStoredResponse(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_RESPONSE_KEY_RE.test(k)) {
      continue;
    }
    clean[k] = scrubSecretsFromStoredResponse(v, depth + 1);
  }
  return clean;
}

function parsePayloadForStorage(payload: unknown, statusCode: number): unknown {
  if (payload === undefined || payload === null) return null;
  if (typeof payload === "string") {
    try {
      return JSON.parse(payload);
    } catch {
      return { raw: payload };
    }
  }
  if (Buffer.isBuffer(payload)) {
    try {
      return JSON.parse(payload.toString("utf8"));
    } catch {
      return { ok: statusCode < 400 };
    }
  }
  try {
    return JSON.parse(JSON.stringify(payload));
  } catch {
    return payload;
  }
}

function isCacheableIdempotencyStatus(statusCode: number): boolean {
  return statusCode < 500 && statusCode !== 401 && statusCode !== 403 && statusCode !== 408 && statusCode !== 429;
}

type ClaimOutcome =
  | { kind: "acquired"; recordId: string; recovered: boolean }
  | { kind: "replay"; statusCode: number; responseBody: unknown }
  | { kind: "wait" };

async function tryClaimIdempotencyKey(params: {
  companyId: string;
  userId: string;
  method: string;
  path: string;
  key: string;
  requestHash: string;
  ttlHours: number;
  inProgressTimeoutMs: number;
}): Promise<ClaimOutcome> {
  const db = getBaseDb();
  const now = new Date();
  const lockedUntil = new Date(now.getTime() + params.inProgressTimeoutMs);
  const expiresAt = new Date(now.getTime() + params.ttlHours * 3600 * 1000);

  // Fast path: merge advisory lock + lookup + in_progress insert into ONE single
  // autocommit INSERT ... ON CONFLICT DO NOTHING RETURNING id statement (1 round-trip).
  // Only falls back to row-locked inspection on an actual conflict (replay / duplicate / stale).
  const tIns0 = performance.now();
  const [createdFast] = await db
    .insert(idempotencyKeys)
    .values({
      companyId: params.companyId,
      userId: params.userId,
      key: params.key,
      method: params.method,
      path: params.path,
      requestHash: params.requestHash,
      state: "in_progress",
      statusCode: null,
      responseBody: null,
      lockedUntil,
      expiresAt,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: [
        idempotencyKeys.companyId,
        idempotencyKeys.userId,
        idempotencyKeys.method,
        idempotencyKeys.path,
        idempotencyKeys.key,
      ],
    })
    .returning({ id: idempotencyKeys.id });
  addIdempotencyTiming({ insertInProgressMs: performance.now() - tIns0 });

  if (createdFast) {
    return { kind: "acquired", recordId: createdFast.id, recovered: false };
  }

  // Conflict path: row already exists (concurrent identical request, replay, 422 mismatch,
  // expired entry, or stale in_progress). Serialize conflict resolution on the exact key.
  const lockKey = computeIdempotencyAdvisoryLockKey(params);
  return db.transaction(async (tx) => {
    const tLock0 = performance.now();
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${sql.raw(lockKey)}::bigint)`);
    addIdempotencyTiming({ lockWaitMs: performance.now() - tLock0 });

    const tLookup0 = performance.now();
    const [existing] = await tx
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.companyId, params.companyId),
          eq(idempotencyKeys.userId, params.userId),
          eq(idempotencyKeys.method, params.method),
          eq(idempotencyKeys.path, params.path),
          eq(idempotencyKeys.key, params.key)
        )
      )
      .limit(1);
    addIdempotencyTiming({ lookupMs: performance.now() - tLookup0 });

    if (existing) {
      const isExpired = Boolean(existing.expiresAt && existing.expiresAt.getTime() <= now.getTime());
      if (isExpired) {
        const tRenew0 = performance.now();
        await tx
          .update(idempotencyKeys)
          .set({
            requestHash: params.requestHash,
            state: "in_progress",
            statusCode: null,
            responseBody: null,
            lockedUntil,
            expiresAt,
            updatedAt: now,
          })
          .where(eq(idempotencyKeys.id, existing.id));
        addIdempotencyTiming({ insertInProgressMs: performance.now() - tRenew0 });
        return { kind: "acquired" as const, recordId: existing.id, recovered: false };
      }

      if (existing.requestHash && existing.requestHash !== params.requestHash) {
        throw new AppError(
          422,
          "This Idempotency-Key was already used with a different request payload.",
          "IDEMPOTENCY_KEY_REUSE_MISMATCH",
          {
            key: params.key,
            messageEn: "This Idempotency-Key was already used with a different request payload.",
            messageAr: "تم استخدام مفتاح عدم التكرار (Idempotency-Key) مسبقاً مع بيانات مختلفة.",
          }
        );
      }

      if (existing.state === "completed") {
        return {
          kind: "replay" as const,
          statusCode: existing.statusCode ?? 200,
          responseBody: existing.responseBody ?? { ok: true },
        };
      }

      // state === 'in_progress'
      const isStale = Boolean(existing.lockedUntil && existing.lockedUntil.getTime() <= now.getTime());
      if (isStale) {
        const tRec0 = performance.now();
        await tx
          .update(idempotencyKeys)
          .set({
            requestHash: params.requestHash,
            lockedUntil,
            expiresAt,
            updatedAt: now,
          })
          .where(eq(idempotencyKeys.id, existing.id));
        addIdempotencyTiming({ insertInProgressMs: performance.now() - tRec0 });
        return { kind: "acquired" as const, recordId: existing.id, recovered: true };
      }

      return { kind: "wait" as const };
    }

    // Prior in_progress row was released between fast-path conflict and lock acquisition; claim now.
    const tFallbackIns0 = performance.now();
    const [created] = await tx
      .insert(idempotencyKeys)
      .values({
        companyId: params.companyId,
        userId: params.userId,
        key: params.key,
        method: params.method,
        path: params.path,
        requestHash: params.requestHash,
        state: "in_progress",
        statusCode: null,
        responseBody: null,
        lockedUntil,
        expiresAt,
        updatedAt: now,
      })
      .returning({ id: idempotencyKeys.id });
    addIdempotencyTiming({ insertInProgressMs: performance.now() - tFallbackIns0 });

    return { kind: "acquired" as const, recordId: created.id, recovered: false };
  });
}

async function releaseInProgressRecord(recordId: string): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    await getBaseDb()
      .delete(idempotencyKeys)
      .where(and(eq(idempotencyKeys.id, recordId), eq(idempotencyKeys.state, "in_progress")));
  } catch {
    // Best-effort cleanup; stale lockedUntil recovery guarantees eventual release
  }
}

export function registerIdempotencyHooks(app: FastifyInstance): void {
  app.addHook("onRequest", (req, _reply, done) => {
    req.idempotencyRecordId = null;
    req.idempotencyFinalized = false;
    req.idempotencyReplayed = false;
    req.idempotencyCompletedInTx = false;
    done();
  });

  /**
   * Wrap transactional POST route handlers so the business effect AND the
   * `idempotency_keys.state = 'completed'` update commit atomically inside the SAME
   * PostgreSQL transaction before any bytes are flushed to the HTTP socket.
   *
   * This closes the lost-response crash/disconnect window: if the network drops or
   * the connection resets right after commit, retrying with the same Idempotency-Key
   * always replays the exact committed response with zero duplicate records.
   */
  app.addHook("onRoute", (routeOptions) => {
    const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    if (!methods.some((m) => String(m).toUpperCase() === "POST")) return;

    const routeUrl = routeOptions.url;
    if (isIdempotencyExcludedPath(routeUrl) || isExternalIoIdempotencyPath(routeUrl)) return;

    const origHandler = routeOptions.handler;
    if (typeof origHandler !== "function") return;

    routeOptions.handler = async function idempotentTxHandler(req, reply) {
      const recordId = req.idempotencyRecordId;
      if (!recordId || req.idempotencyReplayed || !isDatabaseConfigured()) {
        return origHandler.call(this, req, reply);
      }

      let capturedReplySend = false;
      let capturedPayload: unknown = undefined;
      const origSend = reply.send.bind(reply);
      const replyRecord = reply as unknown as { then?: unknown };
      const hadOwnThen = Object.prototype.hasOwnProperty.call(reply, "then");
      const prevOwnThen = replyRecord.then;

      // Fastify v5 Reply.prototype.then is a thenable that waits for real socket flush.
      // Temporarily shadow `then` while intercepting `reply.send` so `return reply.status(201).send(...)`
      // inside async route handlers resolves immediately and lets us commit the enclosing transaction first.
      Object.defineProperty(reply, "then", {
        value: undefined,
        configurable: true,
        writable: true,
      });

      reply.send = ((payload?: unknown) => {
        capturedReplySend = true;
        capturedPayload = payload;
        return reply;
      }) as typeof reply.send;

      let txResult: { usedReplySend: boolean; payload: unknown };
      try {
        txResult = await getBaseDb().transaction(async (outerTx) => {
          return runWithActiveTx(outerTx, async () => {
            const returned = await origHandler.call(this, req, reply);
            const usedReplySend = capturedReplySend || returned === reply;
            const payload = capturedReplySend ? capturedPayload : returned;
            const statusCode = reply.statusCode;

            if (isCacheableIdempotencyStatus(statusCode)) {
              const parsedBody = parsePayloadForStorage(payload, statusCode);
              const scrubbedBody = scrubSecretsFromStoredResponse(parsedBody);
              const cfg = getIdempotencyConfig();
              const now = new Date();
              const expiresAt = new Date(now.getTime() + cfg.ttlHours * 3600 * 1000);

              const tComplete0 = performance.now();
              await outerTx
                .update(idempotencyKeys)
                .set({
                  state: "completed",
                  statusCode,
                  responseBody: scrubbedBody,
                  lockedUntil: null,
                  expiresAt,
                  updatedAt: now,
                })
                .where(eq(idempotencyKeys.id, recordId));
              const completeDur = performance.now() - tComplete0;
              addIdempotencyTiming({ completionUpdateMs: completeDur, totalMs: completeDur });

              req.idempotencyFinalized = true;
              req.idempotencyCompletedInTx = true;
            }

            return { usedReplySend, payload };
          });
        });
      } finally {
        reply.send = origSend;
        if (hadOwnThen) {
          Object.defineProperty(reply, "then", {
            value: prevOwnThen,
            configurable: true,
            writable: true,
          });
        } else {
          delete replyRecord.then;
        }
      }

      if (!req.idempotencyFinalized) {
        req.idempotencyFinalized = true;
        await releaseInProgressRecord(recordId);
      }

      if (txResult.usedReplySend) {
        return origSend(txResult.payload);
      }
      return txResult.payload;
    };
  });

  app.addHook("preHandler", async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method.toUpperCase() !== "POST") return;
    if (!req.authUser || !isDatabaseConfigured()) return;

    const reqPath = req.url.split("?")[0] ?? "";
    if (isIdempotencyExcludedPath(reqPath)) return;

    const cfg = getIdempotencyConfig();
    const rawHeader = req.headers["idempotency-key"];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const trimmedKey = typeof headerVal === "string" ? headerVal.trim() : "";

    if (!trimmedKey) {
      if (cfg.required && isIdempotencyRequiredForRoute(reqPath, req.body)) {
        throw new AppError(
          400,
          "Idempotency-Key header is required for this operation.",
          "IDEMPOTENCY_KEY_REQUIRED",
          {
            header: "Idempotency-Key",
            path: reqPath,
            messageEn: "Idempotency-Key header is required for this operation.",
            messageAr: "يلزم إرسال ترويسة Idempotency-Key لتنفيذ هذه العملية بأمان.",
          }
        );
      }
      return;
    }

    if (!VALID_IDEMPOTENCY_KEY_RE.test(trimmedKey)) {
      throw new AppError(
        400,
        "Idempotency-Key must be 1 to 128 visible ASCII characters.",
        "INVALID_IDEMPOTENCY_KEY"
      );
    }

    const companyId = req.authUser.activeCompanyId || DEFAULT_COMPANY_ID;
    const userId = req.authUser.id;
    const isMultipart = String(req.headers["content-type"] ?? "").toLowerCase().includes("multipart/form-data");
    const requestHash = computeIdempotencyRequestHash({
      method: "POST",
      path: reqPath,
      query: req.query,
      body: req.body,
      isMultipart,
      contentLength: typeof req.headers["content-length"] === "string" ? req.headers["content-length"] : undefined,
    });

    const tClaimStart = performance.now();
    const deadline = Date.now() + cfg.waitTimeoutMs;
    let pollDelayMs = 40;

    while (true) {
      const outcome = await tryClaimIdempotencyKey({
        companyId,
        userId,
        method: "POST",
        path: reqPath,
        key: trimmedKey,
        requestHash,
        ttlHours: cfg.ttlHours,
        inProgressTimeoutMs: cfg.inProgressTimeoutMs,
      });

      if (outcome.kind === "acquired") {
        addIdempotencyTiming({
          totalMs: performance.now() - tClaimStart,
          outcome: outcome.recovered ? "recovered" : "acquired",
        });
        req.idempotencyRecordId = outcome.recordId;
        reply.header("idempotency-key", trimmedKey);
        return;
      }

      if (outcome.kind === "replay") {
        addIdempotencyTiming({
          totalMs: performance.now() - tClaimStart,
          outcome: "replay",
        });
        req.idempotencyReplayed = true;
        reply.header("idempotency-key", trimmedKey);
        reply.header("idempotency-replayed", "true");
        return reply.status(outcome.statusCode).send(outcome.responseBody);
      }

      if (Date.now() >= deadline) {
        addIdempotencyTiming({
          totalMs: performance.now() - tClaimStart,
          outcome: "wait_timeout",
        });
        throw new AppError(
          409,
          "A request with this Idempotency-Key is still in progress. Please retry shortly.",
          "IDEMPOTENCY_IN_PROGRESS",
          {
            key: trimmedKey,
            messageEn: "A request with this Idempotency-Key is still in progress. Please retry shortly.",
            messageAr: "لا تزال عملية بنفس مفتاح عدم التكرار قيد التنفيذ، يرجى المحاولة بعد قليل.",
          }
        );
      }

      await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
      pollDelayMs = Math.min(150, Math.round(pollDelayMs * 1.4));
    }
  });

  app.addHook("onSend", async (req, reply, payload) => {
    const recordId = req.idempotencyRecordId;
    if (!recordId || req.idempotencyFinalized || req.idempotencyReplayed) {
      return payload;
    }
    req.idempotencyFinalized = true;

    const statusCode = reply.statusCode;
    // Never cache 5xx, auth/permission rejections (401/403), or transient timeout/rate-limit (408/429)
    if (!isCacheableIdempotencyStatus(statusCode)) {
      await releaseInProgressRecord(recordId);
      return payload;
    }

    const parsedBody = parsePayloadForStorage(payload, statusCode);
    const scrubbedBody = scrubSecretsFromStoredResponse(parsedBody);
    const cfg = getIdempotencyConfig();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + cfg.ttlHours * 3600 * 1000);

    try {
      const tComplete0 = performance.now();
      await getBaseDb()
        .update(idempotencyKeys)
        .set({
          state: "completed",
          statusCode,
          responseBody: scrubbedBody,
          lockedUntil: null,
          expiresAt,
          updatedAt: now,
        })
        .where(eq(idempotencyKeys.id, recordId));
      const completeDur = performance.now() - tComplete0;
      addIdempotencyTiming({ completionUpdateMs: completeDur, totalMs: completeDur });
    } catch {
      // If storing the completed response fails, delete in_progress so it doesn't stay stuck
      await releaseInProgressRecord(recordId);
    }

    return payload;
  });

  app.addHook("onError", async (req, _reply, err) => {
    const recordId = req.idempotencyRecordId;
    if (!recordId || req.idempotencyFinalized) return;
    const statusCode =
      err instanceof AppError
        ? err.statusCode
        : typeof (err as { statusCode?: unknown }).statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
    if (!isCacheableIdempotencyStatus(statusCode)) {
      req.idempotencyFinalized = true;
      await releaseInProgressRecord(recordId);
    }
  });

  app.addHook("onResponse", async (req) => {
    const recordId = req.idempotencyRecordId;
    if (recordId && !req.idempotencyFinalized) {
      req.idempotencyFinalized = true;
      await releaseInProgressRecord(recordId);
    }
  });
}
