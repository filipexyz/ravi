import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateCloudAuthState, installCloudAuthTestState } from "../test/cloud-auth-state.js";
import { resolveCachedContactForConsoleUser, writeCachedActorBinding } from "./actor-bindings.js";
import { CloudAuthError } from "./errors.js";
import { getInstallationKeyPath, readOrCreateInstallationKey } from "./installation-key.js";
import { detectCloudAuthBackends, getCloudUserCredentialsPath, selectCloudAuthBackend } from "./secret-backends.js";
import {
  deleteCloudCredentials,
  deleteCloudCredentialsOfLogout,
  getActiveCloudAuthPointerPath,
  getActiveCloudCredentialsPath,
  getCloudAuthDir,
  getCloudAuthUsersDir,
  getCloudCredentialsPath,
  isSameLoginLineage,
  listCloudAuthUserIds,
  localLockFailureOf,
  localSelectionFailureOf,
  persistMeIntoCredentials,
  readActiveCloudAuthUserId,
  readCloudCredentials,
  readCloudCredentialsForUser,
  readSelectedCloudAuthUserIdStrict,
  shouldPersistHydratedIdentity,
  toSafeCloudAuthSession,
  writeCloudCredentials,
} from "./storage.js";
import type { CloudCredentials } from "./types.js";

installCloudAuthTestState();

describe("what kind of failure kept the lock file from being opened", () => {
  const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });
  // `acquireStoreWriteLock` wraps the cause of the open in a retryable error of its own, which says nothing of the kind.
  const wrapped = (code: string) =>
    new CloudAuthError("SERVER_UNAVAILABLE", "The lock file of the saved logins cannot be opened", {
      retryable: true,
      cause: errno(code),
    });

  it("a lock file this user cannot open, or that is not a file, stays so until it is fixed", () => {
    for (const code of ["EACCES", "EPERM", "EISDIR", "ELOOP", "EROFS"]) {
      expect(localLockFailureOf(wrapped(code))).toBe("lockfile");
    }
  });

  it("a failure of the open that passes can be repeated", () => {
    for (const code of ["EIO", "EMFILE", "ENFILE", "EAGAIN", "EBUSY", "EINTR"]) {
      expect(localLockFailureOf(wrapped(code))).toBe("transient");
    }
  });
});

describe("COR-N5: the order of the reasons a removal cannot be complete (names-nothing, then unconfirmed, then may-be-renewal)", () => {
  // The logged-out login names no account and no e-mail; what was saved when its logout began is an empty record, so every
  // saved login with no name of its own that is not the target counts as new.
  const target = { refreshTokens: ["refresh-target"], userId: undefined, before: { slots: {} } };
  const candidate = (slot: string) =>
    writeCloudCredentials(makeCredentials({ user: { id: slot }, refreshToken: `refresh-${slot}` }), process.env, {
      activateIf: () => false,
    });
  // A slot that cannot be read: a login saved there, then its file made unreadable.
  const unreadable = (slot: string) => {
    candidate(slot);
    writeFileSync(getCloudUserCredentialsPath(getCloudAuthUsersDir(), slot), "{broken", { mode: 0o600 });
  };
  const reason = (): string | null => deleteCloudCredentialsOfLogout(target).ambiguousReason;

  it("a login that may be a renewal alone: may-be-renewal (control)", () => {
    candidate("user-z");
    expect(reason()).toBe("may-be-renewal");
  });

  it("a slot that cannot be read and a login that may be a renewal, in both orders of the slots: unconfirmed", () => {
    unreadable("user-a");
    candidate("user-z");
    expect(reason()).toBe("unconfirmed");
  });

  it("the same with the slots the other way round: unconfirmed", () => {
    candidate("user-a");
    unreadable("user-z");
    expect(reason()).toBe("unconfirmed");
  });

  it("a saved login that names nothing and a login that may be a renewal: names-nothing", () => {
    writeCloudCredentials(makeCredentials({ user: undefined, refreshToken: "refresh-nameless" }), process.env, {
      activateIf: () => false,
    });
    candidate("user-z");
    expect(reason()).toBe("names-nothing");
  });

  it("a saved login that names nothing and a slot that cannot be read: names-nothing", () => {
    writeCloudCredentials(makeCredentials({ user: undefined, refreshToken: "refresh-nameless" }), process.env, {
      activateIf: () => false,
    });
    unreadable("user-z");
    expect(reason()).toBe("names-nothing");
  });
});

describe("what kind of failure kept the selection from being read", () => {
  const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

  it("a selection that does not parse or names nobody is permanent until it is saved again", () => {
    expect(localSelectionFailureOf(new SyntaxError("Unexpected token"))).toBe("unreadable");
    expect(localSelectionFailureOf(new CloudAuthError("CREDENTIALS_INVALID", "not readable"))).toBe("unreadable");
  });

  it("a file this user cannot open is permanent until the access is restored", () => {
    for (const code of ["EACCES", "EPERM", "EROFS", "EISDIR", "ELOOP", "ENAMETOOLONG"]) {
      expect(localSelectionFailureOf(errno(code))).toBe("denied");
    }
  });

  it("a read that failed for a reason that passes, and one of unknown kind, can be repeated (the logout changed nothing)", () => {
    for (const code of ["EIO", "EAGAIN", "EBUSY", "EINTR", "ETIMEDOUT", "EMFILE", "ENFILE", "ENOMEM"]) {
      expect(localSelectionFailureOf(errno(code))).toBe("transient");
    }
    expect(localSelectionFailureOf(errno("EWHATEVER"))).toBe("transient");
    expect(localSelectionFailureOf(new Error("no code"))).toBe("transient");
    expect(localSelectionFailureOf("a string")).toBe("transient");
  });
});

it("restores the enclosing state and backend after a cloud auth fixture", () => {
  const outerDir = getCloudAuthDir();
  const cases: NodeJS.ProcessEnv[] = [
    { RAVI_STATE_DIR: outerDir, RAVI_CLOUD_AUTH_BACKEND: "keychain" },
    { RAVI_STATE_DIR: "", RAVI_CLOUD_AUTH_BACKEND: "" },
    {},
  ];
  for (const initial of cases) {
    const env = { ...initial };
    const restore = isolateCloudAuthState(env);
    const dir = env.RAVI_STATE_DIR;
    try {
      expect(dir).toBeTruthy();
      expect(dir).not.toBe(initial.RAVI_STATE_DIR);
      expect(env.RAVI_CLOUD_AUTH_BACKEND).toBe("file");
    } finally {
      restore();
    }
    expect(env).toStrictEqual(initial);
    expect(existsSync(dir!)).toBe(false);
  }
});

describe("cloud auth credential storage", () => {
  it("writes per-user file credentials with 0700 directories and 0600 files", () => {
    const credentials = makeCredentials({ user: { id: "user_alice", email: "alice@example.com" } });

    writeCloudCredentials(credentials);

    expect(statSync(getCloudAuthDir()).mode & 0o777).toBe(0o700);
    expect(statSync(getCloudAuthUsersDir()).mode & 0o777).toBe(0o700);
    expect(statSync(join(getCloudAuthUsersDir(), "user_alice")).mode & 0o777).toBe(0o700);
    expect(statSync(getActiveCloudCredentialsPath()!).mode & 0o777).toBe(0o600);
    expect(statSync(getActiveCloudAuthPointerPath()).mode & 0o777).toBe(0o600);
    expect(readActiveCloudAuthUserId()).toBe("user_alice");
    expect(readCloudCredentials()).toEqual(credentials);
    expect(existsSync(getCloudCredentialsPath())).toBe(false);
  });

  it("keeps the name of a login on disk and tells a renewal from another login of the same machine by it, never by installation or date", () => {
    const a = makeCredentials({ user: { email: "a@example.com" }, loginId: "login-a" });
    // The same installation and the same `createdAt` (a new login copies both from the login saved next to it), another login.
    const b = { ...a, refreshToken: "refresh-b", accessToken: "access-b", loginId: "login-b" };
    const renewalOfA = { ...a, refreshToken: "refresh-a-2", accessToken: "access-a-2" };
    writeCloudCredentials(a);
    expect(readCloudCredentials()?.loginId).toBe("login-a");
    expect(isSameLoginLineage(renewalOfA, a)).toBe(true);
    expect(isSameLoginLineage(b, a)).toBe(false);
    // A login with no name (saved before names existed) is told by token or account id only.
    const { loginId: _none, ...unnamed } = { ...a, refreshToken: "refresh-c", accessToken: "access-c" };
    expect(isSameLoginLineage(unnamed, a)).toBe(false);
    expect(isSameLoginLineage({ ...a }, a)).toBe(true);
    expect(isSameLoginLineage({ ...unnamed, refreshToken: a.refreshToken }, a)).toBe(true);
    // The same access token with another refresh token is not proof (the removal never took it for proof either).
    expect(isSameLoginLineage({ ...unnamed, accessToken: a.accessToken }, a)).toBe(false);
    expect(isSameLoginLineage({ ...b, user: { id: "u1" } }, { ...a, user: { id: "u1" } })).toBe(true);
    expect(isSameLoginLineage({ ...b, user: { id: "u2" } }, { ...a, user: { id: "u1" } })).toBe(false);
  });

  it("a selection file that exists and cannot be read is told to the activation rule as a failed read, not as no selection", () => {
    writeCloudCredentials(makeCredentials({ user: { id: "user_alice" } }));
    writeFileSync(getActiveCloudAuthPointerPath(), "{broken", { mode: 0o600 });
    const seen: Array<{ pointerActiveUserId: string | null; readFailed: boolean }> = [];
    writeCloudCredentials(makeCredentials({ user: { id: "user_bob" } }), process.env, {
      activateIf: (_active, context) => {
        seen.push(context);
        return false;
      },
    });
    expect(seen).toEqual([{ pointerActiveUserId: null, readFailed: true }]);
  });

  it("a selection whose stat fails for a reason other than absence is a selection that cannot be known (it throws), and only an absent file is no selection", () => {
    expect(readSelectedCloudAuthUserIdStrict()).toBeNull();
    writeCloudCredentials(makeCredentials({ user: { id: "user_alice" } }));
    expect(readSelectedCloudAuthUserIdStrict()).toBe("user_alice");
    // A directory without the permission to search it: the file is there but its stat fails with EACCES (not for a root user).
    if (process.getuid?.() === 0) return;
    chmodSync(getCloudAuthDir(), 0o600);
    try {
      expect(() => readSelectedCloudAuthUserIdStrict()).toThrow();
    } finally {
      chmodSync(getCloudAuthDir(), 0o700);
    }
  });

  it("keeps multiple users and points whoami at the active user", () => {
    const alice = makeCredentials({
      user: { id: "user_alice", email: "alice@example.com" },
      accessToken: "alice-access",
      refreshToken: "alice-refresh",
    });
    const bob = makeCredentials({
      user: { id: "user_bob", email: "bob@example.com" },
      accessToken: "bob-access",
      refreshToken: "bob-refresh",
      organization: { id: "org_456", name: "Other" },
    });

    writeCloudCredentials(alice);
    writeCloudCredentials(bob);

    expect(readActiveCloudAuthUserId()).toBe("user_bob");
    expect(readCloudCredentials()?.user?.id).toBe("user_bob");
    expect(readCloudCredentialsForUser("user_alice")?.accessToken).toBe("alice-access");
    expect(listCloudAuthUserIds()).toEqual(["user_alice", "user_bob"]);

    deleteCloudCredentials();
    expect(readActiveCloudAuthUserId()).toBe("user_alice");
    expect(readCloudCredentials()?.user?.id).toBe("user_alice");
    expect(readCloudCredentialsForUser("user_bob")).toBeNull();
  });

  it("migrates the legacy single-slot file into the active user store", () => {
    const credentials = makeCredentials({ user: { id: "user_alice", email: "alice@example.com" } });
    const dir = getCloudAuthDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(getCloudCredentialsPath(), `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
    chmodSync(getCloudCredentialsPath(), 0o600);

    expect(readCloudCredentials()).toEqual(credentials);
    expect(readActiveCloudAuthUserId()).toBe("user_alice");
    expect(existsSync(getCloudCredentialsPath())).toBe(false);
    expect(statSync(getActiveCloudCredentialsPath()!).mode & 0o777).toBe(0o600);
  });

  it("writes credentials without a user id to the reserved legacy slot", () => {
    writeCloudCredentials(makeCredentials());
    expect(readActiveCloudAuthUserId()).toBe("_legacy");
    expect(readCloudCredentials()?.accessToken).toBe("access-secret");
  });

  it("promotes the legacy slot once a Console user id is known", () => {
    writeCloudCredentials(makeCredentials());
    writeCloudCredentials(makeCredentials({ user: { id: "user_alice", email: "alice@example.com" } }));
    expect(readActiveCloudAuthUserId()).toBe("user_alice");
    expect(listCloudAuthUserIds()).toEqual(["user_alice"]);
  });

  it("refuses to read credentials with group or world permissions", () => {
    writeCloudCredentials(makeCredentials({ user: { id: "user_alice" } }));
    chmodSync(getActiveCloudCredentialsPath()!, 0o644);

    try {
      readCloudCredentials();
      throw new Error("Expected readCloudCredentials to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(CloudAuthError);
      expect((error as CloudAuthError).code).toBe("CREDENTIALS_INVALID");
      expect((error as CloudAuthError).message).toContain("expected 0600");
    }
  });

  it("redacts token material from safe session metadata", () => {
    const credentials = makeCredentials();
    const safe = toSafeCloudAuthSession(credentials);
    const encoded = JSON.stringify(safe);

    expect(encoded).toContain("https://console.example");
    expect(encoded).toContain("alice@example.com");
    expect(encoded).not.toContain(credentials.accessToken);
    expect(encoded).not.toContain(credentials.refreshToken);
    expect(safe).toEqual({
      consoleUrl: "https://console.example",
      user: { email: "alice@example.com" },
      organization: { id: "org_123", name: "Acme" },
      installation: { id: "ins_123" },
      scopes: ["artifacts:publish"],
      accessTokenExpiresAt: "2026-05-10T00:00:00.000Z",
      refreshTokenExpiresAt: "2026-06-10T00:00:00.000Z",
    });
  });

  it("deletes stored credentials on logout", () => {
    writeCloudCredentials(makeCredentials({ user: { id: "user_alice" } }));
    deleteCloudCredentials();
    expect(readCloudCredentials()).toBeNull();
    expect(readActiveCloudAuthUserId()).toBeNull();
  });
});

describe("cloud auth installation identity", () => {
  it("adopts the Console's local installation id from /me and persists the change", () => {
    const stored = makeCredentials({ installationId: "ins_local_random", user: { id: "user_alice" } });
    const next = persistMeIntoCredentials(stored, {
      user: { id: "user_alice" },
      organization: { id: "org_123" },
      localInstallation: { id: "ins_console" },
    });

    expect(next.installationId).toBe("ins_console");
    expect(shouldPersistHydratedIdentity(stored, next)).toBe(true);
    expect(shouldPersistHydratedIdentity(next, persistMeIntoCredentials(next, { localInstallation: null }))).toBe(
      false,
    );
  });

  it("keeps one private installation key across calls and logout", () => {
    const first = readOrCreateInstallationKey();
    writeCloudCredentials(makeCredentials({ user: { id: "user_alice" } }));
    deleteCloudCredentials();

    expect(readOrCreateInstallationKey()).toBe(first);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(getInstallationKeyPath()).mode & 0o777).toBe(0o600);
  });

  it("maps a Console user back to a contact only when exactly one cached link matches", () => {
    const binding = {
      contactId: "contact_luis",
      actorPrincipal: "contact:contact_luis",
      consoleUserId: "user_luis",
      orgId: "org_123",
      installationId: "ins_console",
    };
    const query = { consoleUserId: "user_luis", orgId: "org_123", installationId: "ins_console" };
    expect(resolveCachedContactForConsoleUser(query)).toBeNull();

    writeCachedActorBinding(binding);
    expect(resolveCachedContactForConsoleUser(query)).toBe("contact_luis");
    expect(resolveCachedContactForConsoleUser({ ...query, installationId: "ins_other" })).toBeNull();

    writeCachedActorBinding({ ...binding, contactId: "contact_luis_wa", actorPrincipal: "contact:contact_luis_wa" });
    expect(resolveCachedContactForConsoleUser(query)).toBeNull();
  });
});

describe("cloud auth secret backends", () => {
  it("defaults to the portable file backend and never requires Keychain", () => {
    const caps = detectCloudAuthBackends({
      usersDir: getCloudAuthUsersDir(),
      platform: "linux",
      env: {},
      commandExists: () => false,
    });
    expect(caps.find((item) => item.name === "file")).toMatchObject({ available: true, default: true });
    expect(caps.find((item) => item.name === "keychain")).toMatchObject({ available: false, default: false });
    expect(selectCloudAuthBackend({ usersDir: getCloudAuthUsersDir(), platform: "linux", env: {} }).name).toBe("file");
  });

  it("falls back to file when an optional backend is requested but unavailable", () => {
    const backend = selectCloudAuthBackend({
      usersDir: getCloudAuthUsersDir(),
      platform: "linux",
      env: { RAVI_CLOUD_AUTH_BACKEND: "keychain" },
      commandExists: () => false,
    });
    expect(backend.name).toBe("file");
  });

  it("can select libsecret when secret-tool is available", () => {
    const backend = selectCloudAuthBackend({
      usersDir: getCloudAuthUsersDir(),
      platform: "linux",
      env: { RAVI_CLOUD_AUTH_BACKEND: "libsecret" },
      commandExists: (command) => command === "secret-tool",
    });
    expect(backend.name).toBe("libsecret");
  });
});

function makeCredentials(overrides: Partial<CloudCredentials> = {}): CloudCredentials {
  return {
    version: 1,
    consoleUrl: "https://console.example",
    installationId: "ins_123",
    accessToken: "access-secret",
    refreshToken: "refresh-secret",
    accessTokenExpiresAt: "2026-05-10T00:00:00.000Z",
    refreshTokenExpiresAt: "2026-06-10T00:00:00.000Z",
    scopes: ["artifacts:publish"],
    user: { email: "alice@example.com" },
    organization: { id: "org_123", name: "Acme" },
    createdAt: "2026-05-09T00:00:00.000Z",
    updatedAt: "2026-05-09T00:00:00.000Z",
    ...overrides,
  };
}
