import { handleAuth } from "@workos-inc/authkit-nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { isWorkOSConfigured } from "@/lib/auth/session";
import { isOidcConfigured, oidcModeEnabled } from "@/lib/auth/oidc-config";
import { consoleRedirectUrl } from "@/lib/auth/console-origin";

const handleWorkOSAuth = handleAuth({
  returnPathname: "/projects",
  onError: async ({ request }) => NextResponse.redirect(new URL("/login?auth=error", request.url)),
});

export async function GET(request: NextRequest) {
  if (oidcModeEnabled() && isOidcConfigured()) {
    const { oidcCallback } = await import("@/lib/auth/oidc-routes");
    return oidcCallback(request);
  }
  if (!isWorkOSConfigured()) {
    return NextResponse.redirect(consoleRedirectUrl("/login?auth=missing-config", request.url));
  }

  return handleWorkOSAuth(request);
}
