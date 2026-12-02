import { CloudAuthError } from "./errors.js";
import type { CloudLoginLost } from "./login-lost.js";
import type { CloudCredentials } from "./types.js";

/** A re-login the owner approves from a link, with no terminal. */
export interface ChatRelogin {
  authUrl: string;
  userCode: string | null;
  /** Minutes the link stays valid, when the Console says. */
  validMinutes: number | null;
  /** Settles when the login is approved and stored, refused, or expired. */
  outcome: Promise<ChatReloginOutcome>;
}

export type ChatReloginOutcome =
  | { status: "restored"; userEmail: string | null }
  | { status: "wrong_account"; userEmail: string | null }
  | { status: "expired" }
  | { status: "failed"; cause: string };

/** The default device-login starter; tests replace it. */
export type StartDeviceLogin = (input: {
  consoleUrl: string;
  timeoutSeconds: number;
  acceptCredentials: (credentials: CloudCredentials) => void;
}) => Promise<{
  authUrl?: string;
  userCode?: string;
  expiresInSeconds: number | null;
  complete: () => Promise<{ credentials: CloudCredentials }>;
}>;

const DEFAULT_APPROVAL_SECONDS = 15 * 60;

async function defaultStartDeviceLogin(input: Parameters<StartDeviceLogin>[0]) {
  const { startCloudLogin } = await import("../cli/commands/cloud-auth.js");
  return startCloudLogin(
    { console: input.consoleUrl, json: true, open: false, timeoutSeconds: String(input.timeoutSeconds) },
    { acceptCredentials: input.acceptCredentials },
  );
}

/**
 * Start a Console device login for the owner of a lost login. The approval
 * link goes only to the owner's own chat (the caller's job); the login is
 * stored only when the approving Console account is the one that was lost,
 * so a link approved by anyone else changes nothing.
 */
export async function startChatRelogin(
  lost: CloudLoginLost,
  deps: { startDeviceLogin?: StartDeviceLogin } = {},
): Promise<ChatRelogin> {
  if (!lost.consoleUrl) {
    throw new CloudAuthError(
      "AUTH_REQUIRED",
      "The lost login names no Console address, so no approval link can be made.",
      {
        retryable: false,
      },
    );
  }
  if (!lost.userId && !lost.userEmail) {
    // Fail closed: with no known account, any Console account approving the link would be stored.
    throw new CloudAuthError(
      "CREDENTIALS_INVALID",
      "The lost login names no Console account, so an approval link could restore someone else's login; no link is sent.",
      { retryable: false },
    );
  }
  let rejectedOtherAccount = false;
  let rejectedEmail: string | null = null;
  const started = await (deps.startDeviceLogin ?? defaultStartDeviceLogin)({
    consoleUrl: lost.consoleUrl,
    timeoutSeconds: DEFAULT_APPROVAL_SECONDS,
    acceptCredentials: (credentials) => {
      const sameUser = lost.userId
        ? credentials.user?.id === lost.userId
        : lost.userEmail
          ? credentials.user?.email?.toLowerCase() === lost.userEmail.toLowerCase()
          : false;
      if (!sameUser) {
        rejectedOtherAccount = true;
        rejectedEmail = credentials.user?.email ?? null;
        throw new CloudAuthError(
          "CREDENTIALS_INVALID",
          "The login was approved by another Console account; only the account that was lost can restore it.",
          { retryable: false },
        );
      }
    },
  });
  if (!started.authUrl) {
    throw new CloudAuthError("SERVER_UNAVAILABLE", "The Console started the login without an approval link.", {
      retryable: true,
    });
  }
  const seconds = started.expiresInSeconds ?? null;
  const outcome: Promise<ChatReloginOutcome> = started.complete().then(
    ({ credentials }) => ({ status: "restored" as const, userEmail: credentials.user?.email ?? null }),
    (error: unknown) => {
      // Only the account check above means "another account"; any other refusal keeps its real cause.
      if (rejectedOtherAccount) {
        return { status: "wrong_account" as const, userEmail: rejectedEmail };
      }
      if (error instanceof CloudAuthError && (error.code === "AUTH_PENDING" || error.code === "AUTH_EXPIRED")) {
        return { status: "expired" as const };
      }
      return { status: "failed" as const, cause: error instanceof Error ? error.message : String(error) };
    },
  );
  return {
    authUrl: started.authUrl,
    userCode: started.userCode ?? null,
    validMinutes: seconds ? Math.max(1, Math.round(seconds / 60)) : null,
    outcome,
  };
}
