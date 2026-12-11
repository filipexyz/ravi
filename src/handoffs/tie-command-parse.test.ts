import { describe, expect, it, spyOn } from "bun:test";
import { Command as CommanderCommand } from "commander";
import { SessionCommands } from "../cli/commands/sessions.js";
import { registerCommands } from "../cli/registry.js";
import { tieCommand } from "./reconcile.js";

const SHA = "4".repeat(40);

/** The command line as a shell would split it: quoted text is one argument. */
function shellTokens(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
}

describe("the command the audit prints to tie a plain SHA (review of #1435, B9)", () => {
  it("is accepted by the real command line parser for every kind, with the message and the PR in --ref", async () => {
    for (const kind of ["instruction", "dispatch", "merge", "review"] as const) {
      const command = tieCommand(kind, SHA).replace("<owner/repo#n>", "filipexyz/ravi#1500");
      const tokens = shellTokens(command);
      expect(tokens.slice(0, 3)).toEqual(["ravi", "sessions", "report"]);
      const captured: unknown[][] = [];
      const spy = spyOn(SessionCommands.prototype, "report").mockImplementation((async (...args: unknown[]) => {
        captured.push(args);
        return {};
      }) as unknown as SessionCommands["report"]);
      try {
        const program = new CommanderCommand();
        program.exitOverride();
        registerCommands(program, [SessionCommands]);
        await program.parseAsync(["node", "ravi", ...tokens.slice(1)]);
      } finally {
        spy.mockRestore();
      }
      // report(message, session, json, awaiting, ref, pr, …): the message is required, the PR rides in --ref,
      // and no kind needs --pr (which `dispatch` does not take).
      expect(captured).toHaveLength(1);
      const [message, session, , awaiting, ref, pr] = captured[0]!;
      expect(message).toBe("<one line for the parent>");
      expect(session).toBeUndefined();
      expect(awaiting).toBe(kind);
      expect(ref).toBe(`filipexyz/ravi#1500@${SHA}`);
      expect(pr).toBeUndefined();
    }
  });
});
