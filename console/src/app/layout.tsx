import { RouteProviders } from "@/components/route-providers";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Metadata, Viewport } from "next";
import "./globals.css";
import "./console.css";
import { faviconMetadata } from "@/lib/favicon-metadata";
import { THEME_BOOT_SCRIPT } from "@/lib/theme";

const DESCRIPTION = "One long-running agent for your whole company, on the channels you already use.";

// The card a pasted link unfurls into; unfurlers are signed out, so it names no workspace or agent.
export const metadata: Metadata = {
  title: "Puffle",
  description: DESCRIPTION,
  icons: faviconMetadata(process.env),
  openGraph: {
    type: "website",
    siteName: "Puffle",
    title: "Puffle",
    description: DESCRIPTION,
    images: [{ url: "/puffle-logo.png", width: 570, height: 582, alt: "Puffle" }]
  },
  twitter: { card: "summary", title: "Puffle", description: DESCRIPTION, images: ["/puffle-logo.png"] }
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0a0a" }
  ],
  width: "device-width",
  initialScale: 1
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
      <html lang="en" suppressHydrationWarning>
      <head>
        {/* Applies the stored theme before first paint so dark mode never flashes white. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Inter:ital,wght@0,400;0,500;0,600;1,400;1,500&family=Poppins:wght@400;500;600;700&display=swap"
          rel="stylesheet"
        />
      </head>
        <body>
          {/* One tooltip provider for the app, so tooltips share their warm state. */}
          <TooltipProvider>
            <RouteProviders>{children}</RouteProviders>
          </TooltipProvider>
        </body>
      </html>
  );
}
