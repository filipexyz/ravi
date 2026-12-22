import { afterEach, describe, expect, it, mock } from "bun:test";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { serve } from "bun";
import { ConsoleApiClient } from "../../cloud-auth/client.js";
import { readCloudLoginLost } from "../../cloud-auth/login-lost.js";
import {
  acquireStoreWriteLock,
  deleteCloudCredentialsIfHolding,
  getCloudAuthDir,
  readCloudCredentials,
  readCloudCredentialsForUser,
  STORE_WRITE_LOCK_WAIT_ENV,
  writeCloudCredentials,
} from "../../cloud-auth/storage.js";
import { CloudAuthError } from "../../cloud-auth/errors.js";
import type { CloudCredentials, CredentialExchangeInput } from "../../cloud-auth/types.js";
import { closeConsoleScopeStore, getConsoleScopeDefault } from "../../console-scope/store.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runLogin, runLogout, runWhoami } from "./cloud-auth.js";

let stateDir: string | null = null;

afterEach(async () => {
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
