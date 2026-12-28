import type { Metadata } from "next";
import localFont from "next/font/local";
import "./_fonts/fonts.css";
import "./globals.css";
import { Providers } from "./providers";
import { THEME_BOOT_SCRIPT } from "@/ui/theme";

const inter = localFont({
  src: [
    { path: "./_fonts/inter-latin.woff2", weight: "100 900", style: "normal" },
  ],
  variable: "--font-inter",
  display: "swap",
  adjustFontFallback: false,
  fallback: ["Inter Extended", "Inter Fallback"],
});

const sora = localFont({
  src: [
    { path: "./_fonts/sora-latin.woff2", weight: "500", style: "normal" },
    { path: "./_fonts/sora-latin.woff2", weight: "600", style: "normal" },
    { path: "./_fonts/sora-latin.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-sora",
  display: "swap",
  adjustFontFallback: false,
  fallback: ["Sora Extended", "Sora Fallback"],
});

const plexMono = localFont({
  src: [
    { path: "./_fonts/ibmplexmono-400-latin.woff2", weight: "400", style: "normal" },
    { path: "./_fonts/ibmplexmono-500-latin.woff2", weight: "500", style: "normal" },
  ],
  variable: "--font-plex-mono",
  display: "swap",
  adjustFontFallback: false,
  fallback: ["IBM Plex Mono Extended", "IBM Plex Mono Fallback"],
});

export const metadata: Metadata = {
  title: "Ravi Console",
  description: "Operational console for Ravi Cloud.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html className={`${inter.variable} ${sora.variable} ${plexMono.variable}`} lang="en" suppressHydrationWarning>
      <head>
        {/* Sets data-rv-theme before first paint so a pinned theme doesn't flash. next/script's
            beforeInteractive runs too late for that. React logs a dev-only warning about this tag
            when a not-found or error boundary re-renders the layout on the client. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
