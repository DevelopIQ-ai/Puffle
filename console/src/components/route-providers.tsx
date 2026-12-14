"use client";

// Self-host has no hosted account provider. Replaces route-providers.tsx in the self-host copy.
import { ReticleDev } from "@/app/reticle-dev";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { isPublicContentPath } from "@/lib/public-docs-path";
import { ToastProvider } from "@/components/ui/toast-indicator";
import { AuthenticatedDeploymentVersionCheck, DeploymentVersionCheck } from "@/components/deployment-version-check";
import { useFocusModality } from "@/lib/focus-modality";
import { watchSelfhostSession } from "@/lib/selfhost-auth-client";

function SelfhostProviders({ children }: { children: React.ReactNode }) {
  useEffect(watchSelfhostSession, []);
  return <ToastProvider>
    {process.env.NODE_ENV === "development" && <ReticleDev present={false} />}
    {children}
    <AuthenticatedDeploymentVersionCheck />
  </ToastProvider>;
}

/** Public docs can be read even when account services are unavailable. */
export function RouteProviders({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  useFocusModality();
  if (pathname && isPublicContentPath(pathname)) {
    return (
      <ToastProvider>
        {children}
        <DeploymentVersionCheck />
      </ToastProvider>
    );
  }
  return <SelfhostProviders>{children}</SelfhostProviders>;
}
