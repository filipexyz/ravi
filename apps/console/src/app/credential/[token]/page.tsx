import type { Metadata } from "next";

import { ConsoleAuthBoundary } from "@/components/auth-boundary";
import { CredentialIntakeScreen } from "@/features/credentials/credential-intake-screen";
import { getConsoleAuthState } from "@/lib/auth/session";
import { credentialPageForViewer } from "@/server/credentials/viewer";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Enviar credencial",
  // Keeps the token out of Referer for other sites.
  referrer: "same-origin",
  robots: { index: false, follow: false },
};

type CredentialTokenPageProps = {
  params: Promise<{ token: string }>;
};

// Opening this page changes nothing: chat apps fetch links to build previews,
// and a removed member's still-valid session must not get the membership back.
// Only the signed-in recipient can submit, and the value is encrypted in the browser.
export default async function CredentialTokenPage({ params }: CredentialTokenPageProps) {
  const { token } = await params;
  const auth = await getConsoleAuthState();
  const state = await credentialPageForViewer({ auth, token });

  return (
    <ConsoleAuthBoundary initialAuth={auth.initialAuth} mode={auth.mode}>
      <CredentialIntakeScreen state={state} token={token} />
    </ConsoleAuthBoundary>
  );
}
