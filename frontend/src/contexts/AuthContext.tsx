import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { DEFAULT_COMPANY_ID } from "@erp/shared/constants";
import type { UserCompanySummaryDto } from "@erp/shared";
import { ApiError, apiRequest } from "@/lib/api-client";
import { loadPosRegister, prefetchBackOfficeShell } from "@/lib/chunkPrefetch";
import type { ModulePermissionFlags, User } from "@/types";

const POS_OFFLINE_AUTH_KEY = "erp_pos_offline_auth_v1";

function isPosPathname(): boolean {
  if (typeof window === "undefined") return false;
  return window.location.pathname === "/pos" || window.location.pathname.startsWith("/pos/");
}

function prefetchAuthenticatedShell(): void {
  if (isPosPathname()) {
    void loadPosRegister().catch(() => {});
  } else {
    prefetchBackOfficeShell();
  }
}

function savePosOfflineAuth(user: User, posSession: PosSessionMeta | null): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      POS_OFFLINE_AUTH_KEY,
      JSON.stringify({ user, posSession, savedAt: new Date().toISOString() })
    );
  } catch {
    // ignore storage quota errors
  }
}

function loadPosOfflineAuth(): { user: User; posSession: PosSessionMeta | null } | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(POS_OFFLINE_AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { user?: User; posSession?: PosSessionMeta | null };
    if (!parsed?.user?.id) return null;
    return { user: parsed.user, posSession: parsed.posSession ?? null };
  } catch {
    return null;
  }
}

function clearPosOfflineAuth(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(POS_OFFLINE_AUTH_KEY);
  } catch {
    // ignore storage errors
  }
}

export interface PosSessionMeta {
  terminalId: string | null;
  isLocked: boolean;
  terminalOwnerId: string | null;
}

type LoginApiResponse =
  | {
      user: User;
      mfaRequired?: false;
    }
  | {
      mfaRequired: true;
      mfaChallengeToken: string;
    };

interface AuthContextType {
  user: User | null;
  posSession: PosSessionMeta | null;
  unreadNotificationsCount: number;
  isLoading: boolean;
  activeCompanyId: string;
  companies: UserCompanySummaryDto[];
  customRoleId: string | null;
  customRoleName: string | null;
  mfaEnabled: boolean;
  permissions: Record<string, ModulePermissionFlags> | undefined;
  mfaRequired: boolean;
  mfaChallengeToken: string | null;
  login: (email: string, password: string) => Promise<{ mfaRequired: boolean }>;
  verifyMfaLogin: (code: string, challengeToken?: string) => Promise<void>;
  clearMfaChallenge: () => void;
  signup: (name: string, email: string, password: string) => Promise<{ needsConfirmation: boolean }>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  setUnreadNotificationsCount: React.Dispatch<React.SetStateAction<number>>;
  refreshUnreadNotificationsCount: () => Promise<void>;
  switchCompany: (companyId: string) => Promise<void>;
  applyPosSessionUpdate: (user: User, posSession: PosSessionMeta) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useContext(QueryClientContext);
  const [user, setUser] = useState<User | null>(null);
  const [posSession, setPosSession] = useState<PosSessionMeta | null>(null);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);
  const [isLoading, setIsLoading] = useState(true);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaChallengeToken, setMfaChallengeToken] = useState<string | null>(null);
  const restoredOfflineRef = useRef(false);

  const clearMfaChallenge = useCallback(() => {
    setMfaRequired(false);
    setMfaChallengeToken(null);
  }, []);

  const refreshUnreadNotificationsCount = useCallback(async () => {
    try {
      const res = await apiRequest<{ unreadCount: number }>("/api/notifications/unread-count");
      if (typeof res.unreadCount === "number") {
        setUnreadNotificationsCount(res.unreadCount);
      }
    } catch {
      // ignore transient network errors on badge refresh
    }
  }, []);

  const refreshUser = useCallback(async () => {
    try {
      const res = await apiRequest<{
        user: User | null;
        posSession?: PosSessionMeta | null;
        unreadNotificationsCount?: number;
      }>("/api/auth/me");
      const nextUser = res.user ?? null;
      const nextPosSession = res.posSession ?? null;
      setUser(nextUser);
      setPosSession(nextPosSession);
      setUnreadNotificationsCount(res.unreadNotificationsCount ?? 0);
      if (nextUser) {
        restoredOfflineRef.current = false;
        savePosOfflineAuth(nextUser, nextPosSession);
        prefetchAuthenticatedShell();
      } else {
        clearPosOfflineAuth();
      }
    } catch (err) {
      if (
        !(err instanceof ApiError) &&
        isPosPathname() &&
        (typeof navigator === "undefined" || !navigator.onLine || err instanceof TypeError)
      ) {
        const cached = loadPosOfflineAuth();
        if (cached) {
          restoredOfflineRef.current = true;
          setUser(cached.user);
          setPosSession(cached.posSession);
          return;
        }
      }
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        clearPosOfflineAuth();
      }
      setUser(null);
      setPosSession(null);
      setUnreadNotificationsCount(0);
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await apiRequest<{
          user: User | null;
          posSession?: PosSessionMeta | null;
          unreadNotificationsCount?: number;
        }>("/api/auth/me");
        if (active) {
          const nextUser = res.user ?? null;
          const nextPosSession = res.posSession ?? null;
          setUser(nextUser);
          setPosSession(nextPosSession);
          setUnreadNotificationsCount(res.unreadNotificationsCount ?? 0);
          if (nextUser) {
            restoredOfflineRef.current = false;
            savePosOfflineAuth(nextUser, nextPosSession);
            prefetchAuthenticatedShell();
          } else {
            clearPosOfflineAuth();
          }
        }
      } catch (err) {
        if (active) {
          if (
            !(err instanceof ApiError) &&
            isPosPathname() &&
            (typeof navigator === "undefined" || !navigator.onLine || err instanceof TypeError)
          ) {
            const cached = loadPosOfflineAuth();
            if (cached) {
              restoredOfflineRef.current = true;
              setUser(cached.user);
              setPosSession(cached.posSession);
              return;
            }
          }
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            clearPosOfflineAuth();
          }
          setUser(null);
          setPosSession(null);
          setUnreadNotificationsCount(0);
        }
      } finally {
        if (active) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => {
      if (restoredOfflineRef.current) {
        void refreshUser();
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [refreshUser]);

  const login = useCallback(
    async (email: string, password: string): Promise<{ mfaRequired: boolean }> => {
      const res = await apiRequest<LoginApiResponse>("/api/auth/login", {
        method: "POST",
        body: { email, password },
      });

      if ("mfaRequired" in res && res.mfaRequired && "mfaChallengeToken" in res) {
        setMfaRequired(true);
        setMfaChallengeToken(res.mfaChallengeToken);
        return { mfaRequired: true };
      }

      if (!("user" in res) || !res.user) {
        throw new Error("Invalid login response");
      }

      const nextPosSession: PosSessionMeta = {
        terminalId: null,
        isLocked: false,
        terminalOwnerId: res.user.id,
      };
      setUser(res.user);
      setPosSession(nextPosSession);
      restoredOfflineRef.current = false;
      savePosOfflineAuth(res.user, nextPosSession);
      prefetchAuthenticatedShell();
      clearMfaChallenge();
      return { mfaRequired: false };
    },
    [clearMfaChallenge]
  );

  const verifyMfaLogin = useCallback(
    async (code: string, challengeToken?: string) => {
      const token = challengeToken ?? mfaChallengeToken;
      if (!token) {
        throw new Error("Missing MFA challenge token");
      }
      const res = await apiRequest<{ user: User; posSession?: PosSessionMeta | null }>("/api/auth/mfa/verify-login", {
        method: "POST",
        body: { mfaChallengeToken: token, code },
      });
      const nextPosSession = res.posSession ?? {
        terminalId: null,
        isLocked: false,
        terminalOwnerId: res.user.id,
      };
      setUser(res.user);
      setPosSession(nextPosSession);
      restoredOfflineRef.current = false;
      savePosOfflineAuth(res.user, nextPosSession);
      prefetchAuthenticatedShell();
      clearMfaChallenge();
    },
    [mfaChallengeToken, clearMfaChallenge]
  );

  const signup = useCallback(
    async (name: string, email: string, password: string) => {
      const res = await apiRequest<{ user: User; needsConfirmation?: boolean }>("/api/auth/signup", {
        method: "POST",
        body: { name, email, password },
      });
      const nextPosSession: PosSessionMeta = {
        terminalId: null,
        isLocked: false,
        terminalOwnerId: res.user.id,
      };
      setUser(res.user);
      setPosSession(nextPosSession);
      restoredOfflineRef.current = false;
      savePosOfflineAuth(res.user, nextPosSession);
      prefetchAuthenticatedShell();
      clearMfaChallenge();
      return { needsConfirmation: Boolean(res.needsConfirmation) };
    },
    [clearMfaChallenge]
  );

  const logout = useCallback(async () => {
    try {
      await apiRequest<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    } finally {
      clearPosOfflineAuth();
      restoredOfflineRef.current = false;
      setUser(null);
      setPosSession(null);
      setUnreadNotificationsCount(0);
      clearMfaChallenge();
      queryClient?.clear();
    }
  }, [clearMfaChallenge, queryClient]);

  const switchCompany = useCallback(
    async (companyId: string) => {
      const res = await apiRequest<{ user?: User; activeCompanyId?: string }>("/api/auth/switch-company", {
        method: "POST",
        body: { companyId },
      });
      queryClient?.clear();
      if (res.user) {
        setUser(res.user);
        savePosOfflineAuth(res.user, posSession);
      } else {
        await refreshUser();
      }
      await queryClient?.invalidateQueries();
    },
    [posSession, queryClient, refreshUser]
  );

  const applyPosSessionUpdate = useCallback((nextUser: User, nextPosSession: PosSessionMeta) => {
    setUser(nextUser);
    setPosSession(nextPosSession);
    savePosOfflineAuth(nextUser, nextPosSession);
  }, []);

  const companies = useMemo<UserCompanySummaryDto[]>(() => user?.companies ?? [], [user?.companies]);
  const activeCompanyId = useMemo(
    () => user?.activeCompanyId ?? companies.find((c) => c.isDefault)?.id ?? DEFAULT_COMPANY_ID,
    [user?.activeCompanyId, companies]
  );
  const customRoleId = user?.customRoleId ?? null;
  const customRoleName = user?.customRoleName ?? null;
  const mfaEnabled = Boolean(user?.mfaEnabled);
  const permissions = user?.permissions;

  const value = useMemo<AuthContextType>(
    () => ({
      user,
      posSession,
      unreadNotificationsCount,
      isLoading,
      activeCompanyId,
      companies,
      customRoleId,
      customRoleName,
      mfaEnabled,
      permissions,
      mfaRequired,
      mfaChallengeToken,
      login,
      verifyMfaLogin,
      clearMfaChallenge,
      signup,
      logout,
      refreshUser,
      setUnreadNotificationsCount,
      refreshUnreadNotificationsCount,
      switchCompany,
      applyPosSessionUpdate,
    }),
    [
      user,
      posSession,
      unreadNotificationsCount,
      isLoading,
      activeCompanyId,
      companies,
      customRoleId,
      customRoleName,
      mfaEnabled,
      permissions,
      mfaRequired,
      mfaChallengeToken,
      login,
      verifyMfaLogin,
      clearMfaChallenge,
      signup,
      logout,
      refreshUser,
      setUnreadNotificationsCount,
      refreshUnreadNotificationsCount,
      switchCompany,
      applyPosSessionUpdate,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
