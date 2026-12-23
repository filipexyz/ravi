import { cliOnlyCommandError, requiresRemoteGateway } from "../remote-gateway.js";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ConsoleApiClient,
  consoleInstallationId,
  getMeWithAutoRefresh,
  normalizeConsoleUrl,
  RENEWAL_NOT_WRITTEN,
  refreshCredentialsForStore,
} from "../../cloud-auth/client.js";
import {
  CloudAuthError,
  cloudAuthErrorFromUnknown,
  isCloudAuthError,
  isRetryableCloudAuthError,
  LocalLoginStoreError,
} from "../../cloud-auth/errors.js";
import { readOrCreateInstallationKey } from "../../cloud-auth/installation-key.js";
import { redactCloudAuthPayload } from "../../cloud-auth/redaction.js";
import {
  deleteCloudCredentials,
  deleteCloudCredentialsIfHolding,
  deleteCloudCredentialsOfLogout,
  isSameLoginLineage,
  removeUnreadableLoginOnLogout,
  persistMeIntoCredentials,
  readCloudCredentials,
  readSelectedCloudAuthUserIdStrict,
  readCloudCredentialsForUser,
  type SavedLoginsSnapshot,
  shouldPersistHydratedIdentity,
  readCloudCredentialsWithSnapshot,
  toSafeCloudAuthSession,
  WRITE_NOT_STORED,
  writeCloudCredentials,
  type WriteCloudCredentialsOptions,
} from "../../cloud-auth/storage.js";
import type {
  CloudCredentials,
  ConsoleAuthConfig,
  ConsoleMeResponse,
  DeviceAuthorizationResponse,
} from "../../cloud-auth/types.js";
import { DEFAULT_CONSOLE_URL, LEGACY_CLOUD_AUTH_USER_ID } from "../../cloud-auth/types.js";
import { completeVerificationUri } from "../../cloud-auth/verification-uri.js";
import { openExternal } from "../../link/open-external.js";
import {
  seedInstallConsoleScopeDefaultFromVisibleProjects,
  type ConsoleScopeResolverDeps,
} from "../../console-scope/resolver.js";

export interface CloudLoginOptions {
  console?: string;
  json?: boolean;
  open?: boolean;
  poll?: boolean;
  timeoutSeconds?: string;
  intervalSeconds?: string;
}

export interface CloudWhoamiOptions {
  console?: string;
  json?: boolean;
}

export interface CloudLogoutOptions {
  console?: string;
  json?: boolean;
}

export interface CloudAuthCommandDeps {
  client?: ConsoleApiClient;
  readCredentials?: typeof readCloudCredentials;
  writeCredentials?: typeof writeCloudCredentials;
  deleteCredentials?: typeof deleteCloudCredentials;
  listProjects?: ConsoleScopeResolverDeps["listProjects"];
  openExternal?: (url: string) => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
  /** Millisecond clock for the login poll deadline. Defaults to `Date.now`. */
  clock?: () => number;
  /** Unit interval source for transient backoff jitter. Defaults to `Math.random`. */
  random?: () => number;
  env?: NodeJS.ProcessEnv;
  now?: () => string;
}

/** A device login that was started and waits for the person to approve it in the browser. */
export interface StartedCloudLogin {
  consoleUrl: string;
  authUrl?: string;
  userCode?: string;
  /** Seconds the Console gives to approve, when it says. */
  expiresInSeconds: number | null;
  /** Polls until the login is approved, then stores it. Resolves with the stored login. */
  complete: () => Promise<{ credentials: CloudCredentials; auth: ReturnType<typeof safeAuthConfig> }>;
  /**
   * What another process needs to keep waiting on this same approval (the
   * device code is a secret: keep it in a user-only file, never in chat or logs).
   */
  resume: CloudLoginResume;
}

/** A started device login, enough to keep polling it from another process. */
export interface CloudLoginResume {
  consoleUrl: string;
  installationId: string;
  deviceCode: string;
  config: ConsoleAuthConfig;
  intervalSeconds: number;
}

export interface StartCloudLoginDeps extends CloudAuthCommandDeps {
  /**
   * Checks the approved login before it is stored; throwing refuses it and
   * nothing is written. The chat re-login uses it to accept only the person
   * whose login was lost.
   */
  acceptCredentials?: (credentials: CloudCredentials) => void;
  /** Keep waiting on a login another process started, instead of starting a new one. */
  resume?: CloudLoginResume;
}

/** Whether the saved active login belongs to a different Console account than the one just stored. */
export function isAnotherActiveAccount(active: CloudCredentials | null, stored: CloudCredentials): boolean {
  const activeId = active?.user?.id;
  const storedId = stored.user?.id;
  return Boolean(activeId && storedId && activeId !== storedId);
}

/**
 * Start a Console device login without blocking on it: the approval link
 * comes back at once and `complete()` waits for the approval. `ravi login`
 * and the chat re-login of the daemon both use it.
 */
export async function startCloudLogin(
  options: CloudLoginOptions = {},
  deps: StartCloudLoginDeps = {},
): Promise<StartedCloudLogin> {
  const consoleUrl = normalizeConsoleUrl(deps.resume?.consoleUrl ?? options.console ?? DEFAULT_CONSOLE_URL);
  const client = deps.client ?? new ConsoleApiClient({ consoleUrl });
  const read = deps.readCredentials ?? readCloudCredentials;
  const write = deps.writeCredentials ?? writeCloudCredentials;
  const env = deps.env ?? process.env;
  const existing = read();
  const installationId =
    deps.resume?.installationId ??
    (existing?.consoleUrl === consoleUrl ? existing.installationId : crypto.randomUUID());
  const config = deps.resume?.config ?? (await client.getAuthConfig());
  const deviceAuth: DeviceAuthorizationResponse = deps.resume
    ? {
        deviceCode: deps.resume.deviceCode,
        userCode: "",
        verificationUri: "",
        verificationUriComplete: "",
        expiresIn: null,
        interval: deps.resume.intervalSeconds,
      }
    : await client.startDeviceAuthorization(config);
  const authUrl = deps.resume ? undefined : resolveAuthorizeUrl(deviceAuth, config);
  const intervalSeconds = parsePositiveNumber(
    options.intervalSeconds,
    deviceAuth.interval ?? numberFrom(config.interval) ?? 5,
  );
  const complete = async () => {
    const credentials = await exchangeUntilComplete({
      client,
      installationId,
      config,
      deviceCode: deviceAuth.deviceCode,
      existing,
      poll: options.poll !== false,
      timeoutSeconds: parsePositiveNumber(options.timeoutSeconds, 300),
      intervalSeconds,
      installation: localInstallationMetadata(env),
      sleep: deps.sleep ?? sleep,
      clock: deps.clock ?? Date.now,
      random: deps.random ?? Math.random,
    });
    const hydrated = await hydrateLoginIdentity(client, credentials);
    deps.acceptCredentials?.(hydrated);
    write(hydrated);
    // A login that was stored without becoming the active one (another account is active: a chat approval for a lost
    // account) must not choose the project default the ACTIVE account's agents will fall back to.
    const activeNow = (deps.readCredentials ?? readCloudCredentials)();
    if (isAnotherActiveAccount(activeNow, hydrated)) {
      return { credentials: hydrated, auth: safeAuthConfig(config, deviceAuth) };
    }
    await seedInstallConsoleScopeDefaultFromVisibleProjects(
      { consoleUrl: hydrated.consoleUrl, credentials: hydrated },
      {
        client,
        readCredentials: () => hydrated,
        writeCredentials: write,
        deleteCredentials: deps.deleteCredentials ?? deleteCloudCredentials,
        listProjects: deps.listProjects,
        env,
      },
    );
    return { credentials: hydrated, auth: safeAuthConfig(config, deviceAuth) };
  };
  return {
    consoleUrl,
    ...(authUrl ? { authUrl } : {}),
    ...(deviceAuth.userCode ? { userCode: deviceAuth.userCode } : {}),
    expiresInSeconds: numberFrom(deviceAuth.expiresIn) ?? numberFrom(config.expiresIn) ?? null,
    complete,
    resume: { consoleUrl, installationId, deviceCode: deviceAuth.deviceCode, config, intervalSeconds },
  };
}

export async function runLogin(options: CloudLoginOptions = {}, deps: CloudAuthCommandDeps = {}) {
  const started = await startCloudLogin(options, deps);
  const { consoleUrl, authUrl, userCode } = started;
  const openBrowser = options.open !== false;

  if (authUrl && openBrowser) {
    try {
      await (deps.openExternal ?? openExternal)(authUrl);
    } catch {
      // Fallback URL/code is still printed below for headless or blocked browser launches.
    }
  }

  if (!options.json) {
    printLoginStart({ consoleUrl, authUrl, userCode, openBrowser });
  }

  const { credentials: hydrated, auth } = await started.complete();

  const payload = {
    success: true,
    session: toSafeCloudAuthSession(hydrated),
    auth,
  };
  printPayload(payload, options.json, () => {
    const label = hydrated.user?.email ?? hydrated.user?.name ?? hydrated.user?.displayName ?? "Ravi Cloud";
    console.log(`✓ Logged in to ${hydrated.consoleUrl} as ${label}`);
    console.log("Run `ravi whoami` to inspect the linked CLI session.");
  });
  return payload;
}

export async function runWhoami(options: CloudWhoamiOptions = {}, deps: CloudAuthCommandDeps = {}) {
  const read = deps.readCredentials ?? readCloudCredentials;
  const write = deps.writeCredentials ?? writeCloudCredentials;
  const del = deps.deleteCredentials ?? deleteCloudCredentials;
  const credentials = requireStoredCredentials(read(), options.console);
  const client = deps.client ?? new ConsoleApiClient({ consoleUrl: credentials.consoleUrl });
  const result = await getMeWithAutoRefresh({
    client,
    credentials,
    write,
    delete: del,
  });
  const hydrated = persistMeIntoCredentials(result.credentials, result.me);
  if (shouldPersistHydratedIdentity(result.credentials, hydrated)) {
    // The identity is saved only while the active login is still THIS one (the one read at the start, or its renewal), decided
    // under the store lock before anything is stored: a login another terminal made the active one meanwhile (another account,
    // or a new login of the same one) keeps the selection and its slot, and a selection that cannot be read stores nothing.
    write(hydrated, process.env, {
      continues: {
        refreshTokens: [credentials.refreshToken, result.credentials.refreshToken],
        ...(credentials.loginId ? { loginId: credentials.loginId } : {}),
      },
      writeIf: (active, context) =>
        !context.readFailed &&
        active !== null &&
        (isSameLoginLineage(active, credentials) || isSameLoginLineage(active, result.credentials)),
    });
  }
  const session = mergeMeIntoSession(hydrated, result.me);
  const payload = { success: true, authenticated: true, session };
  printPayload(payload, options.json, () => printWhoami(session));
  return payload;
}

/** The slot a logout's renewal would take holds another login: it is not written over (see `runLogout`). */
class SlotTakenByAnotherLogin extends Error {
  constructor() {
    super("The saved login in this slot is not the one being logged out; the renewal was not written.");
  }
}

export async function runLogout(options: CloudLogoutOptions = {}, deps: CloudAuthCommandDeps = {}) {
  const read = deps.readCredentials ?? readCloudCredentials;
  const del = deps.deleteCredentials ?? deleteCloudCredentials;
  // What is saved when the logout begins, taken before its login is read: a login saved before `loginId` existed has no name
  // its renewal could carry, so the removal later tells a renewal (a saved login with no name that is new or changed since
  // now) from another account saved before this version (unchanged). The snapshot is taken in one step with the login, under the
  // store lock: without the lock the logout stops here (a stand-in reader given by a test is the only path with no snapshot, and
  // it counts everything as new).
  let savedBefore: SavedLoginsSnapshot | undefined;
  let credentials: CloudCredentials | null;
  try {
    if (deps.readCredentials) {
      credentials = read();
    } else {
      // The login and the snapshot are read in one step under the store lock: a renewal being saved by another process is seen
      // whole (before it or after it), never half done.
      const readOnce = readCloudCredentialsWithSnapshot();
      credentials = readOnce.credentials;
      savedBefore = readOnce.before;
    }
  } catch (error) {
    const cloudError = cloudAuthErrorFromUnknown(error);
    // A selection that exists and cannot be read is not "invalid credentials": nothing is removed on that evidence, the
    // command stops with the error that says what to do (the code is the catalog's, the class is the mark).
    if (cloudError.code !== "CREDENTIALS_INVALID" || cloudError instanceof LocalLoginStoreError) {
      throw cloudError;
    }
    // With nothing selected the login that could not be read is the legacy one (the logout reaches it): the removal that is
    // told must be of that file, not of nothing.
    let keptValid = false;
    if (deps.deleteCredentials) {
      del();
    } else {
      // One decision under the store lock (see `removeUnreadableLoginOnLogout`): nothing that reads now is removed, and with nothing
      // selected only the copy that cannot be read goes. When nothing could be removed the command says so (the error stays).
      const removal = removeUnreadableLoginOnLogout();
      if (removal === "readable-now") {
        throw new CloudAuthError(
          "SERVER_UNAVAILABLE",
          "The saved login changed while it was being logged out; nothing was removed. Run `ravi logout` again.",
          { retryable: true, cause: cloudError },
        );
      }
      if (removal === "nothing-removed") throw cloudError;
      // The copy that could not be read is gone, but another copy of the same login is still saved (or the secret store could not
      // be asked): this machine is not logged out, and a script that reads only the exit code must not take it for a logout that worked.
      keptValid = removal === "removed-kept-valid";
    }
    const payload = {
      success: !keptValid,
      loggedOut: !keptValid,
      consoleUrl: normalizeConsoleUrl(options.console ?? DEFAULT_CONSOLE_URL),
      revoked: false,
      localRemoval: keptValid ? ("incomplete" as const) : ("removed" as const),
      ...(keptValid ? { incompleteReason: "valid-kept" as const } : {}),
      revokeError: toSafeCloudLogoutError(cloudError),
    };
    printPayload(payload, options.json, () => {
      console.log(
        keptValid
          ? "Local removal incomplete: a saved login that could not be read was removed, but the logout cannot confirm that no other copy of this login is left (one is still saved, or the secret store could not be asked). Run `ravi logout` again to log it out."
          : "Invalid Ravi Cloud credentials were removed locally.",
      );
      console.log(`Console revoke did not complete: ${cloudError.code}`);
    });
    if (keptValid) process.exitCode = 1;
    return payload;
  }

  if (!credentials || (options.console && normalizeConsoleUrl(options.console) !== credentials.consoleUrl)) {
    const payload = {
      success: true,
      loggedOut: false,
      consoleUrl: normalizeConsoleUrl(options.console ?? DEFAULT_CONSOLE_URL),
      revoked: false,
      localRemoval: "none-found" as const,
    };
    printPayload(payload, options.json, () => {
      console.log("No Ravi Cloud CLI credentials are stored locally.");
    });
    return payload;
  }

  const client = deps.client ?? new ConsoleApiClient({ consoleUrl: credentials.consoleUrl });
  const readToken = credentials.refreshToken;
  const loggedOut = credentials;
  // A renewal made only so the logout can be sent never takes the active login from another account that became active while
  // the request was out: its login is written (and removed right after) and the pointer stays where the person put it.
  const write =
    deps.writeCredentials ??
    ((renewed: CloudCredentials, env?: NodeJS.ProcessEnv, writeOptions?: WriteCloudCredentialsOptions) => {
      try {
        const answer: unknown = writeCloudCredentials(renewed, env, {
          ...writeOptions,
          // The renewal is written only over its own login: the slot it would take holds a login of someone else (another
          // login with no id took the single legacy slot meanwhile) and that login is never overwritten by a logout.
          validate: () => {
            writeOptions?.validate?.();
            const slot = renewed.user?.id?.trim() || LEGACY_CLOUD_AUTH_USER_ID;
            const holder = readCloudCredentialsForUser(slot, env);
            if (holder) {
              if (!isSameLoginLineage(holder, loggedOut)) throw new SlotTakenByAnotherLogin();
              return;
            }
            // A slot that reads as nothing is empty or refused (a cancelled prompt, a refused lookup of the secret store). When
            // the selection names it, a login lives there that this command cannot confirm is its own: it is never written over.
            let selected: string | null;
            try {
              selected = readSelectedCloudAuthUserIdStrict(env);
            } catch {
              // no-cause: a selection that cannot be read leaves the occupant unconfirmed, and nothing is written over it.
              throw new SlotTakenByAnotherLogin();
            }
            if (selected === slot) throw new SlotTakenByAnotherLogin();
          },
          activateIf: (active, context) => {
            if (writeOptions?.activateIf && !writeOptions.activateIf(active, context)) return false;
            // A selection that exists but whose login could not be read (an error, a refused lookup) is not "no active login":
            // the renewal made for the logout never takes it.
            if (!active) return context.pointerActiveUserId === null && !context.readFailed;
            if (active.refreshToken === readToken || active.refreshToken === renewed.refreshToken) return true;
            return isSameLoginLineage(active, renewed);
          },
        });
        // The store judged the renewal under its lock and stored nothing (the slot holds another login): kept, not stored.
        return answer === WRITE_NOT_STORED ? RENEWAL_NOT_WRITTEN : undefined;
      } catch (error) {
        // Not written: the renewal is kept in this process only so the logout can be sent with it.
        if (error instanceof SlotTakenByAnotherLogin) return RENEWAL_NOT_WRITTEN;
        throw error;
      }
    });
  let revoked = false;
  let revokeError: ReturnType<typeof toSafeCloudLogoutError> | null = null;
  let logoutCredentials = credentials;
  // Saved logins this command removed itself before the removal below runs: the refusal of its own renewal removes the login it
  // refused. That is a removal made here, said as removed, and the empty slot it leaves is no sign that the login moved.
  const removedByRefusal = new Set<string>();
  const deleteIfHolding =
    del === deleteCloudCredentials
      ? (refreshToken: string) => {
          const outcome = deleteCloudCredentialsIfHolding(refreshToken);
          if (outcome === "removed" || outcome === "removed-inactive") removedByRefusal.add(refreshToken);
          return outcome;
        }
      : undefined;
  let localRemoval: "removed" | "none-found" | "incomplete" = "removed";
  let incompleteReason: "names-nothing" | "may-be-renewal" | "unconfirmed" | null = null;
  let unselectedLegacy = false;
  try {
    await client.logout(
      { refreshToken: logoutCredentials.refreshToken, installationId: logoutCredentials.installationId },
      logoutCredentials.accessToken,
    );
    revoked = true;
  } catch (error) {
    if (isCloudAuthError(error) && error.code === "AUTH_EXPIRED") {
      try {
        logoutCredentials = await refreshCredentialsForStore({
          client,
          credentials,
          // Only the login being logged out is "the saved login" for this renewal: another login saved meanwhile (another
          // account, or one with no id next to ours) is never taken for it, renewed or logged out in its place.
          read: () => {
            const saved = read();
            return saved && isSameLoginLineage(saved, credentials) ? saved : null;
          },
          write,
          delete: del,
          ...(deleteIfHolding ? { deleteIfHolding } : {}),
          // The login is being logged out on purpose: its loss is not news for the owner, and no approval link is made for it.
          onLoginLost: () => {},
        });
        await client.logout(
          { refreshToken: logoutCredentials.refreshToken, installationId: logoutCredentials.installationId },
          logoutCredentials.accessToken,
        );
        revoked = true;
      } catch (refreshOrLogoutError) {
        revokeError = toSafeCloudLogoutError(refreshOrLogoutError);
      }
    } else {
      revokeError = toSafeCloudLogoutError(error);
    }
  } finally {
    // Only the login this command logged out is removed: the one it read and, if a renewal replaced it, the renewed one. A
    // refusal of the renewal may already have removed it and promoted another saved account; that account is not this
    // command's to remove. (A stand-in store given by a caller keeps its single removal.)
    // The removal is decided under one store lock and does not end while a saved login of this account is left: a busy store,
    // a removal the secret store refuses or a login another process saved meanwhile is a retryable error, never a
    // "removed" with the login still saved.
    if (del === deleteCloudCredentials) {
      const outcome = deleteCloudCredentialsOfLogout({
        refreshTokens: [credentials.refreshToken, logoutCredentials.refreshToken],
        userId: logoutCredentials.user?.id ?? credentials.user?.id,
        userEmail: logoutCredentials.user?.email ?? credentials.user?.email,
        loginId: logoutCredentials.loginId ?? credentials.loginId,
        before: savedBefore,
        removedMeanwhile: [...removedByRefusal],
      });
      localRemoval = outcome.ambiguousKept
        ? "incomplete"
        : outcome.removed > 0 || removedByRefusal.size > 0
          ? "removed"
          : "none-found";
      incompleteReason = outcome.ambiguousReason;
      unselectedLegacy = outcome.unselectedLegacy;
    } else {
      del();
    }
  }

  // Two separate facts: the Console session (`revoked`) and the saved login of this machine (`localRemoval`). A login kept because
  // nothing proves it is the one logged out is said, never counted as removed.
  // A removal that is not complete is not a success: a script that reads only the exit code must not take a login still saved
  // for a logout that worked (the text and `localRemoval` say which login was kept).
  const payload = {
    success: localRemoval !== "incomplete",
    loggedOut: localRemoval !== "incomplete",
    consoleUrl: credentials.consoleUrl,
    revoked,
    localRemoval,
    ...(localRemoval === "incomplete" && incompleteReason ? { incompleteReason } : {}),
    ...(unselectedLegacy ? { unselectedLogin: true } : {}),
    ...(revokeError ? { revokeError } : {}),
  };
  printPayload(payload, options.json, () => {
    if (localRemoval === "removed") console.log(`✓ Ravi Cloud credentials removed for ${credentials.consoleUrl}`);
    else if (localRemoval === "none-found")
      console.log(`No saved login of this account was left to remove for ${credentials.consoleUrl}`);
    else
      console.log(
        incompleteReason === "unconfirmed"
          ? "Local removal incomplete: a saved login could not be read, so the logout cannot confirm that nothing of this login is left. Run `ravi whoami` to see which login is active; run `ravi logout` again only if that login is yours."
          : "Local removal incomplete: a saved login that may be this one (renewed by another process, or saved with no name) was kept, or this one moved where the logout could not look, so the logout cannot confirm that nothing of this login is left on this machine. Run `ravi whoami` to see which login is active; run `ravi logout` again only if that login is yours.",
      );
    if (unselectedLegacy)
      console.log(
        "A login that is still saved on this machine is not selected (it may name no account, or it was never selected again). Run `ravi logout` to log it out, or `ravi login` to sign in again.",
      );
    console.log(
      revoked ? "Console session: revoked" : `Console revoke did not complete: ${revokeError?.code ?? "UNKNOWN"}`,
    );
  });
  if (localRemoval === "incomplete") process.exitCode = 1;
  return payload;
}

function toSafeCloudLogoutError(error: unknown): { code: CloudAuthError["code"]; status?: number } {
  const cloudError = cloudAuthErrorFromUnknown(error);
  return {
    code: cloudError.code,
    ...(cloudError.status !== undefined ? { status: cloudError.status } : {}),
  };
}

export async function runCloudAuthRootCommand<T>(
  _asJson: boolean | undefined,
  fn: () => Promise<T>,
  op = "login",
): Promise<T> {
  // The operator's Console login belongs to the host terminal, never a runtime turn.
  if (requiresRemoteGateway(process.env)) throw cliOnlyCommandError(op);
  return fn();
}

async function hydrateLoginIdentity(
  client: ConsoleApiClient,
  credentials: CloudCredentials,
): Promise<CloudCredentials> {
  if (credentials.user?.id && credentials.organization?.id) return credentials;
  try {
    const me = await client.me(credentials.accessToken);
    return persistMeIntoCredentials(credentials, me);
  } catch {
    return credentials;
  }
}

function requireStoredCredentials(credentials: CloudCredentials | null, consoleUrl?: string): CloudCredentials {
  if (!credentials) {
    throw new CloudAuthError("AUTH_REQUIRED", "No Ravi Cloud CLI credentials found. Run `ravi login`.");
  }
  if (consoleUrl && normalizeConsoleUrl(consoleUrl) !== credentials.consoleUrl) {
    throw new CloudAuthError(
      "AUTH_REQUIRED",
      `No Ravi Cloud CLI credentials found for ${normalizeConsoleUrl(consoleUrl)}.`,
    );
  }
  return credentials;
}

async function exchangeUntilComplete(input: {
  client: ConsoleApiClient;
  installationId: string;
  config: ConsoleAuthConfig;
  deviceCode: string;
  existing: CloudCredentials | null;
  poll: boolean;
  timeoutSeconds: number;
  intervalSeconds: number;
  installation: NonNullable<Parameters<ConsoleApiClient["exchange"]>[0]["installation"]>;
  sleep: (ms: number) => Promise<void>;
  clock: () => number;
  random: () => number;
}): Promise<CloudCredentials> {
  const deadline = input.clock() + input.timeoutSeconds * 1000;
  const intervalMs = input.intervalSeconds * 1000;
  let transientAttempt = 0;
  const providerToken: { accessToken?: string } = {};

  while (true) {
    try {
      const credentials = await exchangeDeviceCredentials({ ...input, providerToken });
      return {
        ...credentials,
        createdAt: input.existing?.createdAt ?? credentials.createdAt,
      };
    } catch (error) {
      if (!isCloudAuthError(error) || !isRetryableCloudAuthError(error) || !input.poll || input.clock() >= deadline) {
        throw error;
      }
      if (error.code === "AUTH_PENDING") {
        await input.sleep(intervalMs);
        continue;
      }
      transientAttempt += 1;
      const delayMs = transientRetryDelayMs({
        attempt: transientAttempt,
        intervalMs,
        retryAfterMs: error.retryAfterMs,
        random: input.random,
      });
      if (input.clock() + delayMs >= deadline) throw error;
      await input.sleep(delayMs);
    }
  }
}

const TRANSIENT_BACKOFF_CAP_MS = 60_000;
const TRANSIENT_JITTER_RATIO = 0.25;
const RETRY_AFTER_JITTER_RATIO = 0.1;

/**
 * Exponential backoff with jitter for RATE_LIMITED and SERVER_UNAVAILABLE.
 * A positive Retry-After is the floor: jitter may wait longer, never shorter.
 */
function transientRetryDelayMs(input: {
  attempt: number;
  intervalMs: number;
  retryAfterMs?: number;
  random: () => number;
}): number {
  const roll = unitInterval(input.random);
  const retryAfterMs = input.retryAfterMs;
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return retryAfterMs + Math.floor(retryAfterMs * RETRY_AFTER_JITTER_RATIO * roll);
  }
  const exponent = Math.min(16, Math.max(0, input.attempt - 1));
  const exponential = Math.min(input.intervalMs * 2 ** exponent, TRANSIENT_BACKOFF_CAP_MS);
  return exponential + Math.floor(exponential * TRANSIENT_JITTER_RATIO * roll);
}

function unitInterval(random: () => number): number {
  const value = random();
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

async function exchangeDeviceCredentials(input: {
  client: ConsoleApiClient;
  installationId: string;
  config: ConsoleAuthConfig;
  deviceCode: string;
  installation: NonNullable<Parameters<ConsoleApiClient["exchange"]>[0]["installation"]>;
  /** Provider token kept across poll retries: the device code is single-use once the provider grants it. */
  providerToken: { accessToken?: string };
}) {
  if (input.config.mode === "console_device" || !input.config.endpoints?.token) {
    return input.client.exchange({
      installationId: input.installationId,
      deviceCode: input.deviceCode,
      installation: input.installation,
    });
  }

  input.providerToken.accessToken ??= (await input.client.pollDeviceToken(input.config, input.deviceCode)).accessToken;
  return input.client.exchange({
    installationId: input.installationId,
    workosAccessToken: input.providerToken.accessToken,
    installation: input.installation,
  });
}

function mergeMeIntoSession(credentials: CloudCredentials, me: ConsoleMeResponse) {
  return {
    consoleUrl: credentials.consoleUrl,
    user: me.user ?? credentials.user ?? null,
    organization: me.organization ?? me.org ?? credentials.organization ?? null,
    installation: {
      id: consoleInstallationId(me) ?? credentials.installationId,
    },
    scopes: me.scopes ?? credentials.scopes,
    accessTokenExpiresAt: me.accessTokenExpiresAt ?? me.expiresAt ?? credentials.accessTokenExpiresAt,
    refreshTokenExpiresAt: me.refreshTokenExpiresAt ?? credentials.refreshTokenExpiresAt ?? null,
  };
}

function safeAuthConfig(
  config: ConsoleAuthConfig,
  deviceAuth?: {
    verificationUriComplete?: string;
    verificationUri?: string;
    userCode?: string;
    expiresIn?: number | null;
    interval?: number | null;
  },
): Record<string, unknown> {
  const authorizationUrl = resolveAuthorizeUrl(deviceAuth, config);
  return redactCloudAuthPayload({
    provider: config.provider ?? null,
    authorizationUrl,
    verificationUriComplete: authorizationUrl,
    verificationUri: authorizationUrl,
    userCode: firstString(deviceAuth?.userCode, config.userCode),
    expiresIn: deviceAuth?.expiresIn ?? config.expiresIn ?? null,
    interval: deviceAuth?.interval ?? config.interval ?? null,
  });
}

function resolveAuthorizeUrl(
  deviceAuth:
    | {
        verificationUriComplete?: string;
        verificationUri?: string;
        userCode?: string;
      }
    | undefined,
  config: ConsoleAuthConfig,
): string | undefined {
  const userCode = firstString(deviceAuth?.userCode, config.userCode);
  const candidate = firstString(
    deviceAuth?.verificationUriComplete,
    config.verificationUriComplete,
    config.authorizationUrl,
    config.authUrl,
    config.loginUrl,
    deviceAuth?.verificationUri,
    config.verificationUri,
    config.verificationUrl,
  );
  if (!candidate) return undefined;
  return userCode ? completeVerificationUri(candidate, userCode) : candidate;
}

function printLoginStart(input: {
  consoleUrl: string;
  authUrl?: string;
  userCode?: string;
  openBrowser: boolean;
}): void {
  console.log(`Ravi Cloud login: ${input.consoleUrl}`);
  if (input.openBrowser && input.authUrl) console.log("Opening browser for authentication...");
  if (input.authUrl) console.log(`Verification URL: ${input.authUrl}`);
  if (input.userCode) console.log(`Code: ${input.userCode}`);
}

function printWhoami(session: ReturnType<typeof mergeMeIntoSession>): void {
  const user = session.user?.email ?? session.user?.name ?? session.user?.displayName ?? "unknown user";
  const org = session.organization?.name ?? session.organization?.slug ?? session.organization?.id ?? "no organization";
  console.log(`Console: ${session.consoleUrl}`);
  console.log(`User: ${user}`);
  console.log(`Organization: ${org}`);
  console.log(`Installation: ${session.installation.id}`);
  console.log(`Scopes: ${session.scopes.length ? session.scopes.join(", ") : "-"}`);
  console.log(`Access token expires: ${session.accessTokenExpiresAt ?? "-"}`);
}

function printPayload(payload: unknown, asJson: boolean | undefined, printHuman: () => void): void {
  if (asJson) {
    console.log(JSON.stringify(redactCloudAuthPayload(payload), null, 2));
    return;
  }
  printHuman();
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function numberFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parsePositiveNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function localInstallationMetadata(env: NodeJS.ProcessEnv) {
  return {
    name: env.RAVI_CLI_INSTALLATION_NAME || hostname(),
    hostname: hostname(),
    platform: `${process.platform}-${process.arch}`,
    raviVersion: env.RAVI_VERSION || env.npm_package_version,
    machineFingerprint: readOrCreateInstallationKey(env),
  };
}
