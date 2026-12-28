import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CloudLoginResume } from "../cli/commands/cloud-auth.js";
import { getRaviStateDir } from "../utils/paths.js";
import { CloudAuthError } from "./errors.js";
import { writeUserOnlyFile } from "./secret-backends.js";
import { readCloudCredentials, readCloudCredentialsForUser, writeCloudCredentials } from "./storage.js";
import { type CloudLoginLost, readCloudLoginLost } from "./login-lost.js";
import { type CloudCredentials, LEGACY_CLOUD_AUTH_USER_ID } from "./types.js";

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
  /**
   * How the approved login is stored: it checks, again and at the moment of writing, that the loss it was approved for
   * is still the recorded one, and it never makes the restored account active over another account that became the
   * saved login meanwhile. A starter that stores nothing itself may ignore it.
   */
  writeCredentials: (credentials: CloudCredentials) => void;
  /** Keep waiting on a login a previous daemon started (no new link). */
  resume?: CloudLoginResume;
}) => Promise<{
  authUrl?: string;
  userCode?: string;
  expiresInSeconds: number | null;
  complete: () => Promise<{ credentials: CloudCredentials }>;
  resume?: CloudLoginResume;
}>;

const DEFAULT_APPROVAL_SECONDS = 15 * 60;

async function defaultStartDeviceLogin(input: Parameters<StartDeviceLogin>[0]) {
  const { startCloudLogin } = await import("../cli/commands/cloud-auth.js");
  return startCloudLogin(
    { console: input.consoleUrl, json: true, open: false, timeoutSeconds: String(input.timeoutSeconds) },
    {
      acceptCredentials: input.acceptCredentials,
      writeCredentials: input.writeCredentials,
      ...(input.resume ? { resume: input.resume } : {}),
    },
  );
}

/**
 * The approval a daemon is waiting on, kept in a user-only file so a daemon
 * that restarts keeps waiting on the same link the owner already has. It
 * holds the device code (a secret until the login is approved): never in
 * chat, NATS or logs.
 */
interface PendingRelogin {
  version: 1;
  lossId: string;
  expiresAt: number;
  resume: CloudLoginResume;
}

export function chatReloginPendingPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "cloud-auth", "relogin-pending.json");
}

function savePending(record: PendingRelogin): void {
  try {
    writeUserOnlyFile(chatReloginPendingPath(), `${JSON.stringify(record)}\n`);
  } catch {
    // no-cause: without the record a restart only loses the wait; the owner still gets a new link later.
  }
}

function readPending(): PendingRelogin | null {
  const path = chatReloginPendingPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as PendingRelogin;
    return parsed?.version === 1 && typeof parsed.lossId === "string" && parsed.resume?.deviceCode ? parsed : null;
  } catch {
    // no-cause: an unreadable record is no pending approval.
    return null;
  }
}

function clearPending(): void {
  rmSync(chatReloginPendingPath(), { force: true });
}

/** The account check shared by a fresh and a resumed approval. */
function accountCheck(lost: CloudLoginLost) {
  const state = { rejectedOtherAccount: false, rejectedEmail: null as string | null };
  const accept = (credentials: CloudCredentials) => {
    // An approval for a loss that another episode replaced (another account's loss was recorded since) no longer applies.
    const current = readCloudLoginLost();
    if (current && current.id !== lost.id) {
      state.rejectedOtherAccount = false;
      throw new CloudAuthError("AUTH_EXPIRED", "This approval no longer applies: the loss it was for was replaced.", {
        retryable: false,
      });
    }
    const sameUser = lost.userId
      ? credentials.user?.id === lost.userId
      : lost.userEmail
        ? credentials.user?.email?.toLowerCase() === lost.userEmail.toLowerCase()
        : false;
    if (!sameUser) {
      state.rejectedOtherAccount = true;
      state.rejectedEmail = credentials.user?.email ?? null;
      throw new CloudAuthError(
        "CREDENTIALS_INVALID",
        "The login was approved by another Console account; only the account that was lost can restore it.",
        { retryable: false },
      );
    }
  };
  return { state, accept };
}

/**
 * The write of an approved login for `lost`. Revalidated here, not only when the approval arrived: the loss may have
 * ended or been replaced since (a logout, another account's loss). The restored account becomes the active one only if
 * nobody else is, or it already is: the check runs after the credentials are written, right before the pointer moves.
 */
function restoredLoginWriter(lost: CloudLoginLost) {
  // The refresh token of the login this writer stored last: a later write of the same login (a renewal while the project
  // default is read) is only the next version of THAT login.
  let lastStoredToken: string | null = null;
  let lastStoredAccount: { id: string | null; email: string | null } | null = null;
  const write = (credentials: CloudCredentials): void => {
    const previousToken = lastStoredToken;
    // The slot the PRECEDING write stored into: a login stored before its user id was known sits in the legacy slot, and its
    // renewal (which names the user) is the next version of THAT one, whatever older login of that user is saved elsewhere.
    const previousSlot = lastStoredAccount?.id ?? LEGACY_CLOUD_AUTH_USER_ID;
    writeCloudCredentials(credentials, process.env, {
      // Revalidated INSIDE the store lock, in the same exclusion as the write: a logout or another account's loss that
      // landed after the approval arrived cannot slip in between the check and the storing. The first write is what ends
      // the loss; a later one belongs to the restored login only while the saved login still is the version stored last
      // (a logout, or a new login of the same account meanwhile, is never written over by a late renewal).
      validate:
        previousToken === null
          ? () => {
              const current = readCloudLoginLost();
              if (!current || current.id !== lost.id) {
                throw new CloudAuthError(
                  "AUTH_EXPIRED",
                  "This approval no longer applies: the loss it was for ended.",
                  {
                    retryable: false,
                  },
                );
              }
            }
          : () => {
              // The predecessor is looked for where the preceding write put it; the token decides.
              const saved = readCloudCredentialsForUser(previousSlot);
              if (!saved || saved.refreshToken !== previousToken) {
                throw new CloudAuthError(
                  "AUTH_EXPIRED",
                  "The restored login was removed or replaced before its renewal was stored; the renewal was not written.",
                  { retryable: false },
                );
              }
            },
      activateIf: (active) => {
        const activeId = active?.user?.id ?? null;
        return !activeId || !credentials.user?.id || activeId === credentials.user.id;
      },
    });
    lastStoredToken = credentials.refreshToken;
    lastStoredAccount = { id: credentials.user?.id ?? null, email: credentials.user?.email ?? null };
  };
  /** Whether the login this writer stored is still a saved login of that account (a logout since, or a refusal that removed it, says no). */
  const stillSaved = (): boolean => {
    // Nothing written through this writer (a completion that stored nothing): there is no login of ours to look for.
    if (!lastStoredAccount) return true;
    const saved =
      (lastStoredAccount.id ? readCloudCredentialsForUser(lastStoredAccount.id) : null) ?? readCloudCredentials();
    if (!saved) return false;
    if (lastStoredAccount.id && saved.user?.id) return saved.user.id === lastStoredAccount.id;
    if (lastStoredAccount.email && saved.user?.email)
      return saved.user.email.toLowerCase() === lastStoredAccount.email.toLowerCase();
    return lastStoredToken !== null && saved.refreshToken === lastStoredToken;
  };
  return Object.assign(write, { stillSaved });
}

/** Whether the restored login is still saved; a look that fails (the store changed under it) is "not shown to be saved", never a thrown outcome. */
function savedAfterApproval(stillSaved: () => boolean): boolean {
  try {
    return stillSaved();
  } catch {
    // no-cause: a failed look cannot confirm the login is saved, so the owner is told it failed (the next look decides); nothing is hidden.
    return false;
  }
}

function trackOutcome(
  complete: () => Promise<{ credentials: CloudCredentials }>,
  state: { rejectedOtherAccount: boolean; rejectedEmail: string | null },
  stillSaved: () => boolean = () => true,
): Promise<ChatReloginOutcome> {
  return complete()
    .then(
      ({ credentials }): ChatReloginOutcome =>
        // "Restored" is said only if the restored login is still saved when the approval ends: a logout or a refusal during
        // what the login does after the write (the project default is read) must not be confirmed to the owner as restored.
        savedAfterApproval(stillSaved)
          ? { status: "restored", userEmail: credentials.user?.email ?? null }
          : { status: "failed", cause: "The restored login is no longer saved on this machine." },
      (error: unknown): ChatReloginOutcome => {
        // Only the account check means "another account"; any other refusal keeps its real cause.
        if (state.rejectedOtherAccount) return { status: "wrong_account", userEmail: state.rejectedEmail };
        if (error instanceof CloudAuthError && (error.code === "AUTH_PENDING" || error.code === "AUTH_EXPIRED")) {
          return { status: "expired" };
        }
        return { status: "failed", cause: error instanceof Error ? error.message : String(error) };
      },
    )
    .finally(clearPending);
}

/**
 * Start a Console device login for the owner of a lost login. The approval
 * link goes only to the owner's own chat (the caller's job); the login is
 * stored only when the approving Console account is the one that was lost,
 * so a link approved by anyone else changes nothing.
 */
export async function startChatRelogin(
  lost: CloudLoginLost,
  deps: { startDeviceLogin?: StartDeviceLogin; now?: () => number } = {},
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
  const { state, accept } = accountCheck(lost);
  const writer = restoredLoginWriter(lost);
  const started = await (deps.startDeviceLogin ?? defaultStartDeviceLogin)({
    consoleUrl: lost.consoleUrl,
    timeoutSeconds: DEFAULT_APPROVAL_SECONDS,
    acceptCredentials: accept,
    writeCredentials: writer,
  });
  if (!started.authUrl) {
    throw new CloudAuthError("SERVER_UNAVAILABLE", "The Console started the login without an approval link.", {
      retryable: true,
    });
  }
  const seconds = started.expiresInSeconds ?? null;
  if (started.resume) {
    savePending({
      version: 1,
      lossId: lost.id,
      expiresAt: (deps.now ?? Date.now)() + (seconds ?? DEFAULT_APPROVAL_SECONDS) * 1000,
      resume: started.resume,
    });
  }
  return {
    authUrl: started.authUrl,
    userCode: started.userCode ?? null,
    validMinutes: seconds ? Math.max(1, Math.round(seconds / 60)) : null,
    outcome: trackOutcome(started.complete, state, writer.stillSaved),
  };
}

/**
 * Keep waiting on the approval link a previous daemon sent for this loss, so
 * a link the owner approves after a restart still restores the login. Null
 * when there is no such approval or it already expired.
 */
export async function resumeChatRelogin(
  lost: CloudLoginLost,
  deps: { startDeviceLogin?: StartDeviceLogin; now?: () => number } = {},
): Promise<{ outcome: Promise<ChatReloginOutcome> } | null> {
  const pending = readPending();
  if (!pending || pending.lossId !== lost.id) return null;
  const now = (deps.now ?? Date.now)();
  if (now >= pending.expiresAt) {
    clearPending();
    return null;
  }
  const { state, accept } = accountCheck(lost);
  const writer = restoredLoginWriter(lost);
  const started = await (deps.startDeviceLogin ?? defaultStartDeviceLogin)({
    consoleUrl: pending.resume.consoleUrl,
    timeoutSeconds: Math.max(1, Math.ceil((pending.expiresAt - now) / 1000)),
    acceptCredentials: accept,
    writeCredentials: writer,
    resume: pending.resume,
  });
  // Wrapped: awaiting a bare promise here would wait for the approval itself.
  return { outcome: trackOutcome(started.complete, state, writer.stillSaved) };
}
