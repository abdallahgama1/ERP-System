import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply } from "fastify";
import {
  DEFAULT_PERMISSION_MATRIX,
  normalizeRolePermissionsMap,
  PERMISSION_MODULES,
  type UserCompanySummaryDto,
} from "@erp/shared";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  DEFAULT_COMPANY_ID,
  companies,
  userCompanies,
  userSessions,
  type AppRole,
  type BranchScopeMode,
} from "../../drizzle/schema.ts";
import { env } from "../config.ts";
import { getDb, isDatabaseConfigured } from "../db/index.ts";
import type { PermissionModule, ModulePermission, DbOrTx } from "./permissions.ts";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: AppRole;
  isActive: boolean;
  activeCompanyId: string;
  customRoleId: string | null;
  customRoleName: string | null;
  mfaEnabled: boolean;
  companies: UserCompanySummaryDto[];
  branchScopeMode: BranchScopeMode;
  branchIds: string[];
  defaultBranchId: string | null;
  permissions: Record<PermissionModule, ModulePermission>;
}

export interface AuthSessionResult {
  sessionId: string;
  terminalSessionOwnerId: string;
  posTerminalId: string | null;
  activeCashierId: string | null;
  isTerminalLocked: boolean;
  user: AuthUser;
}

const SESSION_ACTIVITY_THROTTLE_MS = 60_000;

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function shouldUseSecureCookie(opts?: {
  cookieSecure?: string;
  nodeEnv?: string;
  corsOrigin?: string;
  appBaseUrl?: string;
  requestProtocol?: string;
}): boolean {
  const mode = (opts?.cookieSecure ?? process.env.COOKIE_SECURE ?? env.COOKIE_SECURE)
    .trim()
    .toLowerCase();
  if (mode === "true") return true;
  if (mode === "false") return false;

  const nodeEnv = (opts?.nodeEnv ?? process.env.NODE_ENV ?? env.NODE_ENV).trim().toLowerCase();
  if (nodeEnv !== "production") return false;

  const corsRaw = opts?.corsOrigin ?? process.env.CORS_ORIGIN ?? env.CORS_ORIGIN;
  const appBaseUrl = (opts?.appBaseUrl ?? process.env.APP_BASE_URL ?? env.APP_BASE_URL).trim();
  const hasHttpsOrigin = corsRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .some((s) => s.startsWith("https://"));

  return (
    hasHttpsOrigin ||
    appBaseUrl.toLowerCase().startsWith("https://") ||
    opts?.requestProtocol === "https"
  );
}

export function setSessionCookie(reply: FastifyReply, rawToken: string): void {
  const reqProto = reply.request?.protocol;
  reply.setCookie(env.SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: shouldUseSecureCookie({ requestProtocol: reqProto }),
    maxAge: env.SESSION_TTL_DAYS * 86400,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  const reqProto = reply.request?.protocol;
  reply.clearCookie(env.SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: shouldUseSecureCookie({ requestProtocol: reqProto }),
  });
}

export async function resolvePrimaryCompanyIdForUser(
  txOrDb: DbOrTx,
  userId: string
): Promise<string | null> {
  const memberships = await txOrDb
    .select({
      companyId: userCompanies.companyId,
      isDefault: userCompanies.isDefault,
    })
    .from(userCompanies)
    .innerJoin(companies, eq(companies.id, userCompanies.companyId))
    .where(
      and(
        eq(userCompanies.userId, userId),
        eq(userCompanies.isActive, true),
        eq(companies.isActive, true)
      )
    )
    .orderBy(desc(userCompanies.isDefault), desc(companies.isDefault), asc(companies.createdAt));

  if (memberships.length > 0) {
    return memberships[0].companyId;
  }

  const [defaultCompany] = await txOrDb
    .select({ id: companies.id })
    .from(companies)
    .where(and(eq(companies.id, DEFAULT_COMPANY_ID), eq(companies.isActive, true)))
    .limit(1);

  return defaultCompany?.id ?? null;
}

export async function createSessionRecord(
  txOrDb: DbOrTx,
  params: {
    userId: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    activeCompanyId?: string | null;
  }
): Promise<{ rawToken: string; sessionId: string }> {
  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_DAYS * 86400 * 1000);
  const now = new Date();
  const resolvedCompanyId =
    params.activeCompanyId !== undefined
      ? params.activeCompanyId
      : await resolvePrimaryCompanyIdForUser(txOrDb, params.userId);

  const [created] = await txOrDb
    .insert(userSessions)
    .values({
      userId: params.userId,
      tokenHash,
      ipAddress: params.ipAddress ?? null,
      userAgent: params.userAgent ?? null,
      activeCompanyId: resolvedCompanyId,
      lastActivityAt: now,
      expiresAt,
    })
    .returning({ id: userSessions.id });

  return { rawToken, sessionId: created.id };
}

interface RawPermissionEntry {
  module: string;
  view: boolean;
  create: boolean;
  edit: boolean;
  delete: boolean;
  approve: boolean;
}

interface HydratedAuthRow extends Record<string, unknown> {
  session_id?: string;
  session_user_id?: string;
  session_active_company_id?: string | null;
  last_activity_at?: Date | string;
  pos_terminal_id?: string | null;
  active_cashier_id?: string | null;
  is_terminal_locked?: boolean;
  user_id: string;
  email: string;
  name: string;
  is_active: boolean;
  default_branch_id: string | null;
  active_company_id: string;
  company_default_branch_id: string | null;
  effective_role: AppRole;
  effective_custom_role_id: string | null;
  effective_custom_role_name: string | null;
  branch_scope_mode: BranchScopeMode;
  mfa_enabled: boolean;
  companies_json: UserCompanySummaryDto[] | string | null;
  permissions_json: RawPermissionEntry[] | string | null;
  branch_ids_json: string[] | string | null;
}

function parseJsonArray<T>(value: T[] | string | null | undefined): T[] {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function buildAuthUserFromHydratedRow(row: HydratedAuthRow): AuthUser {
  const effectiveRole: AppRole =
    row.effective_role === "admin" || row.effective_role === "manager" || row.effective_role === "user"
      ? row.effective_role
      : "user";
  const customRoleId = row.effective_custom_role_id ?? null;
  const customRoleName = row.effective_custom_role_name ?? null;
  const companiesList = parseJsonArray<UserCompanySummaryDto>(row.companies_json);
  const permEntries = parseJsonArray<RawPermissionEntry>(row.permissions_json);
  const branchIds = parseJsonArray<string>(row.branch_ids_json).filter((id): id is string => typeof id === "string");

  let permissions: Record<PermissionModule, ModulePermission>;
  if (customRoleId) {
    const rawMap: Partial<Record<string, Partial<ModulePermission>>> = {};
    for (const entry of permEntries) {
      if ((PERMISSION_MODULES as readonly string[]).includes(entry.module)) {
        rawMap[entry.module] = {
          view: Boolean(entry.view),
          create: Boolean(entry.create),
          edit: Boolean(entry.edit),
          delete: Boolean(entry.delete),
          approve: Boolean(entry.approve),
        };
      }
    }
    permissions = normalizeRolePermissionsMap(rawMap);
  } else {
    const base = structuredClone(DEFAULT_PERMISSION_MATRIX[effectiveRole]);
    for (const entry of permEntries) {
      if ((PERMISSION_MODULES as readonly string[]).includes(entry.module)) {
        const mod = entry.module as PermissionModule;
        base[mod] = {
          view: Boolean(entry.view),
          create: Boolean(entry.create),
          edit: Boolean(entry.edit),
          delete: Boolean(entry.delete),
          approve: Boolean(entry.approve),
        };
      }
    }
    permissions = base;
  }

  const branchScopeMode: BranchScopeMode =
    effectiveRole === "admin" ? "all" : row.branch_scope_mode === "all" ? "all" : "selected";

  const defaultBranchId =
    row.default_branch_id && branchIds.includes(row.default_branch_id)
      ? row.default_branch_id
      : row.company_default_branch_id && branchIds.includes(row.company_default_branch_id)
        ? row.company_default_branch_id
        : (branchIds[0] ?? null);

  return {
    id: row.user_id,
    email: row.email,
    name: row.name,
    role: effectiveRole,
    isActive: Boolean(row.is_active),
    activeCompanyId: row.active_company_id || DEFAULT_COMPANY_ID,
    customRoleId,
    customRoleName,
    mfaEnabled: Boolean(row.mfa_enabled),
    companies: companiesList,
    branchScopeMode,
    branchIds,
    defaultBranchId,
    permissions,
  };
}

/**
 * Resolves live authorization context (user, active company, role/custom-role permissions,
 * MFA status, and active branch scope) in ONE single PostgreSQL CTE query with ZERO
 * authorization caching so revocation, role/permission edits, user deactivation,
 * company switches, and MFA changes take effect immediately on the very next request.
 */
export async function loadAuthUserById(
  txOrDb: DbOrTx,
  userId: string,
  requestedCompanyId?: string | null
): Promise<AuthUser | null> {
  const reqCompany = requestedCompanyId ?? null;
  const rows = await txOrDb.execute<HydratedAuthRow>(sql`
    WITH base_user AS (
      SELECT
        u.id AS user_id,
        u.email,
        u.name,
        u.is_active,
        u.default_branch_id,
        COALESCE(ur.role, 'user') AS global_role,
        ur.custom_role_id AS legacy_custom_role_id,
        ubs.scope_mode,
        ${reqCompany}::uuid AS requested_company_id
      FROM users u
      LEFT JOIN user_roles ur ON ur.user_id = u.id
      LEFT JOIN user_branch_scopes ubs ON ubs.user_id = u.id
      WHERE u.id = ${userId}::uuid
        AND u.is_active = true
      LIMIT 1
    ),
    memberships AS (
      SELECT
        c.id AS company_id,
        c.code AS company_code,
        c.name AS company_name,
        c.default_branch_id AS company_default_branch_id,
        c.is_default AS company_is_default,
        uc.role AS membership_role,
        uc.custom_role_id,
        uc.is_default AS membership_is_default,
        uc.is_active AS membership_is_active,
        cr.name AS custom_role_name,
        cr.base_role AS custom_role_base_role,
        cr.is_active AS custom_role_is_active,
        cr.company_id AS custom_role_company_id,
        ROW_NUMBER() OVER (ORDER BY uc.is_default DESC, c.is_default DESC, c.created_at ASC) AS ord_idx
      FROM base_user bu
      INNER JOIN user_companies uc ON uc.user_id = bu.user_id AND uc.is_active = true
      INNER JOIN companies c ON c.id = uc.company_id AND c.is_active = true
      LEFT JOIN custom_roles cr ON cr.id = uc.custom_role_id
    ),
    admin_or_fallback_companies AS (
      SELECT
        c.id,
        c.code,
        c.name,
        c.default_branch_id,
        c.is_default,
        ROW_NUMBER() OVER (ORDER BY c.is_default DESC, c.created_at ASC) AS ord_idx
      FROM base_user bu
      INNER JOIN companies c ON c.is_active = true
      WHERE bu.global_role = 'admin'
         OR (c.id = ${DEFAULT_COMPANY_ID}::uuid AND NOT EXISTS (SELECT 1 FROM memberships))
    ),
    all_company_rows AS (
      SELECT
        m.company_id AS id,
        m.company_code AS code,
        m.company_name AS name,
        m.company_default_branch_id AS default_branch_id,
        CASE
          WHEN m.custom_role_id IS NOT NULL
            AND m.custom_role_is_active = true
            AND m.custom_role_company_id = m.company_id
            AND m.custom_role_base_role IS NOT NULL
          THEN m.custom_role_base_role
          ELSE m.membership_role
        END AS role,
        CASE
          WHEN m.custom_role_id IS NOT NULL
            AND m.custom_role_is_active = true
            AND m.custom_role_company_id = m.company_id
          THEN m.custom_role_id
          ELSE NULL::uuid
        END AS custom_role_id,
        CASE
          WHEN m.custom_role_id IS NOT NULL
            AND m.custom_role_is_active = true
            AND m.custom_role_company_id = m.company_id
          THEN m.custom_role_name
          ELSE NULL::text
        END AS custom_role_name,
        m.membership_is_default AS is_default,
        m.membership_is_active AS is_active,
        true AS from_membership,
        1 AS ord_group,
        m.ord_idx
      FROM memberships m
      UNION ALL
      SELECT
        ac.id,
        ac.code,
        ac.name,
        ac.default_branch_id,
        (SELECT global_role FROM base_user) AS role,
        NULL::uuid AS custom_role_id,
        NULL::text AS custom_role_name,
        CASE
          WHEN (SELECT global_role FROM base_user) = 'admin'
            THEN (ac.is_default AND NOT EXISTS (SELECT 1 FROM memberships))
          ELSE true
        END AS is_default,
        true AS is_active,
        false AS from_membership,
        2 AS ord_group,
        ac.ord_idx
      FROM admin_or_fallback_companies ac
      WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.company_id = ac.id)
    ),
    resolved_company AS (
      SELECT
        COALESCE(
          (SELECT id FROM all_company_rows WHERE id = (SELECT requested_company_id FROM base_user) LIMIT 1),
          (SELECT id FROM all_company_rows WHERE is_default = true ORDER BY ord_group, ord_idx LIMIT 1),
          (SELECT id FROM all_company_rows ORDER BY ord_group, ord_idx LIMIT 1),
          ${DEFAULT_COMPANY_ID}::uuid
        ) AS active_company_id
    ),
    active_ctx AS (
      SELECT
        bu.*,
        rc.active_company_id,
        acr.default_branch_id AS company_default_branch_id,
        COALESCE(
          CASE
            WHEN acr.from_membership IS NOT TRUE
              AND NOT EXISTS (SELECT 1 FROM memberships)
              AND lcr.id IS NOT NULL
            THEN lcr.base_role
            ELSE acr.role
          END,
          bu.global_role
        ) AS effective_role,
        CASE
          WHEN acr.custom_role_id IS NOT NULL THEN acr.custom_role_id
          WHEN acr.from_membership IS NOT TRUE
            AND NOT EXISTS (SELECT 1 FROM memberships)
            AND lcr.id IS NOT NULL
          THEN lcr.id
          ELSE NULL::uuid
        END AS effective_custom_role_id,
        CASE
          WHEN acr.custom_role_id IS NOT NULL THEN acr.custom_role_name
          WHEN acr.from_membership IS NOT TRUE
            AND NOT EXISTS (SELECT 1 FROM memberships)
            AND lcr.id IS NOT NULL
          THEN lcr.name
          ELSE NULL::text
        END AS effective_custom_role_name
      FROM base_user bu
      CROSS JOIN resolved_company rc
      LEFT JOIN all_company_rows acr ON acr.id = rc.active_company_id
      LEFT JOIN custom_roles lcr
        ON lcr.id = bu.legacy_custom_role_id
        AND lcr.company_id = rc.active_company_id
        AND lcr.is_active = true
    )
    SELECT
      ac.user_id,
      ac.email,
      ac.name,
      ac.is_active,
      ac.default_branch_id,
      ac.active_company_id,
      ac.company_default_branch_id,
      ac.effective_role,
      ac.effective_custom_role_id,
      ac.effective_custom_role_name,
      CASE WHEN ac.effective_role = 'admin' THEN 'all' ELSE COALESCE(ac.scope_mode, 'selected') END AS branch_scope_mode,
      COALESCE((SELECT um.is_enabled FROM user_mfa um WHERE um.user_id = ac.user_id LIMIT 1), false) AS mfa_enabled,
      COALESCE(
        (SELECT jsonb_agg(
          jsonb_build_object(
            'id', c.id,
            'code', c.code,
            'name', c.name,
            'role', c.role,
            'customRoleId', c.custom_role_id,
            'customRoleName', c.custom_role_name,
            'isDefault', c.is_default,
            'isActive', c.is_active
          ) ORDER BY c.ord_group, c.ord_idx
        ) FROM all_company_rows c),
        '[]'::jsonb
      ) AS companies_json,
      COALESCE(
        CASE
          WHEN ac.effective_custom_role_id IS NOT NULL THEN (
            SELECT jsonb_agg(jsonb_build_object(
              'module', crp.module,
              'view', crp.can_view,
              'create', crp.can_create,
              'edit', crp.can_edit,
              'delete', crp.can_delete,
              'approve', crp.can_approve
            ))
            FROM custom_role_permissions crp
            WHERE crp.custom_role_id = ac.effective_custom_role_id
          )
          ELSE (
            SELECT jsonb_agg(jsonb_build_object(
              'module', rp.module,
              'view', rp.can_view,
              'create', rp.can_create,
              'edit', rp.can_edit,
              'delete', rp.can_delete,
              'approve', rp.can_approve
            ))
            FROM role_permissions rp
            WHERE rp.role = ac.effective_role
          )
        END,
        '[]'::jsonb
      ) AS permissions_json,
      COALESCE(
        CASE
          WHEN ac.effective_role = 'admin' OR COALESCE(ac.scope_mode, 'selected') = 'all' THEN (
            SELECT jsonb_agg(b.id)
            FROM branches b
            WHERE b.company_id = ac.active_company_id AND b.is_active = true
          )
          ELSE (
            SELECT jsonb_agg(ub.branch_id)
            FROM user_branches ub
            INNER JOIN branches b ON b.id = ub.branch_id
            WHERE ub.user_id = ac.user_id AND b.company_id = ac.active_company_id AND b.is_active = true
          )
        END,
        '[]'::jsonb
      ) AS branch_ids_json
    FROM active_ctx ac
    LIMIT 1
  `);

  const row = rows[0];
  if (!row || !row.is_active) {
    return null;
  }
  return buildAuthUserFromHydratedRow(row);
}

export async function getAuthenticatedSession(rawToken: string | undefined): Promise<AuthSessionResult | null> {
  if (!rawToken || !isDatabaseConfigured()) {
    return null;
  }

  const db = getDb();
  const tokenHash = hashToken(rawToken);
  const now = new Date();

  const rows = await db.execute<HydratedAuthRow>(sql`
    WITH base_user AS (
      SELECT
        us.id AS session_id,
        us.user_id AS session_user_id,
        us.active_company_id AS session_active_company_id,
        us.last_activity_at,
        us.pos_terminal_id,
        us.active_cashier_id,
        us.is_terminal_locked,
        u.id AS user_id,
        u.email,
        u.name,
        u.is_active,
        u.default_branch_id,
        COALESCE(ur.role, 'user') AS global_role,
        ur.custom_role_id AS legacy_custom_role_id,
        ubs.scope_mode,
        us.active_company_id AS requested_company_id
      FROM user_sessions us
      INNER JOIN users u ON u.id = us.user_id
      LEFT JOIN user_roles ur ON ur.user_id = u.id
      LEFT JOIN user_branch_scopes ubs ON ubs.user_id = u.id
      WHERE us.token_hash = ${tokenHash}
        AND us.revoked_at IS NULL
        AND us.expires_at > ${now.toISOString()}::timestamptz
        AND u.is_active = true
      LIMIT 1
    ),
    memberships AS (
      SELECT
        c.id AS company_id,
        c.code AS company_code,
        c.name AS company_name,
        c.default_branch_id AS company_default_branch_id,
        c.is_default AS company_is_default,
        uc.role AS membership_role,
        uc.custom_role_id,
        uc.is_default AS membership_is_default,
        uc.is_active AS membership_is_active,
        cr.name AS custom_role_name,
        cr.base_role AS custom_role_base_role,
        cr.is_active AS custom_role_is_active,
        cr.company_id AS custom_role_company_id,
        ROW_NUMBER() OVER (ORDER BY uc.is_default DESC, c.is_default DESC, c.created_at ASC) AS ord_idx
      FROM base_user bu
      INNER JOIN user_companies uc ON uc.user_id = bu.user_id AND uc.is_active = true
      INNER JOIN companies c ON c.id = uc.company_id AND c.is_active = true
      LEFT JOIN custom_roles cr ON cr.id = uc.custom_role_id
    ),
    admin_or_fallback_companies AS (
      SELECT
        c.id,
        c.code,
        c.name,
        c.default_branch_id,
        c.is_default,
        ROW_NUMBER() OVER (ORDER BY c.is_default DESC, c.created_at ASC) AS ord_idx
      FROM base_user bu
      INNER JOIN companies c ON c.is_active = true
      WHERE bu.global_role = 'admin'
         OR (c.id = ${DEFAULT_COMPANY_ID}::uuid AND NOT EXISTS (SELECT 1 FROM memberships))
    ),
    all_company_rows AS (
      SELECT
        m.company_id AS id,
        m.company_code AS code,
        m.company_name AS name,
        m.company_default_branch_id AS default_branch_id,
        CASE
          WHEN m.custom_role_id IS NOT NULL
            AND m.custom_role_is_active = true
            AND m.custom_role_company_id = m.company_id
            AND m.custom_role_base_role IS NOT NULL
          THEN m.custom_role_base_role
          ELSE m.membership_role
        END AS role,
        CASE
          WHEN m.custom_role_id IS NOT NULL
            AND m.custom_role_is_active = true
            AND m.custom_role_company_id = m.company_id
          THEN m.custom_role_id
          ELSE NULL::uuid
        END AS custom_role_id,
        CASE
          WHEN m.custom_role_id IS NOT NULL
            AND m.custom_role_is_active = true
            AND m.custom_role_company_id = m.company_id
          THEN m.custom_role_name
          ELSE NULL::text
        END AS custom_role_name,
        m.membership_is_default AS is_default,
        m.membership_is_active AS is_active,
        true AS from_membership,
        1 AS ord_group,
        m.ord_idx
      FROM memberships m
      UNION ALL
      SELECT
        ac.id,
        ac.code,
        ac.name,
        ac.default_branch_id,
        (SELECT global_role FROM base_user) AS role,
        NULL::uuid AS custom_role_id,
        NULL::text AS custom_role_name,
        CASE
          WHEN (SELECT global_role FROM base_user) = 'admin'
            THEN (ac.is_default AND NOT EXISTS (SELECT 1 FROM memberships))
          ELSE true
        END AS is_default,
        true AS is_active,
        false AS from_membership,
        2 AS ord_group,
        ac.ord_idx
      FROM admin_or_fallback_companies ac
      WHERE NOT EXISTS (SELECT 1 FROM memberships m WHERE m.company_id = ac.id)
    ),
    resolved_company AS (
      SELECT
        COALESCE(
          (SELECT id FROM all_company_rows WHERE id = (SELECT requested_company_id FROM base_user) LIMIT 1),
          (SELECT id FROM all_company_rows WHERE is_default = true ORDER BY ord_group, ord_idx LIMIT 1),
          (SELECT id FROM all_company_rows ORDER BY ord_group, ord_idx LIMIT 1),
          ${DEFAULT_COMPANY_ID}::uuid
        ) AS active_company_id
    ),
    active_ctx AS (
      SELECT
        bu.*,
        rc.active_company_id,
        acr.default_branch_id AS company_default_branch_id,
        COALESCE(
          CASE
            WHEN acr.from_membership IS NOT TRUE
              AND NOT EXISTS (SELECT 1 FROM memberships)
              AND lcr.id IS NOT NULL
            THEN lcr.base_role
            ELSE acr.role
          END,
          bu.global_role
        ) AS effective_role,
        CASE
          WHEN acr.custom_role_id IS NOT NULL THEN acr.custom_role_id
          WHEN acr.from_membership IS NOT TRUE
            AND NOT EXISTS (SELECT 1 FROM memberships)
            AND lcr.id IS NOT NULL
          THEN lcr.id
          ELSE NULL::uuid
        END AS effective_custom_role_id,
        CASE
          WHEN acr.custom_role_id IS NOT NULL THEN acr.custom_role_name
          WHEN acr.from_membership IS NOT TRUE
            AND NOT EXISTS (SELECT 1 FROM memberships)
            AND lcr.id IS NOT NULL
          THEN lcr.name
          ELSE NULL::text
        END AS effective_custom_role_name
      FROM base_user bu
      CROSS JOIN resolved_company rc
      LEFT JOIN all_company_rows acr ON acr.id = rc.active_company_id
      LEFT JOIN custom_roles lcr
        ON lcr.id = bu.legacy_custom_role_id
        AND lcr.company_id = rc.active_company_id
        AND lcr.is_active = true
    )
    SELECT
      ac.session_id,
      ac.session_user_id,
      ac.session_active_company_id,
      ac.last_activity_at,
      ac.pos_terminal_id,
      ac.active_cashier_id,
      ac.is_terminal_locked,
      ac.user_id,
      ac.email,
      ac.name,
      ac.is_active,
      ac.default_branch_id,
      ac.active_company_id,
      ac.company_default_branch_id,
      ac.effective_role,
      ac.effective_custom_role_id,
      ac.effective_custom_role_name,
      CASE WHEN ac.effective_role = 'admin' THEN 'all' ELSE COALESCE(ac.scope_mode, 'selected') END AS branch_scope_mode,
      COALESCE((SELECT um.is_enabled FROM user_mfa um WHERE um.user_id = ac.user_id LIMIT 1), false) AS mfa_enabled,
      COALESCE(
        (SELECT jsonb_agg(
          jsonb_build_object(
            'id', c.id,
            'code', c.code,
            'name', c.name,
            'role', c.role,
            'customRoleId', c.custom_role_id,
            'customRoleName', c.custom_role_name,
            'isDefault', c.is_default,
            'isActive', c.is_active
          ) ORDER BY c.ord_group, c.ord_idx
        ) FROM all_company_rows c),
        '[]'::jsonb
      ) AS companies_json,
      COALESCE(
        CASE
          WHEN ac.effective_custom_role_id IS NOT NULL THEN (
            SELECT jsonb_agg(jsonb_build_object(
              'module', crp.module,
              'view', crp.can_view,
              'create', crp.can_create,
              'edit', crp.can_edit,
              'delete', crp.can_delete,
              'approve', crp.can_approve
            ))
            FROM custom_role_permissions crp
            WHERE crp.custom_role_id = ac.effective_custom_role_id
          )
          ELSE (
            SELECT jsonb_agg(jsonb_build_object(
              'module', rp.module,
              'view', rp.can_view,
              'create', rp.can_create,
              'edit', rp.can_edit,
              'delete', rp.can_delete,
              'approve', rp.can_approve
            ))
            FROM role_permissions rp
            WHERE rp.role = ac.effective_role
          )
        END,
        '[]'::jsonb
      ) AS permissions_json,
      COALESCE(
        CASE
          WHEN ac.effective_role = 'admin' OR COALESCE(ac.scope_mode, 'selected') = 'all' THEN (
            SELECT jsonb_agg(b.id)
            FROM branches b
            WHERE b.company_id = ac.active_company_id AND b.is_active = true
          )
          ELSE (
            SELECT jsonb_agg(ub.branch_id)
            FROM user_branches ub
            INNER JOIN branches b ON b.id = ub.branch_id
            WHERE ub.user_id = ac.user_id AND b.company_id = ac.active_company_id AND b.is_active = true
          )
        END,
        '[]'::jsonb
      ) AS branch_ids_json
    FROM active_ctx ac
    LIMIT 1
  `);

  const row = rows[0];
  if (!row || !row.session_id || !row.session_user_id) {
    return null;
  }

  const lastActivityMs = row.last_activity_at ? new Date(row.last_activity_at).getTime() : 0;
  if (now.getTime() - lastActivityMs >= SESSION_ACTIVITY_THROTTLE_MS) {
    await db
      .update(userSessions)
      .set({ lastActivityAt: now })
      .where(eq(userSessions.id, row.session_id));
  }

  const ownerUser = buildAuthUserFromHydratedRow(row);
  let effectiveUser: AuthUser | null = ownerUser;
  if (row.active_cashier_id && row.active_cashier_id !== row.session_user_id) {
    effectiveUser = await loadAuthUserById(db, row.active_cashier_id, ownerUser.activeCompanyId);
    if (!effectiveUser) {
      return null;
    }
  }

  return {
    sessionId: row.session_id,
    terminalSessionOwnerId: row.session_user_id,
    posTerminalId: row.pos_terminal_id ?? null,
    activeCashierId: row.active_cashier_id ?? null,
    isTerminalLocked: Boolean(row.is_terminal_locked),
    user: effectiveUser,
  };
}

export async function revokeSessionByToken(rawToken: string | undefined): Promise<void> {
  if (!rawToken || !isDatabaseConfigured()) return;
  const db = getDb();
  const tokenHash = hashToken(rawToken);
  await db
    .update(userSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(userSessions.tokenHash, tokenHash), isNull(userSessions.revokedAt)));
}
