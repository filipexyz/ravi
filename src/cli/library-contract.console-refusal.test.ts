import { afterAll, describe, expect, it, mock } from "bun:test";
import { CloudAuthError } from "../cloud-auth/errors.js";

// hasContext() true makes the contract helpers throw ContractError instead of exiting.
const actualContext = await import("./context.js");
mock.module("./context.js", () => ({ ...actualContext, hasContext: () => true }));
const { withLibraryContract } = await import("./library-contract.js");
const { ContractError } = await import("./agent-contract.js");

afterAll(() => mock.restore());

async function failWith(error: CloudAuthError) {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  console.error = () => undefined;
  try {
    await withLibraryContract("skills publish", true, async () => {
      throw error;
    });
  } catch (caught) {
    expect(caught).toBeInstanceOf(ContractError);
    return caught as InstanceType<typeof ContractError>;
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  throw new Error("expected the command to fail");
}

describe("a Library conflict the Console named a reason for", () => {
  it("with no copy on this side keeps the Console's own words and does not carry the stamp", async () => {
    const error = await failWith(
      new CloudAuthError("CONFLICT", "Slug blog is reserved by Acme Corp internal policy team.", {
        status: 409,
        consoleNamedReason: true,
        details: { reason: "a-reason-from-a-newer-console" },
      }),
    );
    const envelope = error.envelope().error;
    // A Library reason (`no_reviewers`...) has no copy here: the Console's words are the useful title, as they always were,
    // and a title that is not the CLI's own never wears the stamp that says it is.
    expect(envelope.message).toContain("Acme Corp");
    expect(envelope.consoleRefusal).toBeUndefined();
  });

  it("with a copy on this side the title is the CLI's own and the stamp stays", async () => {
    const error = await failWith(
      new CloudAuthError("CONFLICT", "Some Console sentence.", {
        status: 409,
        details: { reason: "stale_base" },
      }),
    );
    const envelope = error.envelope().error;
    expect(envelope.message).not.toContain("Some Console sentence");
    expect(envelope.consoleRefusal).toBe(true);
  });

  it("without a named reason the Console's own words stay, as before", async () => {
    const error = await failWith(
      new CloudAuthError("CONFLICT", "Slug blog is already used by another skill.", { status: 409 }),
    );
    const envelope = error.envelope().error;
    expect(envelope.message).toContain("already used by another skill");
    expect(envelope.consoleRefusal).toBeUndefined();
  });
});
