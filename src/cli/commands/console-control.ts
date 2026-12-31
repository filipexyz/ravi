import "reflect-metadata";
import { userInfo } from "node:os";
import { z } from "zod";
import { Arg, CliOnly, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { CONTRACT_EXIT_POLICY, CONTRACT_EXIT_USAGE, contractDryRun, contractFail } from "../agent-contract.js";
import { hasRuntimeInvocationContext } from "../context.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import {
  CONSOLE_CONTROL_TTL_MS,
  describeConsoleControl,
  issueConsoleControl,
  loginBinding,
  revokeConsoleControl,
} from "../../console-control/credential.js";
import { notifyConsoleControlOff } from "../../console-control/console-link.js";
import { operatorTerminalIsInteractive } from "../../permissions/break-glass.js";
import { readCloudCredentials } from "../../cloud-auth/storage.js";
import { CONSOLE_CONTROL_READS } from "../../console-control/eligibility.js";
import { dbGetContext } from "../../router/router-db.js";

/** What the Console sees while control is on, in the words the owner reads before turning it on: the read contract. */
const CONSOLE_CONTROL_SEES = Object.entries(CONSOLE_CONTROL_READS)
  .map(([name, read]) => `${name.replace(".list", "")} (${read.fields.join(", ")})`)
  .join("; ");

const OP = "console control";

const consoleControlReturnSchema = z.object({
  success: z.literal(true),
  enabled: z.boolean(),
  contextId: z.string().nullable(),
  issuedAt: z.number().nullable(),
  issuedBy: z.string().nullable(),
  /** When control ends (or ended, when `enabled` is false and this is in the past). */
  expiresAt: z.number().nullable(),
  /** False when a logout or another Console login ended control; the relay revokes it on its next round. */
  loginMatches: z.boolean(),
  console: z.string().nullable(),
  /** After `off`: whether the Console heard it (null otherwise). When false, it stops on its own when the link ages. */
  consoleNotified: z.boolean().nullable(),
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
  async control(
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
    // Like a break-glass grant, the same power needs a person at an interactive terminal, not a script or an agent's
    // shell that dropped its RAVI_* variables.
    if (state === "on" && !operatorTerminalIsInteractive()) {
      contractFail(
        OP,
        "CONTROL_TERMINAL_ONLY",
        "Turning Console control on needs the owner at an interactive terminal.",
        {
          asJson,
          exitCode: CONTRACT_EXIT_POLICY,
          details: { suggestedAction: "Run `ravi console control on --execute` yourself, in a terminal on the host." },
          diagnostic: errorDiagnostic("console control on without an interactive terminal", { operation: OP }),
        },
      );
    }
    // `off` needs nothing but the local store: a broken or missing Console login never keeps control on. The Console is
    // told after, best effort: it stops taking calls at once when it hears, or when the link ages when it does not.
    let consoleNotified: boolean | undefined;
    if (state === "off") {
      const before = describeConsoleControl(null).file;
      revokeConsoleControl();
      if (before) consoleNotified = await notifyConsoleControlOff(before.contextId, before.binding);
    }
    let login: ReturnType<typeof readCloudCredentials> = null;
    try {
      login = readCloudCredentials();
    } catch (error) {
      if (state === "on") throw error;
      // no-cause: `status` and `off` report control without a readable login; `loginMatches` is false then.
      void error;
    }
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
            effect: `The Console may read only these lists of this installation, and only these fields of each item: ${CONSOLE_CONTROL_SEES}. Nothing else comes back: no message text, chat or group titles, invite links, prompts, configuration, keys or secrets, and nothing is changed. Calls come through a connection this installation opens, until \`ravi console control off\`, a logout or another Console login. The credential lives 6 hours; the relay renews it (when less than half is left) while control is live, and a daemon stopped longer lets it lapse.`,
            reads: Object.fromEntries(
              Object.entries(CONSOLE_CONTROL_READS).map(([name, read]) => [name, [...read.fields]]),
            ),
            credentialHours: CONSOLE_CONTROL_TTL_MS / 3_600_000,
            renewedWhenHoursLeft: CONSOLE_CONTROL_TTL_MS / 3_600_000 / 2,
          },
          { asJson },
        );
      }
      issueConsoleControl(`terminal:${userInfo().username}`, loginBinding(login));
    }
    const { live, file, loginMatches } = describeConsoleControl(login);
    const payload = {
      success: true as const,
      enabled: live !== null && loginMatches,
      contextId: file?.contextId ?? null,
      issuedAt: file?.issuedAt ?? null,
      issuedBy: file?.issuedBy ?? null,
      expiresAt: live?.expiresAt ?? (file ? (dbGetContext(file.contextId)?.expiresAt ?? file.expiresAt) : null),
      loginMatches,
      console: login?.consoleUrl ?? null,
      consoleNotified: consoleNotified ?? null,
    };
    console.log(JSON.stringify(payload));
    return payload;
  }
}
