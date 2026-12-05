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
  it("reads as the shared projection's title, never as the HTTP message", async () => {
    const error = await failWith(
      new CloudAuthError("CONFLICT", "Slug blog is reserved by Acme Corp internal policy team.", {
        status: 409,
        consoleNamedReason: true,
        details: { reason: "a-reason-from-a-newer-console" },
      }),
    );
    const envelope = error.envelope().error;
    expect(envelope.message).not.toContain("Acme Corp");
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
