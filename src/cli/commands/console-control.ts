import "reflect-metadata";
import { userInfo } from "node:os";
import { z } from "zod";
import { Arg, CliOnly, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { CONTRACT_EXIT_POLICY, CONTRACT_EXIT_USAGE, contractDryRun, contractFail } from "../agent-contract.js";
import { hasRuntimeInvocationContext } from "../context.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import {
  issueConsoleControl,
  liveConsoleControl,
  loginBinding,
  revokeConsoleControl,
} from "../../console-control/credential.js";
import { readCloudCredentials } from "../../cloud-auth/storage.js";

const OP = "console control";

const consoleControlReturnSchema = z.object({
  success: z.literal(true),
  enabled: z.boolean(),
  contextId: z.string().nullable(),
  issuedAt: z.number().nullable(),
  issuedBy: z.string().nullable(),
  console: z.string().nullable(),
});

@Group({
  name: "console",
  description: "This installation's link to a Ravi Console (optional: Ravi is complete without it)",
})
export class ConsoleControlCommands {
  @Command({
    name: "control",
    description:
      "Owner's switch for Console control: `on` issues a gateway credential with the operator's power that only this installation's outbound relay uses for calls from the Console, `off` revokes it, `status` shows it. Host terminal only",
  })
  @CliOnly()
  @CommandAccess({ kind: "mutate", resource: "console", action: "control", risk: "high", requiresConfirmation: true })
  @Returns(consoleControlReturnSchema)
  control(
    @Arg("state", { description: "on | off | status", required: true }) state: string,
    @Option({ flags: "--json", description: "Machine output" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Turn it on (default shows the plan); `off` applies at once" })
    execute?: boolean,
  ) {
    if (!["on", "off", "status"].includes(state)) {
      contractFail(OP, "INVALID_STATE", "Use `on`, `off` or `status`.", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic(`unknown state ${state}`, { operation: OP }),
      });
    }
    // Only the owner at the host terminal hands the Console this power or takes it back. An agent turn, an app or a
    // call that came through the Console itself never reaches this (it is also not on the gateway).
    if (state !== "status" && hasRuntimeInvocationContext()) {
      contractFail(
        OP,
        "CONTROL_TERMINAL_ONLY",
        "Only the owner at the host terminal turns Console control on or off.",
        {
          asJson,
          exitCode: CONTRACT_EXIT_POLICY,
          details: {
            suggestedAction: `Run \`ravi console control ${state}${state === "on" ? " --execute" : ""}\` at the host terminal.`,
          },
          diagnostic: errorDiagnostic("console control outside the host terminal", { operation: OP }),
        },
      );
    }
    const login = readCloudCredentials();
    if (state === "off") revokeConsoleControl();
    if (state === "on") {
      if (!login) {
        contractFail(OP, "CONSOLE_LOGIN_REQUIRED", "This installation has no Console login. Run `ravi login` first.", {
          asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          diagnostic: errorDiagnostic("console control without a Console login", { operation: OP }),
        });
      }
      if (!execute) {
        contractDryRun(
          OP,
          {
            console: login.consoleUrl,
            effect:
              "The Console may run any gateway command on this installation with the operator's power, through a connection this installation opens, until `ravi console control off`.",
          },
          { asJson },
        );
      }
      issueConsoleControl(`terminal:${userInfo().username}`, loginBinding(login));
    }
    const live = liveConsoleControl(() => login);
    const payload = {
      success: true as const,
      enabled: live !== null,
      contextId: live?.contextId ?? null,
      issuedAt: live?.issuedAt ?? null,
      issuedBy: live?.issuedBy ?? null,
      console: login?.consoleUrl ?? null,
    };
    console.log(JSON.stringify(payload));
    return payload;
  }
}
