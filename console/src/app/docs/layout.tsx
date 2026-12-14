import type { Metadata } from "next";
import { DocsShell } from "@/components/docs/shell";
import { docsNavigation } from "@/lib/docs/source";
import { ReticleDev } from "../reticle-dev";
import "./docs.css";

export const metadata: Metadata = {
  title: { default: "Documentation | Puffle", template: "%s | Puffle Docs" },
  robots:
    process.env.VERCEL_ENV === "preview"
      ? { index: false, follow: false }
      : undefined,
};

export default function DocsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <DocsShell pages={docsNavigation()}>
      {children}
      {process.env.NODE_ENV === "development" && <ReticleDev present={false} />}
    </DocsShell>
  );
}
