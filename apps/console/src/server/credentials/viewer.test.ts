import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import type { ConsoleAuthState } from "@/lib/auth/session";
import {
  ConsoleWorkspaceSelectionRequiredError,
  getConsoleUserFromAuth,
  getConsoleWorkspace,
} from "@/server/console/workspace";
import { CredentialSubmitError, getCredentialPageState, type CredentialPageState } from "@/server/credentials/intakes";

import { handleCredentialSubmit, type CredentialSubmitDeps } from "../../app/api/credential-intakes/submit/handler";
import { credentialPageDeps, credentialPageForViewer, credentialViewerDeps, type CredentialPageDeps } from "./viewer";

// Isolated (no database): a removed member keeps a valid sign-in session. Opening the link or
// sending the form must neither reactivate nor recreate the membership, and both must refuse.

const RECIPIENT = "user-recipient";
const TOKEN = "t".repeat(43);
const ENVELOPE = { epk: `B${"Q".repeat(86)}`, iv: "AAAAAAAAAAAAAAAA", ct: "Y2lwaGVydGV4dC1ieXRlcy10YWc" };
const AUTH = { mode: "workos", viewer: { name: "Pessoa", email: "pessoa@example.test", mark: "P" } } as ConsoleAuthState;

type Membership = "active" | "removed" | "suspended" | undefined;

/** The organization as the doubles see it: one membership and one open request. */
function world(initial: Membership) {
  const state = { membership: initial, intake: { status: "open" as "open" | "submitted", envelope: null as unknown }, userReads: 0 };
  const form: CredentialPageState = {
    kind: "form",
    requestId: "req",
    target: "connection:omie:test",
    label: null,
    reason: "teste",
    fields: [{ name: "app_key", label: "App Key" }],
    publicKey: `B${"A".repeat(86)}`,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    requester: { name: "Pessoa", installation: "laptop", agent: null },
    keyFingerprint: "0000 0000 0000 0000",
  };
  // Same contract as intakes.ts: membership is read, never written.
  const pageState = async (input: { token: string; viewerUserId: string | null }): Promise<CredentialPageState> => {
    if (input.viewerUserId !== RECIPIENT) return { kind: "wrong_person" };
    if (state.intake.status !== "open") return { kind: "used" };
    if (state.membership !== "active") return { kind: "wrong_person" };
    return form;
  };
  const submit: CredentialSubmitDeps["submit"] = async (input) => {
    const page = await pageState({ token: input.token, viewerUserId: input.viewerUserId });
    if (page.kind !== "form") throw new CredentialSubmitError(409, page.kind);
    state.intake = { status: "submitted", envelope: input.envelope };
    return { ok: true };
  };
  // The session is still valid: it always names the recipient's account, and it touches no membership.
  const getUser = async () => {
    state.userReads += 1;
    return { id: RECIPIENT };
  };
  const pageDeps: CredentialPageDeps = { getUser, pageState };
  const submitDeps: CredentialSubmitDeps = {
    getUser,
    openRequest: async () => ({ auth: AUTH, requestId: "req-test" }),
    submit,
  };
  return { state, pageDeps, submitDeps };
}

function post() {
  return new NextRequest("https://console.example.test/api/credential-intakes/submit", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://console.example.test" },
    body: JSON.stringify({ token: TOKEN, envelope: ENVELOPE }),
  });
}

describe("credential link with a removed membership and a valid session", () => {
  test("removed before opening: the page and the submission refuse, and the membership stays removed", async () => {
    for (const before of ["removed", "suspended", undefined] as const) {
      const { state, pageDeps, submitDeps } = world(before);
      expect((await credentialPageForViewer({ auth: AUTH, token: TOKEN }, pageDeps)).kind).toBe("wrong_person");
      const response = await handleCredentialSubmit(post(), submitDeps);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe("wrong_person");
      expect(state.membership).toBe(before);
      expect(state.intake).toEqual({ status: "open", envelope: null });
    }
  });

  test("removed between opening and sending: the submission refuses and nothing is restored", async () => {
    const { state, pageDeps, submitDeps } = world("active");
    expect((await credentialPageForViewer({ auth: AUTH, token: TOKEN }, pageDeps)).kind).toBe("form");
    state.membership = "removed";
    const response = await handleCredentialSubmit(post(), submitDeps);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("wrong_person");
    expect(state.membership).toBe("removed");
    expect(state.intake).toEqual({ status: "open", envelope: null });
  });

  test("positive control: an active member opens the form and sends the envelope once", async () => {
    const { state, pageDeps, submitDeps } = world("active");
    expect((await credentialPageForViewer({ auth: AUTH, token: TOKEN }, pageDeps)).kind).toBe("form");
    const response = await handleCredentialSubmit(post(), submitDeps);
    expect(response.status).toBe(200);
    expect(state.intake).toEqual({ status: "submitted", envelope: ENVELOPE });
    expect(state.membership).toBe("active");
    expect(state.userReads).toBe(2);
  });

  test("a sign-in with no usable account is refused without reaching the request", async () => {
    const { state, pageDeps, submitDeps } = world("active");
    const noAccount = async () => {
      throw new ConsoleWorkspaceSelectionRequiredError([]);
    };
    let submitted = false;
    expect((await credentialPageForViewer({ auth: AUTH, token: TOKEN }, { ...pageDeps, getUser: noAccount })).kind).toBe("wrong_person");
    const response = await handleCredentialSubmit(post(), {
      ...submitDeps,
      getUser: noAccount,
      submit: async () => {
        submitted = true;
        return { ok: true };
      },
    });
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("wrong_person");
    expect(submitted).toBe(false);
    expect(state.intake.status).toBe("open");
  });

  test("a failure that is not a refusal answers 503, not a wrong-person refusal", async () => {
    const { submitDeps } = world("active");
    const down = async (): Promise<{ id: string }> => {
      throw new Error("database unavailable");
    };
    const response = await handleCredentialSubmit(post(), { ...submitDeps, getUser: down });
    expect(response.status).toBe(503);
  });

  test("the page and the submit route resolve the account only, never the workspace sync that reactivates", () => {
    expect(credentialViewerDeps.getUser).toBe(getConsoleUserFromAuth);
    expect(credentialPageDeps.getUser).toBe(getConsoleUserFromAuth);
    expect(credentialPageDeps.pageState).toBe(getCredentialPageState);
    expect(credentialViewerDeps.getUser as unknown).not.toBe(getConsoleWorkspace);
  });
});
