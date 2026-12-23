import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serve, spawn } from "bun";
import { ConsoleApiClient } from "../../cloud-auth/client.js";
import { readCloudLoginLost } from "../../cloud-auth/login-lost.js";
import {
  acquireStoreWriteLock,
  deleteCloudCredentialsIfHolding,
  getCloudAuthDir,
  getCloudAuthUsersDir,
  readCloudCredentials,
  readCloudCredentialsForUser,
  STORE_WRITE_LOCK_WAIT_ENV,
  writeCloudCredentials,
} from "../../cloud-auth/storage.js";
import { CloudAuthError, LocalLoginStoreError } from "../../cloud-auth/errors.js";
import { getCloudUserCredentialsPath } from "../../cloud-auth/secret-backends.js";
import type { CloudCredentials, CredentialExchangeInput } from "../../cloud-auth/types.js";
import { closeConsoleScopeStore, getConsoleScopeDefault } from "../../console-scope/store.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runLogin, runLogout, runWhoami } from "./cloud-auth.js";

const exitCodeWhenTheFileLoaded = process.exitCode ?? 0;

let stateDir: string | null = null;

let exitCodeAtEntry: typeof process.exitCode;

beforeEach(() => {
  exitCodeAtEntry = process.exitCode;
});

afterEach(async () => {
  // A logout whose local removal is incomplete sets the exit code of the process (N29): a test leaves it as it found it.
  process.exitCode = exitCodeAtEntry ?? 0;
  closeConsoleScopeStore();
  if (stateDir) {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  }
});

describe("cloud auth root command handlers", () => {
  it("prints whoami JSON with identity and expiry metadata but no token material", async () => {
    const credentials = makeCredentials();
    const client = {
      me: mock(async (accessToken: string) => {
        expect(accessToken).toBe("access-secret");
        return {
          user: { email: "alice@example.com" },
          organization: { id: "org_123", name: "Acme" },
          installation: { id: "ins_123" },
          scopes: ["artifacts:publish"],
          accessTokenExpiresAt: "2026-05-10T01:00:00.000Z",
          refreshTokenExpiresAt: "2026-06-10T00:00:00.000Z",
        };
      }),
    } as unknown as ConsoleApiClient;

    const { output, result } = await captureConsole(() =>
      runWhoami(
        { json: true },
        {
          client,
          readCredentials: () => credentials,
          writeCredentials: () => {},
          deleteCredentials: () => {},
        },
      ),
    );
    const payload = JSON.parse(output);
    const encoded = JSON.stringify(payload);

    expect(result).toEqual(payload);
    expect(payload).toMatchObject({
      success: true,
      authenticated: true,
      session: {
        consoleUrl: "https://console.example",
        user: { email: "alice@example.com" },
        organization: { id: "org_123", name: "Acme" },
        installation: { id: "ins_123" },
        scopes: ["artifacts:publish"],
        accessTokenExpiresAt: "2026-05-10T01:00:00.000Z",
        refreshTokenExpiresAt: "2026-06-10T00:00:00.000Z",
      },
    });
    expect(encoded).not.toContain("access-secret");
    expect(encoded).not.toContain("refresh-secret");
  });

  it("stores login credentials but redacts tokens from JSON output", async () => {
    let written: CloudCredentials | null = null;
    const exchange = mock(async (input: CredentialExchangeInput) => ({
      ...makeCredentials(),
      installationId: input.installationId,
      accessToken: "login-access-secret",
      refreshToken: "login-refresh-secret",
    }));
    const client = {
      getAuthConfig: mock(async () => ({
        configured: true,
        clientId: "ravi-cli",
        mode: "console_device",
        endpoints: {
          deviceAuthorization: "https://console.example/api/cli/auth/device",
          token: null,
        },
      })),
      startDeviceAuthorization: mock(async () => ({
        verificationUriComplete: "https://console.example/device?user_code=ABC",
        verificationUri: "https://console.example/device",
        userCode: "ABC",
        deviceCode: "device-secret",
        interval: 1,
      })),
      pollDeviceToken: mock(async () => ({
        accessToken: "provider-secret",
      })),
      exchange,
    } as unknown as ConsoleApiClient;

    const { output } = await captureConsole(() =>
      runLogin(
        { console: "https://console.example", json: true, open: false, poll: false },
        {
          client,
          readCredentials: () => null,
          writeCredentials: (credentials) => {
            written = credentials;
          },
          env: { RAVI_CLI_INSTALLATION_NAME: "Test CLI" } as NodeJS.ProcessEnv,
        },
      ),
    );
    const payload = JSON.parse(output);
    const encoded = JSON.stringify(payload);

    expect(written).toMatchObject({
      consoleUrl: "https://console.example",
      accessToken: "login-access-secret",
      refreshToken: "login-refresh-secret",
      scopes: ["artifacts:publish"],
    });
    expect(exchange.mock.calls[0]?.[0]).toMatchObject({
      deviceCode: "device-secret",
      installation: {
        name: "Test CLI",
      },
    });
    expect(payload.session.accessTokenExpiresAt).toBe("2026-05-10T00:00:00.000Z");
    expect(payload.auth.authorizationUrl).toBe("https://console.example/device?user_code=ABC");
    expect(payload.auth.verificationUriComplete).toBe("https://console.example/device?user_code=ABC");
    expect(payload.auth.verificationUri).toBe("https://console.example/device?user_code=ABC");
    expect(new URL(payload.auth.authorizationUrl).searchParams.get("user_code")).toBe("ABC");
    expect(encoded).not.toContain("login-access-secret");
    expect(encoded).not.toContain("login-refresh-secret");
    expect(encoded).not.toContain("provider-secret");
  });

  it("prints and opens the authorize URL with user_code even when Console omits the complete URI", async () => {
    const opened: string[] = [];
    const client = {
      getAuthConfig: mock(async () => ({
        configured: true,
        clientId: "ravi-cli",
        mode: "console_device",
        endpoints: {
          deviceAuthorization: "https://console.example/api/cli/auth/device",
          token: null,
        },
      })),
      startDeviceAuthorization: mock(async () => ({
        verificationUri: "https://console.example/cli/authorize",
        userCode: "ABCD-EFGH",
        deviceCode: "device-secret",
        interval: 1,
      })),
      exchange: mock(async (input: CredentialExchangeInput) => ({
        ...makeCredentials(),
        installationId: input.installationId,
      })),
    } as unknown as ConsoleApiClient;

    const { output } = await captureConsole(() =>
      runLogin(
        { console: "https://console.example", open: true, poll: false },
        {
          client,
          readCredentials: () => null,
          writeCredentials: () => {},
          openExternal: (url) => {
            opened.push(url);
          },
        },
      ),
    );

    const completeUrl = "https://console.example/cli/authorize?user_code=ABCD-EFGH";
    expect(opened).toEqual([completeUrl]);
    expect(output).toContain(`Verification URL: ${completeUrl}`);
    expect(output).toContain("Code: ABCD-EFGH");
    expect(output).not.toMatch(/Verification URL: https:\/\/console\.example\/cli\/authorize$/m);
  });

  it("returns the complete authorize URL from JSON login when only the bare verification URI is present", async () => {
    const client = {
      getAuthConfig: mock(async () => ({
        configured: true,
        clientId: "ravi-cli",
        mode: "console_device",
        endpoints: {
          deviceAuthorization: "https://console.example/api/cli/auth/device",
          token: null,
        },
      })),
      startDeviceAuthorization: mock(async () => ({
        verificationUriComplete: "https://console.example/cli/authorize",
        verificationUri: "https://console.example/cli/authorize",
        userCode: "ABCD-EFGH",
        deviceCode: "device-secret",
        interval: 1,
      })),
      exchange: mock(async (input: CredentialExchangeInput) => ({
        ...makeCredentials(),
        installationId: input.installationId,
      })),
    } as unknown as ConsoleApiClient;

    const { output } = await captureConsole(() =>
      runLogin(
        { console: "https://console.example", json: true, open: false, poll: false },
        {
          client,
          readCredentials: () => null,
          writeCredentials: () => {},
        },
      ),
    );
    const payload = JSON.parse(output);
    const completeUrl = "https://console.example/cli/authorize?user_code=ABCD-EFGH";

    expect(payload.auth.authorizationUrl).toBe(completeUrl);
    expect(payload.auth.verificationUriComplete).toBe(completeUrl);
    expect(payload.auth.verificationUri).toBe(completeUrl);
    expect(payload.auth.userCode).toBe("ABCD-EFGH");
    expect(new URL(payload.auth.authorizationUrl).searchParams.get("user_code")).toBe("ABCD-EFGH");
    expect(payload.auth.authorizationUrl).not.toBe("https://console.example/cli/authorize");
    expect(payload.auth.verificationUri).not.toBe("https://console.example/cli/authorize");
  });

  it("seeds an install Console project default on login when exactly one project is visible", async () => {
    stateDir = await createIsolatedRaviState("ravi-login-scope-seed-");
    const client = {
      getAuthConfig: mock(async () => ({
        configured: true,
        clientId: "ravi-cli",
        mode: "console_device",
        endpoints: {
          deviceAuthorization: "https://console.example/api/cli/auth/device",
          token: null,
        },
      })),
      startDeviceAuthorization: mock(async () => ({
        verificationUriComplete: "https://console.example/device?user_code=ABC",
        userCode: "ABC",
        deviceCode: "device-secret",
        interval: 1,
      })),
      exchange: mock(async (input: CredentialExchangeInput) => ({
        ...makeCredentials(),
        installationId: input.installationId,
      })),
    } as unknown as ConsoleApiClient;

    await captureConsole(() =>
      runLogin(
        { console: "https://console.example", json: true, open: false, poll: false },
        {
          client,
          readCredentials: () => null,
          writeCredentials: () => {},
          listProjects: async () => ({
            success: true,
            consoleUrl: "https://console.example",
            total: 1,
            projects: [{ id: "proj_1", slug: "solo-lab", name: "Solo" }],
            items: [{ id: "proj_1", slug: "solo-lab", name: "Solo" }],
          }),
        },
      ),
    );

    expect(
      getConsoleScopeDefault({ scopeKind: "global", scopeKey: "default" }, "https://console.example", {
        organization: { id: "org_123", name: "Acme" },
      })?.project?.ref,
    ).toBe("solo-lab");
  });

  it("does not choose the install project default for a login that was stored without becoming the active one", async () => {
    stateDir = await createIsolatedRaviState("ravi-login-scope-not-active-");
    const client = {
      getAuthConfig: mock(async () => ({
        configured: true,
        clientId: "ravi-cli",
        mode: "console_device",
        endpoints: { deviceAuthorization: "https://console.example/api/cli/auth/device", token: null },
      })),
      startDeviceAuthorization: mock(async () => ({
        verificationUriComplete: "https://console.example/device?user_code=ABC",
        userCode: "ABC",
        deviceCode: "device-secret",
        interval: 1,
      })),
      exchange: mock(async (input: CredentialExchangeInput) => ({
        ...makeCredentials(),
        user: { id: "user-approved", email: "approved@example.com" },
        installationId: input.installationId,
      })),
    } as unknown as ConsoleApiClient;
    const listProjects = mock(async () => ({
      success: true as const,
      consoleUrl: "https://console.example",
      total: 1,
      projects: [{ id: "proj_1", slug: "solo-lab", name: "Solo" }],
      items: [{ id: "proj_1", slug: "solo-lab", name: "Solo" }],
    }));

    await captureConsole(() =>
      runLogin(
        { console: "https://console.example", json: true, open: false, poll: false },
        {
          client,
          // Another account is the active login: the approved one is stored but does not take its place.
          readCredentials: () => ({ ...makeCredentials(), user: { id: "user-active", email: "active@example.com" } }),
          writeCredentials: () => {},
          listProjects,
        },
      ),
    );

    // The approved account's single visible project did not become the fallback of the active account's workflows.
    expect(listProjects).not.toHaveBeenCalled();
    expect(
      getConsoleScopeDefault({ scopeKind: "global", scopeKey: "default" }, "https://console.example", {
        organization: { id: "org_123", name: "Acme" },
      }),
    ).toBeFalsy();
  });

  it("does not seed an install default on login when multiple projects are visible", async () => {
    stateDir = await createIsolatedRaviState("ravi-login-scope-multi-");
    const client = {
      getAuthConfig: mock(async () => ({
        configured: true,
        clientId: "ravi-cli",
        mode: "console_device",
        endpoints: {
          deviceAuthorization: "https://console.example/api/cli/auth/device",
          token: null,
        },
      })),
      startDeviceAuthorization: mock(async () => ({
        verificationUriComplete: "https://console.example/device?user_code=ABC",
        userCode: "ABC",
        deviceCode: "device-secret",
        interval: 1,
      })),
      exchange: mock(async (input: CredentialExchangeInput) => ({
        ...makeCredentials(),
        installationId: input.installationId,
      })),
    } as unknown as ConsoleApiClient;

    await captureConsole(() =>
      runLogin(
        { console: "https://console.example", json: true, open: false, poll: false },
        {
          client,
          readCredentials: () => null,
          writeCredentials: () => {},
          listProjects: async () => ({
            success: true,
            consoleUrl: "https://console.example",
            total: 2,
            projects: [
              { id: "proj_1", slug: "rbbt-ravi", name: "RBBT" },
              { id: "proj_2", slug: "filipe-ai", name: "Filipe" },
            ],
            items: [
              { id: "proj_1", slug: "rbbt-ravi", name: "RBBT" },
              { id: "proj_2", slug: "filipe-ai", name: "Filipe" },
            ],
          }),
        },
      ),
    );

    expect(
      getConsoleScopeDefault({ scopeKind: "global", scopeKey: "default" }, "https://console.example", {
        organization: { id: "org_123", name: "Acme" },
      }),
    ).toBeNull();
  });

  describe("B15: a logout removes only the login it logged out", () => {
    const account = (id: string, refreshToken: string): CloudCredentials => ({
      ...makeCredentials(),
      accessToken: `access-${id}`,
      refreshToken,
      user: { id, email: `${id}@example.com` },
      organization: { id: "org_123", name: "Acme" },
    });
    const withTwoAccounts = async (): Promise<{ restore: () => void }> => {
      stateDir = await createIsolatedRaviState("ravi-logout-b15-");
      const previous = process.env.RAVI_CLOUD_AUTH_BACKEND;
      process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
      // B is saved first, then A becomes the active login.
      writeCloudCredentials(account("user-b", "refresh-b"));
      writeCloudCredentials(account("user-a", "refresh-a"));
      expect(readCloudCredentials()?.user?.id).toBe("user-a");
      return {
        restore: () => {
          if (previous === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
          else process.env.RAVI_CLOUD_AUTH_BACKEND = previous;
        },
      };
    };

    it("the renewal for the logout is refused: A is removed, B (promoted by that removal) stays saved, and no loss is recorded for A", async () => {
      const { restore } = await withTwoAccounts();
      try {
        const client = {
          logout: mock(async () => {
            throw new CloudAuthError("AUTH_EXPIRED", "expired");
          }),
          refresh: mock(async () => {
            throw new CloudAuthError("AUTH_REQUIRED", "revoked");
          }),
        } as unknown as ConsoleApiClient;
        const { result } = await captureConsole(() => runLogout({ json: true }, { client }));
        expect(result).toMatchObject({ loggedOut: true, revoked: false });
        expect(readCloudCredentialsForUser("user-a")).toBeNull();
        expect(readCloudCredentialsForUser("user-b")?.refreshToken).toBe("refresh-b");
        expect(readCloudLoginLost()).toBeNull();
      } finally {
        restore();
      }
    });

    it("the renewal succeeds: the renewed login of A is removed, B stays", async () => {
      const { restore } = await withTwoAccounts();
      try {
        const client = {
          logout: mock(async (_input: unknown, accessToken?: string) => {
            if (accessToken === "access-user-a") throw new CloudAuthError("AUTH_EXPIRED", "expired");
            return { success: true };
          }),
          refresh: mock(async () => ({
            ...account("user-a", "refresh-a-renewed"),
            accessToken: "access-renewed",
          })),
        } as unknown as ConsoleApiClient;
        const { result } = await captureConsole(() => runLogout({ json: true }, { client }));
        expect(result).toMatchObject({ loggedOut: true, revoked: true });
        expect(readCloudCredentialsForUser("user-a")).toBeNull();
        expect(readCloudCredentialsForUser("user-b")?.refreshToken).toBe("refresh-b");
      } finally {
        restore();
      }
    });

    const logoutClient = (during?: () => void): ConsoleApiClient =>
      ({
        logout: mock(async () => {
          during?.();
          return { success: true };
        }),
      }) as unknown as ConsoleApiClient;
    const savedIds = (): Record<string, string | null> => ({
      a: readCloudCredentialsForUser("user-a")?.refreshToken ?? null,
      b: readCloudCredentialsForUser("user-b")?.refreshToken ?? null,
    });

    it("SEG-B1: a store that stays busy for the whole wait is a retryable error, not a logout that reports success; nothing is removed and the other account stays", async () => {
      const { restore } = await withTwoAccounts();
      const previousWait = process.env[STORE_WRITE_LOCK_WAIT_ENV];
      process.env[STORE_WRITE_LOCK_WAIT_ENV] = "150";
      const holder = acquireStoreWriteLock(process.env);
      try {
        expect(holder).not.toBeNull();
        let thrown: unknown;
        const { output } = await captureConsole(async () => {
          try {
            await runLogout({ json: true }, { client: logoutClient() });
          } catch (error) {
            thrown = error;
          }
        });
        expect(thrown).toBeInstanceOf(CloudAuthError);
        expect(thrown).toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: true });
        // Nothing on screen says the login was removed, and both logins are still saved.
        expect(output).not.toContain("removed");
        expect(output).not.toContain("loggedOut");
        expect(savedIds()).toEqual({ a: "refresh-a", b: "refresh-b" });
        expect(readCloudCredentials()?.user?.id).toBe("user-a");
      } finally {
        holder?.release();
        if (previousWait === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
        else process.env[STORE_WRITE_LOCK_WAIT_ENV] = previousWait;
        restore();
      }
    });

    it("SEG-B1: the same logout, once the store is free, removes A and only A", async () => {
      const { restore } = await withTwoAccounts();
      try {
        const { result } = await captureConsole(() => runLogout({ json: true }, { client: logoutClient() }));
        expect(result).toMatchObject({ loggedOut: true, revoked: true });
        expect(savedIds()).toEqual({ a: null, b: "refresh-b" });
      } finally {
        restore();
      }
    });

    it("SEG-B1: a renewal of the same account stored by another process while the logout ran is removed too (the account is not left logged in)", async () => {
      const { restore } = await withTwoAccounts();
      try {
        const { result } = await captureConsole(() =>
          runLogout(
            { json: true },
            {
              client: logoutClient(() => {
                // Another process renews A (the token the logout read and the one it logged out are both gone from the store).
                writeCloudCredentials(account("user-a", "refresh-a-newer"));
              }),
            },
          ),
        );
        expect(result).toMatchObject({ loggedOut: true });
        expect(savedIds()).toEqual({ a: null, b: "refresh-b" });
        expect(readCloudCredentials()?.user?.id).toBe("user-b");
      } finally {
        restore();
      }
    });

    it("SEG-B1: another account saved and made active while the logout ran stays saved and active, and so does B", async () => {
      const { restore } = await withTwoAccounts();
      try {
        await captureConsole(() =>
          runLogout(
            { json: true },
            { client: logoutClient(() => writeCloudCredentials(account("user-c", "refresh-c"))) },
          ),
        );
        expect(savedIds()).toEqual({ a: null, b: "refresh-b" });
        expect(readCloudCredentialsForUser("user-c")?.refreshToken).toBe("refresh-c");
        expect(readCloudCredentials()?.user?.id).toBe("user-c");
      } finally {
        restore();
      }
    });

    it("SEG-B1: a removal that fails (the login cannot be deleted) is an error, never a logout that reports success with the login still saved", async () => {
      const { restore } = await withTwoAccounts();
      const slot = join(getCloudAuthDir(process.env), "users", "user-a");
      expect(existsSync(slot)).toBe(true);
      try {
        chmodSync(slot, 0o500);
        let thrown: unknown;
        const { output } = await captureConsole(async () => {
          try {
            await runLogout({ json: true }, { client: logoutClient() });
          } catch (error) {
            thrown = error;
          }
        });
        expect(thrown).toBeDefined();
        expect(output).not.toContain("loggedOut");
        expect(savedIds()).toEqual({ a: "refresh-a", b: "refresh-b" });
      } finally {
        chmodSync(slot, 0o700);
        restore();
      }
    });

    it("SEG-B1 / 5012292977: the conditional removal of a login in an inactive slot lets the failure of the removal reach the caller (never 'replaced')", async () => {
      const { restore } = await withTwoAccounts();
      const slot = join(getCloudAuthDir(process.env), "users", "user-b");
      try {
        chmodSync(slot, 0o500);
        // B is saved but not the active login; the refused login in hand is B's.
        expect(() => deleteCloudCredentialsIfHolding("refresh-b")).toThrow();
        expect(savedIds().b).toBe("refresh-b");
      } finally {
        chmodSync(slot, 0o700);
        restore();
      }
    });

    it("5012292977: the conditional removal of an inactive slot removes it (and says so); an unknown token is 'replaced'", async () => {
      const { restore } = await withTwoAccounts();
      try {
        expect(deleteCloudCredentialsIfHolding("refresh-unknown")).toBe("replaced");
        expect(deleteCloudCredentialsIfHolding("refresh-b")).toBe("removed-inactive");
        expect(savedIds()).toEqual({ a: "refresh-a", b: null });
      } finally {
        restore();
      }
    });

    it("CDX-N7: a login that names no account id, replaced by another person's login (another e-mail) while its logout request is out, is not removed; the same e-mail is", async () => {
      stateDir = await createIsolatedRaviState("ravi-logout-n7-");
      const previous = process.env.RAVI_CLOUD_AUTH_BACKEND;
      process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
      try {
        const nameless = (email: string, refreshToken: string, createdAt?: string): CloudCredentials => ({
          ...makeCredentials(),
          accessToken: `access-${refreshToken}`,
          refreshToken,
          user: { email },
          ...(createdAt ? { createdAt } : {}),
        });
        const idOf = (credentials: CloudCredentials | null) => credentials?.user?.email ?? null;
        // Another person's login (another e-mail, no id either) takes the single legacy slot while A's logout request is out.
        writeCloudCredentials(nameless("a@example.test", "refresh-a"));
        await captureConsole(() =>
          runLogout(
            { json: true },
            {
              client: logoutClient(() =>
                writeCloudCredentials(nameless("b@example.test", "refresh-b", "2026-12-22T00:00:00.000Z")),
              ),
            },
          ),
        );
        expect(idOf(readCloudCredentials())).toBe("b@example.test");
        expect(readCloudCredentials()?.refreshToken).toBe("refresh-b");
        // A renewal of the same login (same e-mail) stored meanwhile is removed.
        await captureConsole(() =>
          runLogout(
            { json: true },
            { client: logoutClient(() => writeCloudCredentials(nameless("b@example.test", "refresh-b-newer"))) },
          ),
        );
        expect(readCloudCredentials()).toBeNull();
      } finally {
        if (previous === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
        else process.env.RAVI_CLOUD_AUTH_BACKEND = previous;
      }
    });

    /**
     * A synthetic model of the Console's logout contract (read in `ravi-console` `src/server/cli/auth.ts`): the logout is
     * authenticated by the access token and only the session's CURRENT access token is accepted (`accessTokenJti` must
     * match), otherwise the answer is AUTH_EXPIRED and nothing is revoked; the body's refresh token is not read. A valid
     * logout revokes the whole session, so a refresh token rotated meanwhile dies with it.
     */
    function syntheticConsole(
      session: { currentAccess: string; revoked: boolean },
      network: "up" | "down",
      renewed: () => CloudCredentials,
    ) {
      return {
        logout: async (_input: unknown, accessToken?: string) => {
          if (network === "down") throw new CloudAuthError("SERVER_UNAVAILABLE", "network down", { retryable: true });
          if (accessToken !== session.currentAccess || session.revoked)
            throw new CloudAuthError("AUTH_EXPIRED", "expired");
          session.revoked = true;
          return { success: true };
        },
        // A renewal rotates the session: the Console then knows only the new access token.
        refresh: async () => {
          session.currentAccess = "access-3";
          return renewed();
        },
      } as unknown as ConsoleApiClient;
    }

    for (const network of ["up", "down"] as const) {
      it(`CDX-N7 / N27 (no id, no e-mail), Console contract modelled, network ${network}: a renewal stored by another process during the logout does not outlive it`, async () => {
        stateDir = await createIsolatedRaviState("ravi-logout-n27-");
        const previous = process.env.RAVI_CLOUD_AUTH_BACKEND;
        process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
        try {
          const anonymous = (refreshToken: string, accessToken: string): CloudCredentials => ({
            ...makeCredentials(),
            accessToken,
            refreshToken,
            user: null,
            // Every renewal of a login carries the `loginId` the Console login minted for it.
            loginId: "login-of-the-anonymous-one",
          });
          const session = { currentAccess: "access-1", revoked: false };
          writeCloudCredentials(anonymous("refresh-1", "access-1"));
          // The daemon renews during the logout request: the Console now only knows the new access token, and the renewal is saved.
          const consoleModel = syntheticConsole(session, network, () => anonymous("refresh-3", "access-3"));
          let renewedByAnotherProcess = false;
          const renewingClient = {
            logout: async (input: unknown, accessToken?: string) => {
              if (!renewedByAnotherProcess) {
                renewedByAnotherProcess = true;
                session.currentAccess = "access-2";
                writeCloudCredentials(anonymous("refresh-2", "access-2"));
              }
              return (consoleModel as unknown as { logout: (i: unknown, a?: string) => Promise<unknown> }).logout(
                input,
                accessToken,
              );
            },
            refresh: (consoleModel as unknown as { refresh: () => Promise<unknown> }).refresh,
          } as unknown as ConsoleApiClient;
          const { result } = await captureConsole(() => runLogout({ json: true }, { client: renewingClient }));
          expect(result).toMatchObject({ loggedOut: true });
          // Whatever the network did, no login of this person is left saved.
          expect(readCloudCredentials()).toBeNull();
          // And with the network up the session is really revoked (through the second request, with the renewed access token).
          expect(session.revoked).toBe(network === "up");
        } finally {
          if (previous === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
          else process.env.RAVI_CLOUD_AUTH_BACKEND = previous;
        }
      });
    }

    for (const [name, a, b] of [
      ["A has no id, B has one", { id: undefined, email: undefined }, { id: "user-b", email: "b@example.test" }],
      [
        "A has no id and no e-mail, B has neither",
        { id: undefined, email: undefined },
        { id: undefined, email: undefined },
      ],
      ["A is named, B has no id", { id: "user-a", email: "a@example.test" }, { id: undefined, email: undefined }],
    ] as const) {
      it(`CDX-N7 / COR-N1 (the command, Console simulated, AUTH_EXPIRED): ${name}: another login saved during the logout stays saved and active and is never renewed or logged out in A's place`, async () => {
        stateDir = await createIsolatedRaviState("ravi-logout-expired-");
        const previous = process.env.RAVI_CLOUD_AUTH_BACKEND;
        process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
        try {
          const login = (
            who: "a" | "b",
            identity: { id: string | undefined; email: string | undefined },
            refreshToken: string,
            accessToken: string,
          ): CloudCredentials => ({
            ...makeCredentials(),
            accessToken,
            refreshToken,
            createdAt: who === "a" ? "2026-12-01T00:00:00.000Z" : "2026-12-22T00:00:00.000Z",
            user: identity.id || identity.email ? ({ id: identity.id, email: identity.email } as never) : null,
          });
          // The Console: each login is a session; only the session's CURRENT access token logs it out, otherwise AUTH_EXPIRED.
          const sessions = {
            "access-a1": { owner: "a", revoked: false, expired: true },
            "access-a2": { owner: "a", revoked: false, expired: false },
            "access-b1": { owner: "b", revoked: false, expired: false },
            "access-b2": { owner: "b", revoked: false, expired: false },
          } as Record<string, { owner: string; revoked: boolean; expired: boolean }>;
          const renewals: string[] = [];
          let bLoggedIn = false;
          const client = {
            logout: async (_input: unknown, accessToken?: string) => {
              if (!bLoggedIn) {
                // `ravi login` of B lands in another terminal while A's logout request is out.
                bLoggedIn = true;
                writeCloudCredentials(login("b", b, "refresh-b1", "access-b1"));
              }
              const session = accessToken ? sessions[accessToken] : undefined;
              if (!session || session.expired) throw new CloudAuthError("AUTH_EXPIRED", "expired");
              session.revoked = true;
              return { success: true };
            },
            refresh: async (input: { refreshToken: string }) => {
              renewals.push(input.refreshToken);
              if (input.refreshToken === "refresh-a1") return login("a", a, "refresh-a2", "access-a2");
              return login("b", b, "refresh-b2", "access-b2");
            },
          } as unknown as ConsoleApiClient;
          writeCloudCredentials(login("a", a, "refresh-a1", "access-a1"));
          await captureConsole(() => runLogout({ json: true }, { client }));
          // A's session ended (through the renewal made for the logout) and B's did not: B was never renewed nor logged out.
          expect(sessions["access-a2"]?.revoked).toBe(true);
          expect(sessions["access-b1"]?.revoked).toBe(false);
          expect(sessions["access-b2"]?.revoked).toBe(false);
          expect(renewals).toEqual(["refresh-a1"]);
          // B stays the saved login and the active one; nothing of A is left.
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b1");
        } finally {
          if (previous === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
          else process.env.RAVI_CLOUD_AUTH_BACKEND = previous;
        }
      });
    }

    for (const network of ["online-expired", "offline"] as const) {
      it(`SEG-N27 / main decision (the command, Console simulated, ${network}): a new login B with no id and no e-mail that replaces A during its logout is never removed or revoked; the output says the local removal is incomplete and never "removed"`, async () => {
        stateDir = await createIsolatedRaviState("ravi-logout-ambiguous-");
        const previous = process.env.RAVI_CLOUD_AUTH_BACKEND;
        process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
        try {
          const anonymous = (refreshToken: string, accessToken: string, createdAt: string): CloudCredentials => ({
            ...makeCredentials(),
            accessToken,
            refreshToken,
            createdAt,
            user: null,
          });
          const sessions = {
            "access-a1": { revoked: false, expired: true },
            "access-a2": { revoked: false, expired: false },
            "access-b1": { revoked: false, expired: false },
          } as Record<string, { revoked: boolean; expired: boolean }>;
          let bLoggedIn = false;
          const client = {
            logout: async (_input: unknown, accessToken?: string) => {
              if (!bLoggedIn) {
                bLoggedIn = true;
                // B logs in (no id, no e-mail) while A's logout request is out and takes the single legacy slot.
                writeCloudCredentials(anonymous("refresh-b1", "access-b1", "2026-12-22T00:00:00.000Z"));
              }
              if (network === "offline")
                throw new CloudAuthError("SERVER_UNAVAILABLE", "network down", { retryable: true });
              const session = accessToken ? sessions[accessToken] : undefined;
              if (!session || session.expired) throw new CloudAuthError("AUTH_EXPIRED", "expired");
              session.revoked = true;
              return { success: true };
            },
            refresh: async () => anonymous("refresh-a2", "access-a2", "2026-12-01T00:00:00.000Z"),
          } as unknown as ConsoleApiClient;
          writeCloudCredentials(anonymous("refresh-a1", "access-a1", "2026-12-01T00:00:00.000Z"));
          const { output, result } = await captureConsole(() => runLogout({ json: false }, { client }));
          // B is neither removed nor revoked.
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b1");
          expect(sessions["access-b1"]?.revoked).toBe(false);
          // The local removal is reported as incomplete, never as removed; the remote revocation is its own fact.
          expect(result).toMatchObject({ loggedOut: false, localRemoval: "incomplete" });
          expect(result).toMatchObject({ revoked: network === "online-expired" });
          expect(output).toContain("Local removal incomplete");
          expect(output).not.toContain("credentials removed");
          expect(output).toContain(
            network === "online-expired" ? "Console session: revoked" : "Console revoke did not complete",
          );
        } finally {
          if (previous === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
          else process.env.RAVI_CLOUD_AUTH_BACKEND = previous;
        }
      });
    }

    for (const [name, a, renewedA, b] of [
      ["A and B have no id; A's renewal has none", { id: undefined }, { id: undefined }, { id: undefined }],
      ["A has no id, its renewal learned one; B has none", { id: undefined }, { id: "user-a" }, { id: undefined }],
      ["A is named; B has no id", { id: "user-a" }, { id: "user-a" }, { id: undefined }],
    ] as const) {
      it(`CDX-B18 (the command, Console simulated): ${name}; B logs in WHILE the renewal for the logout is in flight: B is never overwritten, removed, revoked or taken as the active login's loss`, async () => {
        stateDir = await createIsolatedRaviState("ravi-logout-inflight-");
        const previous = process.env.RAVI_CLOUD_AUTH_BACKEND;
        process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
        try {
          const login = (
            who: "a" | "b",
            identity: { id: string | undefined },
            refreshToken: string,
            accessToken: string,
          ): CloudCredentials => ({
            ...makeCredentials(),
            accessToken,
            refreshToken,
            createdAt: who === "a" ? "2026-12-01T00:00:00.000Z" : "2026-12-22T00:00:00.000Z",
            user: identity.id ? ({ id: identity.id } as never) : null,
          });
          const sessions = {
            "access-a1": { revoked: false, expired: true },
            "access-a2": { revoked: false, expired: false },
            "access-b1": { revoked: false, expired: false },
          } as Record<string, { revoked: boolean; expired: boolean }>;
          const client = {
            logout: async (_input: unknown, accessToken?: string) => {
              const session = accessToken ? sessions[accessToken] : undefined;
              if (!session || session.expired) throw new CloudAuthError("AUTH_EXPIRED", "expired");
              session.revoked = true;
              return { success: true };
            },
            refresh: async () => {
              // B logs in (another terminal) while A's renewal request is out.
              writeCloudCredentials(login("b", b, "refresh-b1", "access-b1"));
              return login("a", renewedA, "refresh-a2", "access-a2");
            },
          } as unknown as ConsoleApiClient;
          writeCloudCredentials(login("a", a, "refresh-a1", "access-a1"));
          await captureConsole(() => runLogout({ json: true }, { client }));
          // B is still the saved and active login, its session was never logged out, A's session ended.
          expect(readCloudCredentials()?.refreshToken).toBe("refresh-b1");
          expect(sessions["access-b1"]?.revoked).toBe(false);
          expect(sessions["access-a2"]?.revoked).toBe(true);
        } finally {
          if (previous === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
          else process.env.RAVI_CLOUD_AUTH_BACKEND = previous;
        }
      });
    }

    it("N23: a lock file that cannot be opened is a retryable error for a write and a busy removal, never a lock that serializes nothing", async () => {
      const { restore } = await withTwoAccounts();
      try {
        // A directory where the lock file should be: the credentials directory itself is fine.
        const path = join(getCloudAuthDir(process.env), "store.lock");
        const { rmSync } = await import("node:fs");
        rmSync(path, { force: true });
        mkdirSync(path);
        expect(() => writeCloudCredentials(account("user-c", "refresh-c"))).toThrow(/lock file of the saved logins/);
        expect(deleteCloudCredentialsIfHolding("refresh-a")).toBe("busy");
        expect(savedIds()).toEqual({ a: "refresh-a", b: "refresh-b" });
        expect(readCloudCredentialsForUser("user-c")).toBeNull();
      } finally {
        restore();
      }
    });

    it("a 401 whose body does not come on the logout request itself is an interruption: no renewal, A removed, B stays", async () => {
      const { restore } = await withTwoAccounts();
      const stalled = serve({
        port: 0,
        fetch() {
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode("{"));
                await new Promise((resolve) => setTimeout(resolve, 600));
                controller.close();
              },
            }),
            { status: 401 },
          );
        },
      });
      try {
        const refresh = mock(async () => {
          throw new Error("a logout must not start a renewal");
        });
        const real = new ConsoleApiClient({
          consoleUrl: `http://127.0.0.1:${stalled.port}`,
          timeoutMs: 150,
          actorContact: () => null,
        });
        (real as unknown as { refresh: unknown }).refresh = refresh;
        const { result } = await captureConsole(() => runLogout({ json: true }, { client: real }));
        expect(result).toMatchObject({ loggedOut: true, revoked: false });
        expect(refresh).not.toHaveBeenCalled();
        expect(readCloudCredentialsForUser("user-a")).toBeNull();
        expect(readCloudCredentialsForUser("user-b")?.refreshToken).toBe("refresh-b");
      } finally {
        await stalled.stop(true);
        restore();
      }
    });
  });

  it("revokes on logout, deletes local credentials, and redacts JSON output", async () => {
    const credentials = makeCredentials();
    let deleted = false;
    const client = {
      logout: mock(async () => ({ success: true })),
    } as unknown as ConsoleApiClient;

    const { output, result } = await captureConsole(() =>
      runLogout(
        { json: true },
        {
          client,
          readCredentials: () => credentials,
          deleteCredentials: () => {
            deleted = true;
          },
          writeCredentials: () => {},
        },
      ),
    );
    const payload = JSON.parse(output);
    const encoded = JSON.stringify(payload);

    expect(result).toEqual(payload);
    expect(deleted).toBe(true);
    expect(client.logout).toHaveBeenCalledWith(
      { refreshToken: "refresh-secret", installationId: "ins_123" },
      "access-secret",
    );
    expect(payload).toMatchObject({
      success: true,
      loggedOut: true,
      consoleUrl: "https://console.example",
      revoked: true,
    });
    expect(encoded).not.toContain("access-secret");
    expect(encoded).not.toContain("refresh-secret");
  });

  it("deletes invalid local credentials even when Console revoke cannot run", async () => {
    let deleted = false;
    const providerMessage = "PRIVATE_PROVIDER_MESSAGE_8K2R";

    const { output, result } = await captureConsole(() =>
      runLogout(
        { json: true },
        {
          readCredentials: () => {
            throw new CloudAuthError("CREDENTIALS_INVALID", providerMessage, { status: 401 });
          },
          deleteCredentials: () => {
            deleted = true;
          },
          writeCredentials: () => {},
        },
      ),
    );
    const payload = JSON.parse(output);

    expect(result).toEqual(payload);
    expect(deleted).toBe(true);
    expect(payload).toMatchObject({
      success: true,
      loggedOut: true,
      consoleUrl: "https://console.ravi.bot",
      revoked: false,
      revokeError: {
        code: "CREDENTIALS_INVALID",
        status: 401,
      },
    });
    expect(payload.revokeError.message).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain(providerMessage);
  });

  it("does not expose a provider message when remote logout fails", async () => {
    const credentials = makeCredentials();
    const providerMessage = "PRIVATE_LOGOUT_PROVIDER_MESSAGE_8K2R";
    const client = {
      logout: mock(async () => {
        throw new CloudAuthError("SERVER_UNAVAILABLE", providerMessage, { status: 503 });
      }),
    } as unknown as ConsoleApiClient;

    const { output } = await captureConsole(() =>
      runLogout(
        { json: true },
        {
          client,
          readCredentials: () => credentials,
          deleteCredentials: () => {},
          writeCredentials: () => {},
        },
      ),
    );
    const payload = JSON.parse(output);

    expect(payload).toMatchObject({
      success: true,
      loggedOut: true,
      revoked: false,
      revokeError: { code: "SERVER_UNAVAILABLE", status: 503 },
    });
    expect(payload.revokeError.message).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain(providerMessage);
  });
});

/**
 * N28 (security re-read of `890f06b`): the logout must tell "the login I am logging out" from "another login saved next to
 * it" with logins made by the REAL login flow (`runLogin` against a simulated Console), never with hand-written dates. The
 * simulated Console follows the contract read in `ravi-console` `src/server/cli/auth.ts` (origin/main `dcea7c1b`): the
 * exchange answers the session's tokens, the user when it resolved one and the machine's `localInstallation` (the SAME for
 * every login of one machine); a refresh rotates the session (the old access token stops being its current one); a logout is
 * authenticated by the session's CURRENT access token (otherwise AUTH_EXPIRED, nothing revoked) and revokes the session.
 */
describe("N28: the logout is about one login, with logins made by the real login flow", () => {
  type SimSession = {
    id: string;
    user: Record<string, unknown> | null;
    access: string;
    refresh: string;
    revoked: boolean;
  };
  class SimConsole {
    sessions: SimSession[] = [];
    nextUser: Record<string, unknown> | null = null;
    /** Every logout request the Console received: which session its access token belongs to and whether it was accepted. */
    logouts: Array<{ sessionId: string | null; accepted: boolean }> = [];
    /** What the Console knows about the account of the session once a login learns it (the id, the e-mail, the machine's installation). */
    meUser: Record<string, unknown> | null = null;
    meInstallation: string | null = null;
    /** The renewal itself already carries the user and the installation (otherwise only `me` does). */
    refreshReveals = false;
    /** The next logout request ends in a network error, after its hook ran. */
    failNextLogout = false;
    onRefresh: (() => Promise<void>) | null = null;
    onLogout: (() => Promise<void>) | null = null;
    owner = new Map<string, string>();
    private seq = 0;
    base = "https://console.example";
    private cached: ConsoleApiClient | null = null;
    get client(): ConsoleApiClient {
      this.cached ??= new ConsoleApiClient({
        consoleUrl: this.base,
        fetch: (url, init) => this.handle(String(url), init),
      });
      return this.cached;
    }

    /** The same Console over HTTP on this machine, for a command run as a separate process. */
    listen(): ReturnType<typeof serve> {
      const server = serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) =>
          this.handle(request.url, { method: request.method, body: await request.text(), headers: request.headers }),
      });
      this.base = `http://127.0.0.1:${server.port}`;
      this.cached = null;
      return server;
    }

    private tokens(session: SimSession, reveals = false): Response {
      const revealed = reveals && this.meUser ? { user: this.meUser } : {};
      return loginJson({
        accessToken: session.access,
        refreshToken: session.refresh,
        accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
        scopes: ["artifacts:publish"],
        ...(session.user ? { user: session.user } : {}),
        ...revealed,
        organization: { id: "org_123", name: "Acme" },
        localInstallation: { id: reveals && this.meInstallation ? this.meInstallation : "ins_machine" },
      });
    }

    private async handle(url: string, init?: RequestInit): Promise<Response> {
      const path = new URL(url).pathname;
      const body =
        typeof init?.body === "string" && init.body.startsWith("{")
          ? (JSON.parse(init.body) as Record<string, string>)
          : {};
      if (path === "/api/cli/auth/config")
        return loginJson({
          configured: true,
          clientId: "ravi-cli",
          mode: "console_device",
          endpoints: { deviceAuthorization: `${this.base}/api/cli/auth/device`, token: null },
        });
      if (path === "/api/cli/auth/device") return loginDeviceResponse();
      if (path === "/api/cli/me") {
        const access = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
        const session = this.sessions.find((candidate) => candidate.access === access && !candidate.revoked);
        if (!session) return loginErrorResponse("AUTH_EXPIRED", 401);
        const user = this.meUser ?? session.user;
        if (!user) return loginErrorResponse("PAYLOAD_INVALID", 400);
        return loginJson({
          user,
          organization: { id: "org_123", name: "Acme" },
          localInstallation: { id: this.meInstallation ?? "ins_machine" },
          scopes: ["artifacts:publish"],
          accessTokenExpiresAt: "2099-01-01T00:00:00.000Z",
        });
      }
      if (path === "/api/cli/auth/exchange") {
        const n = ++this.seq;
        const session: SimSession = {
          id: `session-${n}`,
          user: this.nextUser,
          access: `access-${n}`,
          refresh: `refresh-${n}`,
          revoked: false,
        };
        this.sessions.push(session);
        this.owner.set(session.access, session.id);
        this.owner.set(session.refresh, session.id);
        return this.tokens(session);
      }
      if (path === "/api/cli/auth/refresh") {
        const hook = this.onRefresh;
        this.onRefresh = null;
        await hook?.();
        const session = this.sessions.find(
          (candidate) => candidate.refresh === body.refreshToken && !candidate.revoked,
        );
        if (!session) return loginErrorResponse("AUTH_REQUIRED", 401);
        const n = ++this.seq;
        session.access = `access-${n}`;
        session.refresh = `refresh-${n}`;
        this.owner.set(session.access, session.id);
        this.owner.set(session.refresh, session.id);
        return this.tokens(session, this.refreshReveals);
      }
      if (path === "/api/cli/auth/logout") {
        const hook = this.onLogout;
        this.onLogout = null;
        await hook?.();
        if (this.failNextLogout) {
          this.failNextLogout = false;
          throw new TypeError("fetch failed");
        }
        const header = new Headers(init?.headers).get("authorization") ?? "";
        const access = header.replace(/^Bearer /, "");
        const session = this.sessions.find((candidate) => candidate.access === access && !candidate.revoked);
        this.logouts.push({ sessionId: this.owner.get(access) ?? null, accepted: Boolean(session) });
        if (!session) return loginErrorResponse("AUTH_EXPIRED", 401);
        session.revoked = true;
        return loginJson({ ok: true });
      }
      return loginErrorResponse("SERVER_UNAVAILABLE", 503);
    }

    /** A login made by the real command, as a person does it: A, then B, each by its own device grant. */
    async login(user: Record<string, unknown> | null): Promise<CloudCredentials> {
      this.nextUser = user;
      await captureConsole(() =>
        runLogin(
          { console: this.base, json: true, open: false, poll: true, intervalSeconds: "5", timeoutSeconds: "300" },
          {
            client: this.client,
            listProjects: async () => ({ success: true, consoleUrl: this.base, total: 0, projects: [], items: [] }),
            sleep: async () => {},
            random: () => 0,
          },
        ),
      );
      const saved = readCloudCredentials();
      if (!saved) throw new Error("the login was not saved");
      return saved;
    }

    /** The Console moves the session on (another process renewed it): the access token a CLI holds is no longer the current one. */
    expire(refresh: string): void {
      const session = this.sessions.find((candidate) => candidate.refresh === refresh);
      if (!session) throw new Error("no such session");
      const n = ++this.seq;
      session.access = `access-${n}`;
      this.owner.set(session.access, session.id);
    }

    sessionOf(credentials: CloudCredentials): SimSession {
      // A session is told by any token it ever issued (a renewal rotates them).
      const id = this.owner.get(credentials.refreshToken);
      const session = this.sessions.find((candidate) => candidate.id === id);
      if (!session) throw new Error("no such session");
      return session;
    }
  }

  const withFileBackend = async (prefix: string, run: () => Promise<void>): Promise<void> => {
    stateDir = await createIsolatedRaviState(prefix);
    const previous = process.env.RAVI_CLOUD_AUTH_BACKEND;
    const previousExit = process.exitCode ?? 0;
    process.exitCode = 0;
    process.env.RAVI_CLOUD_AUTH_BACKEND = "file";
    try {
      await run();
    } finally {
      process.exitCode = previousExit;
      if (previous === undefined) delete process.env.RAVI_CLOUD_AUTH_BACKEND;
      else process.env.RAVI_CLOUD_AUTH_BACKEND = previous;
    }
  };
  type LogoutResult = { success: boolean; loggedOut: boolean; revoked?: boolean; localRemoval?: string };
  const logout = async (sim: SimConsole): Promise<LogoutResult> =>
    (await captureConsole(() => runLogout({ json: true }, { client: sim.client }))).result;
  /** B is saved, selected, never revoked, and no logout request carried its session. */
  const expectUntouched = (sim: SimConsole, b: CloudCredentials, active: () => CloudCredentials | null) => {
    expect(active()?.refreshToken).toBe(b.refreshToken);
    expect(active()?.loginId).toBe(b.loginId);
    expect(sim.sessionOf(b).revoked).toBe(false);
    expect(sim.logouts.some((entry) => entry.sessionId === sim.sessionOf(b).id)).toBe(false);
  };

  it("a new login of the machine does not share the identity of the login it is saved next to", async () => {
    await withFileBackend("ravi-logout-n28-ids-", async () => {
      const sim = new SimConsole();
      const a = await sim.login({ email: "a@example.test" });
      const b = await sim.login({ email: "b@example.test" });
      // The Console gives both the one installation of the machine; each login still has its own name.
      expect(b.installationId).toBe(a.installationId);
      expect(b.loginId).toBeTruthy();
      expect(b.loginId).not.toBe(a.loginId);
    });
  });

  // A has no account id (the Console answered no user; me failed) and B arrives from another `ravi login` while A's logout is running.
  for (const arrives of [
    "while the logout request is out (the logout is accepted)",
    "while A's renewal is in flight (the logout was expired)",
  ] as const) {
    const expired = arrives.startsWith("while A's renewal");
    for (const bIs of ["another e-mail, no id", "no e-mail, no id", "named (has an id)"] as const) {
      it(`${bIs === "another e-mail, no id" ? "R2 (CDX-N7 reopened): " : ""}A has no id; B (${bIs}) logs in ${arrives}: B stays saved and selected, is never revoked, and the logout never carries it`, async () => {
        await withFileBackend("ravi-logout-n28-noid-", async () => {
          const sim = new SimConsole();
          const a = await sim.login(null);
          expect(a.user?.id).toBeUndefined();
          let b: CloudCredentials | null = null;
          const bUser =
            bIs === "another e-mail, no id"
              ? { email: "b@example.test" }
              : bIs === "named (has an id)"
                ? { id: "user-b", email: "b@example.test" }
                : null;
          const logsInB = async () => {
            b = await sim.login(bUser);
          };
          if (expired) {
            sim.expire(a.refreshToken);
            sim.onRefresh = logsInB;
          } else {
            sim.onLogout = logsInB;
          }
          const result = await logout(sim);
          expect(b).not.toBeNull();
          expectUntouched(sim, b as unknown as CloudCredentials, readCloudCredentials);
          // A's own session ended (the renewal was sent with A's, never B's).
          expect(sim.sessionOf(a).revoked).toBe(true);
          expect(result.revoked).toBe(true);
          // Not "removed" by luck: with nothing proving B is A's renewal and B naming nothing, the command says so.
          if (bIs === "no e-mail, no id") {
            expect(result).toMatchObject({
              localRemoval: "incomplete",
              loggedOut: false,
              success: false,
              incompleteReason: "names-nothing",
            });
            expect(process.exitCode).toBe(1);
          } else {
            expect(result.localRemoval).not.toBe("incomplete");
            expect(process.exitCode).toBe(0);
          }
        });
      });
    }
  }

  it("A has an id and B (no id, no e-mail) logs in while A's logout is out: A is removed, B stays saved and selected, never revoked", async () => {
    await withFileBackend("ravi-logout-n28-named-", async () => {
      const sim = new SimConsole();
      const a = await sim.login({ id: "user-a", email: "a@example.test" });
      let b: CloudCredentials | null = null;
      sim.onLogout = async () => {
        b = await sim.login(null);
      };
      const result = await logout(sim);
      expect(result).toMatchObject({ revoked: true, localRemoval: "removed", loggedOut: true });
      expect(readCloudCredentialsForUser("user-a")).toBeNull();
      expect(sim.sessionOf(a).revoked).toBe(true);
      expectUntouched(sim, b as unknown as CloudCredentials, readCloudCredentials);
    });
  });

  for (const expired of [false, true]) {
    it(`a renewal of A that nothing but its login name ties to A (no id, no e-mail) is removed with it (${expired ? "the logout was expired" : "the logout is accepted"})`, async () => {
      await withFileBackend("ravi-logout-n28-renewal-", async () => {
        const sim = new SimConsole();
        const a = await sim.login(null);
        // Another process renews A through the real renewal path while the logout request is out and saves the renewal.
        sim.onLogout = async () => {
          const renewed = await sim.client.refresh(
            { refreshToken: a.refreshToken, installationId: a.installationId },
            a,
          );
          expect(renewed.loginId).toBe(a.loginId);
          writeCloudCredentials(renewed);
        };
        if (expired) sim.expire(a.refreshToken);
        const result = await logout(sim);
        expect(result).toMatchObject({ localRemoval: "removed", loggedOut: true, success: true });
        expect(readCloudCredentials()).toBeNull();
        expect(sim.sessionOf(a).revoked).toBe(true);
        expect(process.exitCode).toBe(0);
      });
    });
  }

  for (const expired of [false, true]) {
    it(`R1 (sequential, no race): B (has an id) is saved, then A (no id) logs in and is the active login; logging A out removes A and keeps B saved, never revoked (${expired ? "the logout was expired" : "the logout is accepted"})`, async () => {
      await withFileBackend("ravi-logout-n28-r1-", async () => {
        const sim = new SimConsole();
        const b = await sim.login({ id: "user-b", email: "b@example.test" });
        const a = await sim.login(null);
        // The login of A did not take B's installation and date as its own identity.
        expect(a.loginId).not.toBe(b.loginId);
        expect(readCloudCredentials()?.refreshToken).toBe(a.refreshToken);
        if (expired) sim.expire(a.refreshToken);
        const result = await logout(sim);
        expect(result).toMatchObject({ revoked: true, loggedOut: true, success: true });
        expect(sim.sessionOf(a).revoked).toBe(true);
        expect(sim.sessionOf(b).revoked).toBe(false);
        expect(sim.logouts.some((entry) => entry.sessionId === sim.sessionOf(b).id)).toBe(false);
        expect(readCloudCredentialsForUser("user-b")?.refreshToken).toBe(b.refreshToken);
        // A was the selection; with A gone the selection is B, never nothing.
        expect(readCloudCredentials()?.refreshToken).toBe(b.refreshToken);
      });
    });
  }

  for (const expired of [true]) {
    it("CDX-B19 (file store), real login flow: two logins with no id share the legacy slot; B takes it while A's renewal is in flight and the slot cannot be read when the renewal is checked: nothing is written over B, no session of B is revoked, and B is whole and selected once the slot reads again", async () => {
      await withFileBackend("ravi-logout-b19-file-", async () => {
        const sim = new SimConsole();
        const a = await sim.login(null);
        const slotFile = getCloudUserCredentialsPath(getCloudAuthUsersDir(), "_legacy");
        let b: CloudCredentials | null = null;
        if (expired) sim.expire(a.refreshToken);
        sim.onRefresh = async () => {
          // `ravi login` of another login with no id takes the legacy slot; from now on the file cannot be read.
          b = await sim.login(null);
          chmodSync(slotFile, 0o000);
        };
        let outcome: unknown;
        try {
          outcome = await logout(sim);
        } catch (error) {
          // The command may stop with an error when the slot cannot be read: what matters is what was left on disk.
          outcome = error;
        } finally {
          chmodSync(slotFile, 0o600);
        }
        expect(outcome).toBeDefined();
        const saved = b as unknown as CloudCredentials;
        expect(readCloudCredentials()?.refreshToken).toBe(saved.refreshToken);
        expect(readCloudCredentials()?.loginId).toBe(saved.loginId);
        expect(sim.sessionOf(saved).revoked).toBe(false);
        expect(sim.logouts.some((entry) => entry.sessionId === sim.sessionOf(saved).id)).toBe(false);
        expect(sim.logouts.every((entry) => entry.sessionId === sim.sessionOf(a).id || entry.sessionId === null)).toBe(
          true,
        );
      });
    });
  }

  for (const learned of ["with the renewal itself", "later, through `me`"] as const) {
    it(`CDX-B20 / N30: a login saved before \`loginId\` existed (no account id, no e-mail), renewed by another process that learns the account id ${learned} while its logout runs and the remote logout then fails: the renewal is kept and said (incomplete, exit 1), never counted as removed, its Console session is never revoked and it stays selected`, async () => {
      await withFileBackend("ravi-logout-b20-", async () => {
        const sim = new SimConsole();
        const made = await sim.login(null);
        // A login saved before the field existed: no `loginId` on disk, no account id.
        const { loginId: _name, ...legacy } = made;
        writeCloudCredentials(legacy as CloudCredentials);
        expect(readCloudCredentials()?.loginId).toBeUndefined();
        let renewedToken = "";
        sim.onLogout = async () => {
          // Another terminal renews the very login through the real renewal path; the Console now knows the account.
          const renewed = await sim.client.refresh(
            { refreshToken: legacy.refreshToken, installationId: legacy.installationId },
            legacy as CloudCredentials,
          );
          expect(renewed.loginId).toBeUndefined();
          renewedToken = renewed.refreshToken;
          const named = { ...renewed, user: { id: "user-x", email: "x@example.test" } };
          if (learned === "with the renewal itself") {
            writeCloudCredentials(named);
          } else {
            // Saved without the id first (the slot of the old login), then rewritten with it after `me` (the account slot).
            writeCloudCredentials(renewed);
            writeCloudCredentials(named);
          }
        };
        const result = await logout(sim);
        expect(result).toMatchObject({
          localRemoval: "incomplete",
          loggedOut: false,
          success: false,
          incompleteReason: "may-be-renewal",
        });
        expect(process.exitCode).toBe(1);
        expect(readCloudCredentialsForUser("user-x")?.refreshToken).toBe(renewedToken);
        expect(readCloudCredentials()?.refreshToken).toBe(renewedToken);
        expect(sim.sessionOf(made).revoked).toBe(false);
      });
    });
  }

  it("N2: A has an e-mail and no id (saved before `loginId` existed); its renewal, saved by another process, learned the id and keeps the e-mail: kept and said, never removed", async () => {
    await withFileBackend("ravi-logout-b20-email-", async () => {
      const sim = new SimConsole();
      const made = await sim.login({ email: "a@example.test" });
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      let renewedToken = "";
      sim.onLogout = async () => {
        const renewed = await sim.client.refresh(
          { refreshToken: legacy.refreshToken, installationId: legacy.installationId },
          legacy as CloudCredentials,
        );
        renewedToken = renewed.refreshToken;
        writeCloudCredentials({ ...renewed, user: { id: "user-a", email: "a@example.test" } });
      };
      const result = await logout(sim);
      expect(result).toMatchObject({ localRemoval: "incomplete", incompleteReason: "may-be-renewal", success: false });
      expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(renewedToken);
      expect(sim.sessionOf(made).revoked).toBe(false);
    });
  });

  it("N2: another account saved before `loginId` existed, with another installation date, is not a possible renewal: the logged-out login is removed and the command says removed (exit 0)", async () => {
    await withFileBackend("ravi-logout-b20-date-", async () => {
      const sim = new SimConsole();
      const other = await sim.login({ id: "user-n", email: "n@example.test" });
      const { loginId: _otherName, ...otherLegacy } = other;
      writeCloudCredentials({ ...otherLegacy, createdAt: "2026-01-01T00:00:00.000Z" } as CloudCredentials);
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      // The logged-out login has its own origin date, not the one of the account saved next to it.
      writeCloudCredentials({ ...legacy, createdAt: "2026-02-02T00:00:00.000Z" } as CloudCredentials);
      const result = await logout(sim);
      expect(result).toMatchObject({ localRemoval: "removed", success: true, revoked: true });
      expect(process.exitCode).toBe(0);
      expect(sim.sessionOf(other).revoked).toBe(false);
      expect(readCloudCredentialsForUser("user-n")?.refreshToken).toBe(other.refreshToken);
    });
  });

  it("N1: the text of an incomplete removal says why and which command to run, and never prints an account id, an e-mail or a token", async () => {
    await withFileBackend("ravi-logout-b20-text-", async () => {
      const sim = new SimConsole();
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      let renewedToken = "";
      sim.onLogout = async () => {
        const renewed = await sim.client.refresh(
          { refreshToken: legacy.refreshToken, installationId: legacy.installationId },
          legacy as CloudCredentials,
        );
        renewedToken = renewed.refreshToken;
        writeCloudCredentials({ ...renewed, user: { id: "user-x", email: "x@example.test" } });
      };
      const { output } = await captureConsole(() => runLogout({}, { client: sim.client }));
      expect(output).toContain("may be this one");
      expect(output).toContain("ravi whoami");
      expect(output).not.toContain("no name and no e-mail");
      for (const secret of ["user-x", "x@example.test", renewedToken, legacy.refreshToken]) {
        expect(output).not.toContain(secret);
      }
    });
  });

  it("N1 (the token of a saved slot changed): the slot of an account saved before `loginId` existed is overwritten by the renewal of the logged-out login that learned that account while the logout runs: the changed token is a possible renewal, kept and said (incomplete, exit 1), never removed", async () => {
    await withFileBackend("ravi-logout-n1-changed-", async () => {
      const sim = new SimConsole();
      const x = await sim.login({ id: "user-x", email: "x@example.test" });
      const { loginId: _xName, ...xLegacy } = x;
      writeCloudCredentials(xLegacy as CloudCredentials);
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      let renewedToken = "";
      sim.failNextLogout = true;
      sim.onLogout = async () => {
        sim.expire(legacy.refreshToken);
        const renewed = await sim.client.refresh(
          { refreshToken: legacy.refreshToken, installationId: legacy.installationId },
          legacy as CloudCredentials,
        );
        renewedToken = renewed.refreshToken;
        // The account the renewal learned has a slot already (saved before this version): its token changes. The renewal does not
        // take the selection (the old login stays where it was), so only the changed token of that slot says it may be a renewal.
        writeCloudCredentials({ ...renewed, user: { id: "user-x", email: "x@example.test" } }, process.env, {
          activateIf: () => false,
        });
      };
      const result = await logout(sim);
      expect(result).toMatchObject({ localRemoval: "incomplete", incompleteReason: "may-be-renewal", success: false });
      expect(readCloudCredentialsForUser("user-x")?.refreshToken).toBe(renewedToken);
      expect(sim.sessionOf(made).revoked).toBe(false);
    });
  });

  it("COR-N4: the slot of the logged-out login itself cannot be read when the logout checks what is left: the command stops with an error (never a success) and the login is intact once it can be read", async () => {
    await withFileBackend("ravi-logout-n4-own-slot-", async () => {
      const sim = new SimConsole();
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      const ownSlot = getCloudUserCredentialsPath(getCloudAuthUsersDir(), "_legacy");
      sim.failNextLogout = true;
      sim.onLogout = async () => {
        chmodSync(ownSlot, 0o000);
      };
      let error: unknown = null;
      try {
        await logout(sim);
      } catch (caught) {
        error = caught;
      } finally {
        chmodSync(ownSlot, 0o600);
      }
      expect(error).not.toBeNull();
      expect(readCloudCredentials()?.refreshToken).toBe(legacy.refreshToken);
      expect(sim.sessionOf(made).revoked).toBe(false);
    });
  });

  it("CDX-B20 control: another account with an id, saved before `loginId` existed and unchanged while the logout runs, is not a possible renewal: it is kept, selected after the removal and never revoked, and the logout says removed (exit 0)", async () => {
    await withFileBackend("ravi-logout-b20-control-", async () => {
      const sim = new SimConsole();
      const other = await sim.login({ id: "user-c", email: "c@example.test" });
      const { loginId: _otherName, ...otherLegacy } = other;
      writeCloudCredentials(otherLegacy as CloudCredentials);
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      const result = await logout(sim);
      expect(result).toMatchObject({ localRemoval: "removed", success: true, revoked: true });
      expect(process.exitCode).toBe(0);
      expect(sim.sessionOf(made).revoked).toBe(true);
      expect(sim.sessionOf(other).revoked).toBe(false);
      expect(sim.logouts.some((entry) => entry.sessionId === sim.sessionOf(other).id)).toBe(false);
      expect(readCloudCredentialsForUser("user-c")?.refreshToken).toBe(other.refreshToken);
      // With the logged-out login gone, the other account is the selected one (the promotion of the store).
      expect(readCloudCredentials()?.refreshToken).toBe(other.refreshToken);
    });
  });

  // The renewal of a login saved before `loginId` existed is made by the REAL `whoami` of another terminal while the logout
  // request is out: the Console tells the account (and the machine's installation) with the renewal itself or with `me`, and
  // the logout request then fails. Nothing ties the renewal to the old login except that it is new and has no name.
  for (const learns of ["with the renewal", "through `me`"] as const) {
    it(`CDX-B20 / N30 (real whoami, installation changed): a login saved before \`loginId\`, renewed by \`ravi whoami\` in another terminal that learns the account and a new installation ${learns}: the renewal is kept and selected, never removed or revoked, and the logout says incomplete (exit 1)`, async () => {
      await withFileBackend("ravi-logout-b20-whoami-", async () => {
        const sim = new SimConsole();
        const made = await sim.login(null);
        const { loginId: _name, ...legacy } = made;
        writeCloudCredentials(legacy as CloudCredentials);
        sim.meUser = { id: "user-x", email: "x@example.test" };
        sim.meInstallation = "ins_official";
        sim.refreshReveals = learns === "with the renewal";
        // The access token the old login holds is no longer the current one: `whoami` renews it.
        sim.expire(legacy.refreshToken);
        sim.failNextLogout = true;
        sim.onLogout = async () => {
          await captureConsole(() => runWhoami({ json: true }, { client: sim.client }));
        };
        const result = await logout(sim);
        expect(result).toMatchObject({ localRemoval: "incomplete", loggedOut: false, success: false, revoked: false });
        expect(process.exitCode).toBe(1);
        const kept = readCloudCredentialsForUser("user-x");
        expect(kept?.installationId).toBe("ins_official");
        expect(kept?.loginId).toBeUndefined();
        expect(readCloudCredentials()?.refreshToken).toBe(kept?.refreshToken);
        expect(sim.sessionOf(made).revoked).toBe(false);
      });
    });
  }

  it("COR-N3, lock unavailable vs acquired: a logout that begins while the lock is held for the whole wait stops before it asks the Console for anything (a retryable local error, nothing changed, the renewal and the neighbour as saved); the same logout once the lock is free reads the renewal and removes it, the neighbour intact", async () => {
    await withFileBackend("ravi-logout-n1-race-", async () => {
      const previousWait = process.env[STORE_WRITE_LOCK_WAIT_ENV];
      process.env[STORE_WRITE_LOCK_WAIT_ENV] = "50";
      try {
        const sim = new SimConsole();
        // Another account saved before this version, unchanged all along.
        const neighbour = await sim.login({ id: "user-c", email: "c@example.test" });
        const { loginId: _neighbourName, ...neighbourLegacy } = neighbour;
        writeCloudCredentials(neighbourLegacy as CloudCredentials);
        const made = await sim.login(null);
        const { loginId: _name, ...legacy } = made;
        writeCloudCredentials(legacy as CloudCredentials);
        // The renewal (rotated token) that another terminal saves, having learned the account.
        sim.expire(legacy.refreshToken);
        const renewed = await sim.client.refresh(
          { refreshToken: legacy.refreshToken, installationId: legacy.installationId },
          legacy as CloudCredentials,
        );
        let pending: Promise<LogoutResult> | null = null;
        writeCloudCredentials({ ...renewed, user: { id: "user-x", email: "x@example.test" } }, process.env, {
          activateIf: () => true,
          // The slot is saved, the selection has not moved: the logout begins now, in the middle of the writer, and the lock
          // is not available for its whole wait.
          afterActivationDecision: () => {
            pending = logout(sim);
          },
        });
        let busy: unknown = null;
        await (pending as unknown as Promise<LogoutResult>).catch((error: unknown) => {
          busy = error;
        });
        expect(busy).toBeInstanceOf(LocalLoginStoreError);
        expect(busy).toMatchObject({ failure: "busy", code: "SERVER_UNAVAILABLE", retryable: true });
        // It never asked the Console: nothing was revoked, nothing was removed, the renewal and the neighbour stay as saved.
        expect(sim.logouts).toHaveLength(0);
        expect(readCloudCredentials()?.refreshToken).toBe(renewed.refreshToken);
        expect(readCloudCredentialsForUser("user-x")?.refreshToken).toBe(renewed.refreshToken);
        expect(readCloudCredentialsForUser("user-c")?.refreshToken).toBe(neighbour.refreshToken);
        expect(sim.sessionOf(made).revoked).toBe(false);
        expect(sim.sessionOf(neighbour).revoked).toBe(false);

        // The lock is free now: the same logout reads the renewal whole and removes it, the neighbour untouched.
        const after = await logout(sim);
        expect(after).toMatchObject({ localRemoval: "removed", success: true, revoked: true });
        expect(readCloudCredentialsForUser("user-x")).toBeNull();
        expect(readCloudCredentialsForUser("user-c")?.refreshToken).toBe(neighbour.refreshToken);
        expect(sim.sessionOf(made).revoked).toBe(true);
        expect(sim.sessionOf(neighbour).revoked).toBe(false);
      } finally {
        if (previousWait === undefined) delete process.env[STORE_WRITE_LOCK_WAIT_ENV];
        else process.env[STORE_WRITE_LOCK_WAIT_ENV] = previousWait;
      }
    });
  });

  it("CDX-B20 (the last read fails): after the renewal is saved, the slot that holds it cannot be read when the logout checks what is left: the logout cannot confirm and says incomplete (exit 1), and the renewal is intact once it can be read again", async () => {
    await withFileBackend("ravi-logout-b20-unreadable-", async () => {
      const sim = new SimConsole();
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      sim.meUser = { id: "user-x", email: "x@example.test" };
      sim.meInstallation = "ins_official";
      sim.expire(legacy.refreshToken);
      sim.failNextLogout = true;
      const slotFile = getCloudUserCredentialsPath(getCloudAuthUsersDir(), "user-x");
      sim.onLogout = async () => {
        await captureConsole(() => runWhoami({ json: true }, { client: sim.client }));
        chmodSync(slotFile, 0o000);
      };
      let outcome: unknown;
      try {
        outcome = await logout(sim);
      } catch (error) {
        outcome = error;
      } finally {
        chmodSync(slotFile, 0o600);
      }
      // The slot that cannot be read is not the login's own (that one is gone, promoted): the command says it cannot confirm.
      expect(outcome).not.toBeInstanceOf(Error);
      expect(outcome).toMatchObject({ localRemoval: "incomplete", success: false, incompleteReason: "unconfirmed" });
      expect(readCloudCredentialsForUser("user-x")).not.toBeNull();
      expect(sim.sessionOf(made).revoked).toBe(false);
    });
  });

  it("the file that names the selection exists and cannot be read at the start of the logout: it is not 'no login saved' (an error, nothing changed, the login saved is intact)", async () => {
    await withFileBackend("ravi-logout-pointer-unreadable-", async () => {
      const sim = new SimConsole();
      const made = await sim.login({ id: "user-a", email: "a@example.test" });
      writeFileSync(join(getCloudAuthDir(), "active.json"), "{broken", { mode: 0o600 });
      let error: unknown = null;
      try {
        await logout(sim);
      } catch (caught) {
        error = caught;
      }
      expect(error).not.toBeNull();
      expect(sim.logouts).toHaveLength(0);
      expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(made.refreshToken);
    });
  });

  /** The real `ravi logout` process (text or JSON) on this isolated state: no Console is reachable, none is needed to stop. */
  const runLogoutProcess = async (
    json: boolean,
    extraEnv: Record<string, string> = {},
    command = "logout",
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("RAVI_")) env[key] = value;
    }
    env.RAVI_STATE_DIR = stateDir as string;
    env.RAVI_CLOUD_AUTH_BACKEND = "file";
    env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
    env.HOME = join(stateDir as string, "home");
    Object.assign(env, extraEnv);
    mkdirSync(env.HOME, { recursive: true });
    const child = spawn(["bun", join(import.meta.dir, "..", "index.ts"), command, ...(json ? ["--json"] : [])], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  };

  for (const [label, body] of [
    ["the JSON does not parse", "{broken"],
    ["it names nobody", '{"version":1,"activeUserId":"","backend":"file"}'],
  ] as const) {
    it(`the selection that cannot be read (${label}), through the real ravi logout process: the logout says it was not completed, is not retryable, exits 1, blames no Console and the saved login is intact`, async () => {
      await withFileBackend("ravi-logout-selection-cli-", async () => {
        const sim = new SimConsole();
        const made = await sim.login({ id: "user-a", email: "a@example.test" });
        writeFileSync(join(getCloudAuthDir(), "active.json"), body, { mode: 0o600 });

        const json = await runLogoutProcess(true);
        expect(json.code).toBe(1);
        const envelope = JSON.parse(json.stdout.slice(json.stdout.indexOf("{"))) as {
          success: boolean;
          error: Record<string, unknown> & { context: Record<string, unknown> };
        };
        expect(envelope.success).toBe(false);
        expect(envelope.error.code).toBe("CREDENTIALS_INVALID");
        expect(envelope.error.retryable).toBe(false);
        expect(String(envelope.error.message)).toContain("so the logout was not completed");
        expect(String(envelope.error.message)).toContain("no saved login was removed and no session was revoked");
        expect(String(envelope.error.suggestedAction)).toContain("repeating the logout does not help");
        expect(String(envelope.error.suggestedAction)).toContain("'ravi login'");
        expect(envelope.error.context.provider).toBe("local");

        const text = await runLogoutProcess(false);
        expect(text.code).toBe(1);
        expect(text.stderr).toContain("CREDENTIALS_INVALID: The saved selection of the active Ravi login");
        expect(text.stderr).toContain("Next: repeating the logout does not help");

        // Neither output blames the Console nor prints an id, an e-mail or a token.
        for (const output of [json.stdout + json.stderr, text.stdout + text.stderr]) {
          expect(output).not.toContain("Console service is unavailable");
          expect(output).not.toContain("retry when the provider is available");
          expect(output).not.toContain("user-a");
          expect(output).not.toContain("a@example.test");
          expect(output).not.toContain(made.refreshToken);
          expect(output).not.toContain(made.accessToken);
        }
        // Nothing was removed and no session was revoked.
        expect(sim.logouts).toHaveLength(0);
        expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(made.refreshToken);
        expect(sim.sessionOf(made).revoked).toBe(false);
      });
    }, 120000);
  }

  it("the recovery the error names works: ravi login saves the selection again and the logout then removes that login (the one saved before stays on this machine)", async () => {
    await withFileBackend("ravi-logout-selection-recovery-", async () => {
      const sim = new SimConsole();
      const before = await sim.login({ id: "user-a", email: "a@example.test" });
      writeFileSync(join(getCloudAuthDir(), "active.json"), "{broken", { mode: 0o600 });
      let error: unknown = null;
      try {
        await logout(sim);
      } catch (caught) {
        error = caught;
      }
      expect((error as { name?: string } | null)?.name).toBe("LocalLoginStoreError");
      const after = await sim.login({ id: "user-b", email: "b@example.test" });
      expect(readCloudCredentials()?.refreshToken).toBe(after.refreshToken);
      const result = await logout(sim);
      expect(result).toMatchObject({ localRemoval: "removed", success: true, revoked: true });
      expect(sim.sessionOf(after).revoked).toBe(true);
      // The login that was saved before is not lost by the recovery, and its session was never touched.
      expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(before.refreshToken);
      expect(sim.sessionOf(before).revoked).toBe(false);
      // The step the error names after the logout: `whoami` now shows the login that was hidden (the selection moved to it), and
      // running the logout again takes it out, with its session revoked: nothing is left saved.
      expect(readCloudCredentials()?.refreshToken).toBe(before.refreshToken);
      const again = await logout(sim);
      expect(again).toMatchObject({ localRemoval: "removed", success: true, revoked: true });
      expect(sim.sessionOf(before).revoked).toBe(true);
      expect(readCloudCredentials()).toBeNull();
    });
  });

  it("the unreadable selection through the real `ravi whoami` process: it does not repeat the logout's error, it says there is no login to use and points to `ravi login`, the step the logout names", async () => {
    await withFileBackend("ravi-whoami-selection-", async () => {
      const sim = new SimConsole();
      const made = await sim.login({ id: "user-a", email: "a@example.test" });
      writeFileSync(join(getCloudAuthDir(), "active.json"), "{broken", { mode: 0o600 });
      const who = await runLogoutProcess(true, {}, "whoami");
      expect(who.code).toBe(1);
      const envelope = JSON.parse(who.stdout.slice(who.stdout.indexOf("{"))) as { error: Record<string, unknown> };
      expect(envelope.error.code).toBe("AUTH_REQUIRED");
      expect(String(envelope.error.suggestedAction)).toContain("ravi login");
      // Not the logout's local error, and no id, e-mail or token.
      expect(who.stdout + who.stderr).not.toContain("so the logout was not completed");
      expect(who.stdout + who.stderr).not.toContain(made.refreshToken);
      expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(made.refreshToken);
    });
  }, 120000);

  it("the selection file with the wrong mode keeps its behaviour: through the real process, CREDENTIALS_INVALID with the catalog words, exit 1, the saved login intact", async () => {
    await withFileBackend("ravi-logout-selection-mode-", async () => {
      const sim = new SimConsole();
      const made = await sim.login({ id: "user-a", email: "a@example.test" });
      chmodSync(join(getCloudAuthDir(), "active.json"), 0o644);
      const json = await runLogoutProcess(true);
      expect(json.code).toBe(1);
      const envelope = JSON.parse(json.stdout.slice(json.stdout.indexOf("{"))) as { error: Record<string, unknown> };
      expect(envelope.error.code).toBe("CREDENTIALS_INVALID");
      expect(envelope.error.message).toBe("Console credentials are invalid.");
      chmodSync(join(getCloudAuthDir(), "active.json"), 0o600);
      expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(made.refreshToken);
      expect(sim.logouts).toHaveLength(0);
    });
  }, 120000);

  it("the lock file of the saved logins cannot be opened (something else is in its place): not retryable, with the access or the file as the next step, never said to be another process, nothing removed, the login intact", async () => {
    await withFileBackend("ravi-logout-lockfile-", async () => {
      const sim = new SimConsole();
      const made = await sim.login({ id: "user-a", email: "a@example.test" });
      const lockPath = join(getCloudAuthDir(), "store.lock");
      rmSync(lockPath, { force: true });
      mkdirSync(lockPath);
      try {
        const json = await runLogoutProcess(true);
        expect(json.code).toBe(1);
        const envelope = JSON.parse(json.stdout.slice(json.stdout.indexOf("{"))) as { error: Record<string, unknown> };
        expect(envelope.error.code).toBe("CREDENTIALS_INVALID");
        expect(envelope.error.retryable).toBe(false);
        expect(String(envelope.error.message)).toContain("lock file of the saved logins");
        expect(String(envelope.error.message)).toContain("cannot be opened with the access of this user");
        expect(String(envelope.error.message)).toContain("no saved login was removed and no session was revoked");
        expect(String(envelope.error.message)).not.toContain("another process");
        expect(String(envelope.error.suggestedAction)).toContain("restore the access of this user");
        expect(String(envelope.error.suggestedAction)).toContain("remove it");
        expect(json.stdout + json.stderr).not.toContain("Console service is unavailable");
        expect(json.stdout + json.stderr).not.toContain(made.refreshToken);
        const text = await runLogoutProcess(false);
        expect(text.code).toBe(1);
        expect(text.stderr).toContain("CREDENTIALS_INVALID: The lock file of the saved logins");
      } finally {
        rmSync(lockPath, { recursive: true, force: true });
      }
      // Nothing was removed and the Console was never asked.
      expect(sim.logouts).toHaveLength(0);
      expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(made.refreshToken);
      expect(sim.sessionOf(made).revoked).toBe(false);
    });
  }, 120000);

  it("COR-N3, through the real process: the store lock is held for the whole wait, so the logout stops before it asks the Console for anything: exit 1, retryable, local words (not the Console's), nothing changed; once the lock is free the same logout removes the login", async () => {
    await withFileBackend("ravi-logout-busy-cli-", async () => {
      const sim = new SimConsole();
      const server = sim.listen();
      try {
        const made = await sim.login({ id: "user-a", email: "a@example.test" });
        const holder = acquireStoreWriteLock(process.env);
        expect(holder).not.toBeNull();
        try {
          const json = await runLogoutProcess(true, { [STORE_WRITE_LOCK_WAIT_ENV]: "200" });
          expect(json.code).toBe(1);
          const envelope = JSON.parse(json.stdout.slice(json.stdout.indexOf("{"))) as {
            error: Record<string, unknown> & { context: Record<string, unknown> };
          };
          expect(envelope.error.code).toBe("SERVER_UNAVAILABLE");
          expect(envelope.error.retryable).toBe(true);
          expect(String(envelope.error.message)).toContain("are being changed by another process");
          expect(String(envelope.error.message)).toContain("no saved login was removed and no session was revoked");
          expect(String(envelope.error.suggestedAction)).toContain("run 'ravi logout' again in a moment");
          expect(envelope.error.context.provider).toBe("local");
          const text = await runLogoutProcess(false, { [STORE_WRITE_LOCK_WAIT_ENV]: "200" });
          expect(text.code).toBe(1);
          expect(text.stderr).toContain("SERVER_UNAVAILABLE: The saved logins of this machine are being changed");
          for (const output of [json.stdout + json.stderr, text.stdout + text.stderr]) {
            expect(output).not.toContain("Console service is unavailable");
            expect(output).not.toContain("user-a");
            expect(output).not.toContain(made.refreshToken);
          }
        } finally {
          holder?.release();
        }
        // It never asked the Console, and nothing changed.
        expect(sim.logouts).toHaveLength(0);
        expect(sim.sessionOf(made).revoked).toBe(false);
        expect(readCloudCredentialsForUser("user-a")?.refreshToken).toBe(made.refreshToken);
        // The lock is free: the same command logs out and removes the login.
        const free = await runLogoutProcess(true);
        expect(free.code).toBe(0);
        expect(JSON.parse(free.stdout.slice(free.stdout.indexOf("{")))).toMatchObject({
          success: true,
          localRemoval: "removed",
          revoked: true,
        });
        expect(readCloudCredentialsForUser("user-a")).toBeNull();
      } finally {
        server.stop(true);
      }
    });
  }, 120000);

  it("COR-N1: a login saved before loginId existed whose own renewal the Console refuses (the refusal removes it) is removed, exit 0; the neighbouring account stays saved, selected and never revoked", async () => {
    await withFileBackend("ravi-logout-cor-n1-", async () => {
      const sim = new SimConsole();
      const neighbour = await sim.login({ id: "user-c", email: "c@example.test" });
      const { loginId: _neighbourName, ...neighbourLegacy } = neighbour;
      writeCloudCredentials(neighbourLegacy as CloudCredentials);
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      // The Console revoked A's session: the logout request is answered with an expired session and the renewal is refused.
      sim.sessionOf(made).revoked = true;
      const result = await logout(sim);
      expect(result).toMatchObject({ localRemoval: "removed", success: true, loggedOut: true });
      expect(process.exitCode).toBe(0);
      expect(readCloudCredentialsForUser("_legacy")).toBeNull();
      // The neighbour is another account: never removed, never revoked, and it is the active login now.
      expect(readCloudCredentialsForUser("user-c")?.refreshToken).toBe(neighbour.refreshToken);
      expect(sim.sessionOf(neighbour).revoked).toBe(false);
      expect(sim.logouts.some((entry) => entry.sessionId === sim.sessionOf(neighbour).id)).toBe(false);
    });
  });

  it("COR-N1 control: the same refusal when another login with no name took the slot of A meanwhile: that login is never removed or revoked, and the logout does not say it removed it", async () => {
    await withFileBackend("ravi-logout-cor-n1-control-", async () => {
      const sim = new SimConsole();
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      sim.sessionOf(made).revoked = true;
      // While the refusal is being answered another login with no name (B) takes the single legacy slot and the selection.
      let other: CloudCredentials | null = null;
      sim.onRefresh = async () => {
        other = await sim.login(null);
      };
      const result = await logout(sim);
      expect(other).not.toBeNull();
      const b = other as unknown as CloudCredentials;
      expect(sim.sessionOf(b).revoked).toBe(false);
      expect(sim.logouts.some((entry) => entry.sessionId === sim.sessionOf(b).id)).toBe(false);
      expect(readCloudCredentials()?.refreshToken).toBe(b.refreshToken);
      // B is kept and the command says it could not tell (incomplete), never "removed" for a login that is not A's.
      expect(result).toMatchObject({ localRemoval: "incomplete", success: false });
      expect(process.exitCode).toBe(1);
    });
  });

  it("CDX-B20 control (real absence): nothing else is saved and the login is removed with the logout: removed, exit 0, and a saved login that was never renewed is not reported", async () => {
    await withFileBackend("ravi-logout-b20-absent-", async () => {
      const sim = new SimConsole();
      const made = await sim.login(null);
      const { loginId: _name, ...legacy } = made;
      writeCloudCredentials(legacy as CloudCredentials);
      const result = await logout(sim);
      expect(result).toMatchObject({ localRemoval: "removed", success: true, revoked: true });
      expect(process.exitCode).toBe(0);
      expect(readCloudCredentials()).toBeNull();
    });
  });

  it("the exit code the process had when a test began is the one it has afterwards, also when it was not zero", async () => {
    const entry = process.exitCode;
    process.exitCode = 3;
    await withFileBackend("ravi-logout-exit-", async () => {
      const sim = new SimConsole();
      await sim.login(null);
      sim.onLogout = async () => {
        await sim.login(null);
      };
      expect((await logout(sim)).localRemoval).toBe("incomplete");
      expect(process.exitCode).toBe(1);
    });
    expect(process.exitCode).toBe(3);
    process.exitCode = entry ?? 0;
  });

  it("CDX-N9: the early returns of the logout say what was removed too", async () => {
    await withFileBackend("ravi-logout-n9-", async () => {
      const sim = new SimConsole();
      const none = await logout(sim);
      expect(none).toMatchObject({ success: true, loggedOut: false, revoked: false, localRemoval: "none-found" });
    });
  });

  it("N29: an incomplete local removal is a failure the exit code shows; a complete one is not", async () => {
    await withFileBackend("ravi-logout-n29-", async () => {
      const sim = new SimConsole();
      await sim.login(null);
      sim.onLogout = async () => {
        await sim.login(null);
      };
      process.exitCode = 0;
      const incomplete = await logout(sim);
      expect(incomplete).toMatchObject({ success: false, loggedOut: false, localRemoval: "incomplete" });
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
      const second = new SimConsole();
      await second.login({ id: "user-c", email: "c@example.test" });
      await logout(second);
      expect(process.exitCode).toBe(0);
    });
  });

  it("N29, through the real `ravi logout` process: exit 1 and the JSON says the removal is incomplete; exit 0 when it is complete", async () => {
    await withFileBackend("ravi-logout-n29-cli-", async () => {
      const sim = new SimConsole();
      const server = sim.listen();
      try {
        const runCli = async (): Promise<{ code: number; json: Record<string, unknown> }> => {
          const env: Record<string, string> = {};
          for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined && !key.startsWith("RAVI_")) env[key] = value;
          }
          env.RAVI_STATE_DIR = stateDir as string;
          env.RAVI_CLOUD_AUTH_BACKEND = "file";
          env.RAVI_SUPPRESS_AUDIT_EVENTS = "1";
          env.HOME = join(stateDir as string, "home");
          mkdirSync(env.HOME, { recursive: true });
          const child = spawn(["bun", join(import.meta.dir, "..", "index.ts"), "logout", "--json"], {
            env,
            stdout: "pipe",
            stderr: "pipe",
          });
          const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
          return { code, json: JSON.parse(out.slice(out.indexOf("{"))) as Record<string, unknown> };
        };
        // A: no id, no e-mail. B (the same) logs in while A's logout request is out: nothing proves B is A's renewal.
        await sim.login(null);
        sim.onLogout = async () => {
          await sim.login(null);
        };
        const incomplete = await runCli();
        expect(incomplete.code).toBe(1);
        expect(incomplete.json).toMatchObject({ success: false, loggedOut: false, localRemoval: "incomplete" });
        // A complete removal exits 0.
        sim.onLogout = null;
        await sim.login({ id: "user-d", email: "d@example.test" });
        const complete = await runCli();
        expect(complete.code).toBe(0);
        expect(complete.json).toMatchObject({ success: true, loggedOut: true, localRemoval: "removed" });
      } finally {
        server.stop(true);
      }
    });
  }, 120000);
});

describe("cloud auth login polling", () => {
  it("retries AUTH_PENDING on the same device code until exchange succeeds", async () => {
    const harness = scriptedLoginHarness({
      exchanges: [loginErrorResponse("AUTH_PENDING", 409), loginSuccessResponse()],
    });

    const { result } = await harness.run();

    expect(result).toMatchObject({ success: true });
    expect(harness.sleeps).toEqual([5_000]);
    expect(harness.exchangeBodies).toHaveLength(2);
    expectSameDeviceGrant(harness.exchangeBodies, harness.deviceStarts());
  });

  it("retries RATE_LIMITED using Retry-After and keeps the device code", async () => {
    const harness = scriptedLoginHarness({
      exchanges: [loginErrorResponse("RATE_LIMITED", 429, { "Retry-After": "15" }), loginSuccessResponse()],
    });

    await harness.run();

    expect(harness.sleeps).toEqual([15_000]);
    expect(harness.exchangeBodies).toHaveLength(2);
    expectSameDeviceGrant(harness.exchangeBodies, harness.deviceStarts());
  });

  it("backs off RATE_LIMITED with jitter when Retry-After is absent", async () => {
    const rolls = [0, 1];
    const harness = scriptedLoginHarness({
      exchanges: [
        loginErrorResponse("RATE_LIMITED", 429),
        loginErrorResponse("RATE_LIMITED", 429),
        loginSuccessResponse(),
      ],
      random: () => rolls.shift() ?? 0,
    });

    await harness.run();

    expect(harness.sleeps).toEqual([5_000, 12_500]);
    expect(harness.exchangeBodies).toHaveLength(3);
    expectSameDeviceGrant(harness.exchangeBodies, harness.deviceStarts());
  });

  it("retries SERVER_UNAVAILABLE then succeeds on the same device code", async () => {
    const harness = scriptedLoginHarness({
      exchanges: [loginErrorResponse("SERVER_UNAVAILABLE", 503), loginSuccessResponse()],
    });

    await harness.run();

    expect(harness.sleeps).toEqual([5_000]);
    expect(harness.exchangeBodies).toHaveLength(2);
    expectSameDeviceGrant(harness.exchangeBodies, harness.deviceStarts());
  });

  it("throws non-retryable auth errors without sleeping", async () => {
    const harness = scriptedLoginHarness({
      exchanges: [loginErrorResponse("AUTH_EXPIRED", 401)],
    });

    await expect(harness.run()).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
    expect(harness.sleeps).toEqual([]);
    expect(harness.exchangeBodies).toHaveLength(1);
    expect(harness.deviceStarts()).toBe(1);
  });

  it("does not retry when polling is disabled", async () => {
    const harness = scriptedLoginHarness({
      exchanges: [loginErrorResponse("AUTH_PENDING", 409)],
      options: { poll: false },
    });

    await expect(harness.run()).rejects.toMatchObject({ code: "AUTH_PENDING" });
    expect(harness.sleeps).toEqual([]);
    expect(harness.exchangeBodies).toHaveLength(1);
  });

  it("stops AUTH_PENDING retries once the login deadline is reached", async () => {
    let now = 1_000_000;
    const harness = scriptedLoginHarness({
      exchanges: [
        loginErrorResponse("AUTH_PENDING", 409),
        loginErrorResponse("AUTH_PENDING", 409),
        loginErrorResponse("AUTH_PENDING", 409),
      ],
      options: { timeoutSeconds: "10", intervalSeconds: "5" },
      clock: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    await expect(harness.run()).rejects.toMatchObject({ code: "AUTH_PENDING" });
    expect(harness.sleeps).toEqual([5_000, 5_000]);
    expect(harness.exchangeBodies).toHaveLength(3);
    expectSameDeviceGrant(harness.exchangeBodies, harness.deviceStarts());
  });

  it("keeps the provider token and retries only the Console exchange after RATE_LIMITED", async () => {
    const harness = scriptedLoginHarness({
      providerTokens: [providerTokenResponse()],
      exchanges: [loginErrorResponse("RATE_LIMITED", 429, { "Retry-After": "3" }), loginSuccessResponse()],
    });

    const { result } = await harness.run();

    expect(result).toMatchObject({ success: true });
    expect(harness.sleeps).toEqual([3_000]);
    expect(harness.providerPolls()).toBe(1);
    expect(harness.exchangeBodies).toHaveLength(2);
    expect(harness.exchangeBodies.every((body) => body.workosAccessToken === "provider-access-secret")).toBe(true);
    expect(harness.exchangeBodies.every((body) => body.deviceCode === undefined)).toBe(true);
  });

  it("keeps polling the provider while it reports authorization_pending", async () => {
    const harness = scriptedLoginHarness({
      providerTokens: [oauthErrorResponse("authorization_pending", 400), providerTokenResponse()],
      exchanges: [loginSuccessResponse()],
    });

    await harness.run();

    expect(harness.sleeps).toEqual([5_000]);
    expect(harness.providerPolls()).toBe(2);
    expect(harness.exchangeBodies).toHaveLength(1);
  });

  it("does not retry a misconfigured provider client", async () => {
    const harness = scriptedLoginHarness({
      providerTokens: [oauthErrorResponse("invalid_client", 401)],
      exchanges: [],
    });

    await expect(harness.run()).rejects.toMatchObject({ code: "SERVER_UNAVAILABLE", retryable: false });
    expect(harness.sleeps).toEqual([]);
    expect(harness.providerPolls()).toBe(1);
    expect(harness.exchangeBodies).toHaveLength(0);
  });

  it("does not sleep past the deadline when Retry-After exceeds the remaining timeout", async () => {
    let now = 1_000_000;
    const harness = scriptedLoginHarness({
      exchanges: [loginErrorResponse("RATE_LIMITED", 429, { "Retry-After": "15" })],
      options: { timeoutSeconds: "10" },
      clock: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    await expect(harness.run()).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 15_000 });
    expect(harness.sleeps).toEqual([]);
    expect(harness.exchangeBodies).toHaveLength(1);
    expect(harness.deviceStarts()).toBe(1);
  });
});

async function captureConsole<T>(run: () => T | Promise<T>): Promise<{ output: string; result: T }> {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    const result = await run();
    return { output: lines.join("\n"), result };
  } finally {
    console.log = originalLog;
  }
}

function scriptedLoginHarness(input: {
  exchanges: Response[];
  /** Provider token endpoint responses. When set, login runs in provider (non console_device) mode. */
  providerTokens?: Response[];
  options?: { poll?: boolean; timeoutSeconds?: string; intervalSeconds?: string };
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  random?: () => number;
}) {
  const exchangeBodies: Array<Record<string, unknown>> = [];
  const sleeps: number[] = [];
  let deviceStarts = 0;
  let exchangeIndex = 0;
  let providerPolls = 0;
  const client = new ConsoleApiClient({
    consoleUrl: "https://console.example",
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/api/cli/auth/config") return loginConfigResponse(input.providerTokens !== undefined);
      if (url === PROVIDER_TOKEN_URL) {
        const response = input.providerTokens?.[providerPolls];
        providerPolls += 1;
        return response ?? oauthErrorResponse("expired_token", 400);
      }
      if (path === "/api/cli/auth/device") {
        deviceStarts += 1;
        return loginDeviceResponse();
      }
      if (path === "/api/cli/auth/exchange") {
        const raw = typeof init?.body === "string" ? init.body : "{}";
        exchangeBodies.push(JSON.parse(raw) as Record<string, unknown>);
        const response = input.exchanges[exchangeIndex];
        exchangeIndex += 1;
        return response ?? loginErrorResponse("SERVER_UNAVAILABLE", 503);
      }
      return loginErrorResponse("SERVER_UNAVAILABLE", 503);
    },
  });

  return {
    exchangeBodies,
    sleeps,
    deviceStarts: () => deviceStarts,
    providerPolls: () => providerPolls,
    run: () =>
      captureConsole(() =>
        runLogin(
          {
            console: "https://console.example",
            json: true,
            open: false,
            poll: true,
            intervalSeconds: "5",
            timeoutSeconds: "300",
            ...input.options,
          },
          {
            client,
            readCredentials: () => null,
            writeCredentials: () => {},
            listProjects: async () => ({
              success: true,
              consoleUrl: "https://console.example",
              total: 0,
              projects: [],
              items: [],
            }),
            sleep: async (ms) => {
              sleeps.push(ms);
              await input.sleep?.(ms);
            },
            clock: input.clock,
            random: input.random ?? (() => 0),
          },
        ),
      ),
  };
}

function expectSameDeviceGrant(bodies: Array<Record<string, unknown>>, deviceStarts: number) {
  expect(deviceStarts).toBe(1);
  expect(bodies.length).toBeGreaterThan(0);
  expect(bodies.every((body) => body.deviceCode === "device-secret")).toBe(true);
  expect(new Set(bodies.map((body) => body.installationId)).size).toBe(1);
}

function loginJson(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const PROVIDER_TOKEN_URL = "https://provider.example/oauth/token";

function loginConfigResponse(providerMode = false): Response {
  return loginJson({
    configured: true,
    clientId: "ravi-cli",
    ...(providerMode ? {} : { mode: "console_device" }),
    endpoints: {
      deviceAuthorization: "https://console.example/api/cli/auth/device",
      token: providerMode ? PROVIDER_TOKEN_URL : null,
    },
  });
}

function providerTokenResponse(): Response {
  return loginJson({ access_token: "provider-access-secret", token_type: "Bearer", expires_in: 300 });
}

function oauthErrorResponse(error: string, status: number): Response {
  return loginJson({ error }, status);
}

function loginDeviceResponse(): Response {
  return loginJson({
    device_code: "device-secret",
    user_code: "ABC",
    verification_uri: "https://console.example/device",
    verification_uri_complete: "https://console.example/device?user_code=ABC",
    expires_in: 600,
    interval: 5,
  });
}

function loginErrorResponse(code: string, status: number, headers: Record<string, string> = {}): Response {
  return loginJson({ error: { code, message: code } }, status, headers);
}

function loginSuccessResponse(): Response {
  return loginJson({
    accessToken: "login-access-secret",
    refreshToken: "login-refresh-secret",
    accessTokenExpiresAt: "2026-05-10T00:00:00.000Z",
    scopes: ["artifacts:publish"],
    user: { email: "alice@example.com" },
    organization: { id: "org_123", name: "Acme" },
  });
}

function makeCredentials(): CloudCredentials {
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
  };
}

describe("exit code isolation between tests (CDX-N11)", () => {
  it("a test may leave the exit code set (as a logout with an incomplete removal does)", () => {
    process.exitCode = 1;
  });

  it("the next test finds the exit code the file started with, also when it was not zero", () => {
    expect(process.exitCode ?? 0).toBe(exitCodeWhenTheFileLoaded);
  });
});
