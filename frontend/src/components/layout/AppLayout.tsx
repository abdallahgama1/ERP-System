import { useTranslation } from "react-i18next";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/toaster";
import { Button } from "@/components/ui/button";
import { useBranch } from "@/contexts/BranchContext";
import { AppSidebar } from "./AppSidebar";
import { HeaderProfileDropdown } from "./HeaderProfileDropdown";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { ConnectivityBadge } from "@/components/ConnectivityBadge";
import { CommandPalette } from "@/components/CommandPalette";
import { NotificationBell } from "./NotificationBell";
import { BranchSwitcher } from "./BranchSwitcher";
import { CompanySwitcher } from "./CompanySwitcher";

interface AppLayoutProps {
  children: React.ReactNode;
}

export function AppLayout({ children }: AppLayoutProps) {
  const { t } = useTranslation();
  const { branchError, retryBranches } = useBranch();

  return (
    <TooltipProvider>
      <Toaster />
      <SidebarProvider>
        <div className="min-h-screen flex w-full">
          <AppSidebar />

          <div className="flex-1 flex flex-col">
            <header className="h-16 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 flex items-center justify-between px-4 gap-2">
              <div className="flex items-center min-w-0">
                <SidebarTrigger className="me-4" />
                <span className="text-xl font-semibold text-foreground truncate">
                  {t('common.appName')}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <CommandPalette />
                <CompanySwitcher />
                <BranchSwitcher />
                <ConnectivityBadge />
                <NotificationBell />
                <LanguageSwitcher />
                <HeaderProfileDropdown />
              </div>
            </header>

            <main className="flex-1 p-6 bg-muted/20">
              {branchError && (
                <div
                  role="alert"
                  data-testid="branch-load-error"
                  className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
                >
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      {t(
                        "branches.loadErrorBanner",
                        "Unable to load branch list ({{message}}). Showing fallback scope.",
                        { message: branchError.message }
                      )}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="branch-retry-button"
                    onClick={() => void retryBranches()}
                  >
                    <RefreshCw className="h-3.5 w-3.5 me-1.5" />
                    {t("common.retry", "Retry")}
                  </Button>
                </div>
              )}
              {children}
            </main>
          </div>
        </div>
      </SidebarProvider>
    </TooltipProvider>
  );
}
