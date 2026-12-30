import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import "reflect-metadata";
import { mkdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { CONTRACT_EXIT_POLICY, CONTRACT_EXIT_USAGE, contractDryRun, contractFail } from "../agent-contract.js";
import { hasRuntimeInvocationContext } from "../context.js";
import { resolveCallerPath } from "../caller-cwd.js";
import { ownerCommandRequestReturnSchema, sendOwnerRequest } from "../app-owner-request.js";
import { bridgeStateDir, getBridgeStore } from "../../bridge/store.js";
import { userInfo } from "node:os";
import { currentConsoleInvocation } from "../../sdk/gateway/console-context.js";
import { runtimeIdentity } from "../../bridge/auth.js";
import {
  BridgeEnrollError,
  checkEnrollment,
  readEnrollmentFile,
  revokeEnrollment,
  writeEnrollment,
} from "../../bridge/enroll.js";
import {
  bridgeIdentityExists,
  buildBridgeEnrollPlan,
  buildBridgeInitPlan,
  buildBridgeRevokePlan,
} from "../../bridge/owner-commands.js";
import type { OwnerCommandGrantPlan } from "../../permissions/grant-requests/types.js";

function failEnroll(op: string, error: unknown): never {
  if (error instanceof BridgeEnrollError) {
    contractFail(op, error.code, error.message, { diagnostic: errorDiagnostic(error, { operation: op }) });
  }
  throw error;
}

@Group({ name: "bridge", description: "Enroll the private Console human bridge", scope: "superadmin" })
export class BridgeCommands {
  @Command({
    name: "init",
    description:
      "Create a local bridge identity and print only its public enrollment material. From a turn, creating it asks the installation owner; an existing identity is only read, never replaced",
  })
  @CommandAccess({ kind: "mutate", resource: "bridge", action: "init", risk: "medium", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({ success: z.literal(true), runtimeId: z.string(), publicKey: z.string() }),
      ownerCommandRequestReturnSchema,
    ]),
  )
  async init(
    @Option({ flags: "--json", description: "Machine output" }) _json?: boolean,
    @Option({ flags: "--execute", description: "From a turn: send the request to the owner (default shows the plan)" })
    execute?: boolean,
  ) {
    if (hasRuntimeInvocationContext() && !bridgeIdentityExists()) {
      // Creating the machine's bridge key pair is the owner's call; reading the existing one is not.
      return sendOwnerRequest("bridge init", buildBridgeInitPlan(), { asJson: true, execute: execute === true });
    }
    mkdirSync(bridgeStateDir(), { recursive: true, mode: 0o700 });
    const { runtimeId, publicKey } = runtimeIdentity(bridgeStateDir());
    const payload = { success: true as const, runtimeId, publicKey };
    console.log(JSON.stringify(payload));
    return payload;
  }

  @Command({
    name: "enroll",
    description:
      "Pin the Console authority for a managed installation from a JSON file. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies",
  })
  @CommandAccess({ kind: "mutate", resource: "bridge", action: "enroll", risk: "high", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({ success: z.literal(true), enrollmentId: z.string(), epoch: z.number(), active: z.boolean() }),
      ownerCommandRequestReturnSchema,
    ]),
  )
  async enroll(
    @Arg("file", { description: "Enrollment JSON path (absolute from a turn)", required: true }) file: string,
    @Option({ flags: "--json", description: "Machine output" }) _json?: boolean,
    @Option({
      flags: "--execute",
      description: "Apply the reviewed local enrollment (terminal), or send the request to the owner (turn)",
    })
    execute?: boolean,
  ) {
    const op = "bridge enroll";
    if (hasRuntimeInvocationContext()) {
      // A turn never pins an authority by itself: the owner approves this exact document.
      if (!isAbsolute(file)) {
        contractFail(op, "ENROLLMENT_PATH_NOT_ABSOLUTE", "From a turn, the enrollment file must be an absolute path.", {
          exitCode: CONTRACT_EXIT_USAGE,
          diagnostic: errorDiagnostic("relative enrollment path from a turn", { operation: op }),
        });
      }
      let plan: OwnerCommandGrantPlan;
      try {
        // The plan reads the document to show the owner exactly what they approve. That read runs in
        // the daemon with its own filesystem authority, so it first passes the asking person's file
        // authority (a person held below the agent reads only the session workspace and temp).
        plan = buildBridgeEnrollPlan(resolveCallerPath(file, "read"));
      } catch (error) {
        failEnroll(op, error);
      }
      return sendOwnerRequest(op, plan, { asJson: true, execute: execute === true });
    }
    let enrollment: ReturnType<typeof readEnrollmentFile>["enrollment"];
    try {
      enrollment = readEnrollmentFile(file).enrollment;
      checkEnrollment(enrollment);
    } catch (error) {
      failEnroll(op, error);
    }
    if (!execute) {
      contractDryRun(op, { enrollmentId: enrollment.id, authority: enrollment.issuer, epoch: enrollment.epoch });
    }
    writeEnrollment(enrollment);
    const payload = {
      success: true as const,
      enrollmentId: enrollment.id,
      epoch: enrollment.epoch,
      active: enrollment.active,
    };
    console.log(JSON.stringify(payload));
    return payload;
  }

  @Command({
    name: "revoke",
    description:
      "Disable an enrollment and expire its active human contexts. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies",
  })
  @CommandAccess({ kind: "mutate", resource: "bridge", action: "revoke", risk: "medium", requiresConfirmation: true })
  @Returns(
    z.union([
      z.object({ success: z.literal(true), enrollmentId: z.string(), active: z.literal(false) }),
      ownerCommandRequestReturnSchema,
    ]),
  )
  async revoke(
    @Arg("id", { description: "Enrollment UUID", required: true }) id: string,
    @Option({ flags: "--json", description: "Machine output" }) _json?: boolean,
    @Option({ flags: "--execute", description: "From a turn: send the request to the owner (default shows the plan)" })
    execute?: boolean,
  ) {
    const op = "bridge revoke";
    if (hasRuntimeInvocationContext()) {
      // Cutting the Console's human bridge stops the owner's own channel: the owner decides.
      let plan: OwnerCommandGrantPlan;
      try {
        plan = buildBridgeRevokePlan(id);
      } catch (error) {
        failEnroll(op, error);
      }
      return sendOwnerRequest(op, plan, { asJson: true, execute: execute === true });
    }
    try {
      revokeEnrollment(id);
    } catch (error) {
      failEnroll(op, error);
    }
    const payload = { success: true as const, enrollmentId: id, active: false as const };
    console.log(JSON.stringify(payload));
    return payload;
  }
  @Command({
    name: "control",
    description:
      "Operator's switch for total Console control: `on` lets the enrolled Console run any gateway command with this operator's power, `off` stops it at the next request, `status` shows it. Terminal only",
  })
  @CommandAccess({ kind: "mutate", resource: "bridge", action: "control", risk: "high", requiresConfirmation: true })
  @Returns(
    z.object({
      success: z.literal(true),
      enabled: z.boolean(),
      enrollmentId: z.string().nullable(),
      epoch: z.number().nullable(),
      enabledBy: z.string().nullable(),
      enabledAt: z.number().nullable(),
      recent: z.array(
        z.object({
          at: z.number(),
          subject: z.string().nullable(),
          command: z.string(),
          result: z.string(),
        }),
      ),
    }),
  )
  async control(
    @Arg("state", { description: "on | off | status", required: true }) state: string,
    @Option({ flags: "--enrollment <id>", description: "Enrollment to turn on (default: the only active one)" })
    enrollmentId?: string,
    @Option({ flags: "--json", description: "Machine output" }) asJson?: boolean,
    @Option({ flags: "--execute", description: "Turn it on (default shows the plan); `off` applies at once" })
    execute?: boolean,
  ) {
    const op = "bridge control";
    if (!["on", "off", "status"].includes(state)) {
      contractFail(op, "INVALID_STATE", "Use `on`, `off` or `status`.", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        diagnostic: errorDiagnostic(`unknown state ${state}`, { operation: op }),
      });
    }
    // Only the operator at the host terminal hands the Console this power, or takes it back.
    // Neither an agent turn nor the Console itself can turn it on, keep it on or read past it.
    if (state !== "status" && (hasRuntimeInvocationContext() || currentConsoleInvocation())) {
      contractFail(
        op,
        "CONTROL_TERMINAL_ONLY",
        "Only the operator at the host terminal turns Console control on or off.",
        {
          asJson,
          exitCode: CONTRACT_EXIT_POLICY,
          details: {
            suggestedAction: `Run \`ravi bridge control ${state}${state === "on" ? " --execute" : ""}\` at the host terminal.`,
          },
          diagnostic: errorDiagnostic("bridge control outside the operator terminal", { operation: op }),
        },
      );
    }
    const store = getBridgeStore();
    const active = store.db
      .query<{ document: string }, []>("SELECT document FROM enrollments")
      .all()
      .map((row) => JSON.parse(row.document) as { id: string; epoch: number; active: boolean; issuer: string })
      .filter((item) => item.active);
    if (state === "off") {
      store.clearOperatorControl();
    } else if (state === "on") {
      const target = enrollmentId
        ? active.find((item) => item.id === enrollmentId)
        : active.length === 1
          ? active[0]
          : undefined;
      if (!target) {
        contractFail(
          op,
          active.length === 0 ? "ENROLLMENT_REQUIRED" : "ENROLLMENT_AMBIGUOUS",
          active.length === 0
            ? "No active Console enrollment. Enroll this installation first (`ravi bridge enroll <file> --execute`)."
            : "More than one active enrollment, or the one given is not active. Pass --enrollment <id>.",
          {
            asJson,
            exitCode: CONTRACT_EXIT_USAGE,
            diagnostic: errorDiagnostic("no single active enrollment for bridge control", { operation: op }),
          },
        );
      }
      if (!execute) {
        contractDryRun(
          op,
          {
            enrollmentId: target.id,
            authority: target.issuer,
            epoch: target.epoch,
            effect:
              "The Console may run any gateway command on this installation with the operator's power, until `ravi bridge control off`, a new enrollment epoch or a revoke.",
          },
          { asJson },
        );
      }
      store.setOperatorControl(target.id, target.epoch, `terminal:${userInfo().username}`);
    }
    const on = active.map((item) => store.operatorControl(item.id)).find((value) => value !== null) ?? null;
    const recent = store.db
      .query<{ created_at: number; subject: string | null; operation: string; result: string }, []>(
        `SELECT created_at,subject,operation,result FROM audit WHERE result LIKE '%"control":"operator"%' ORDER BY id DESC LIMIT 10`,
      )
      .all()
      .map((row) => ({ at: row.created_at, subject: row.subject, command: row.operation, result: row.result }));
    const payload = {
      success: true as const,
      enabled: on !== null,
      enrollmentId: on?.enrollmentId ?? null,
      epoch: on?.epoch ?? null,
      enabledBy: on?.enabledBy ?? null,
      enabledAt: on?.enabledAt ?? null,
      recent,
    };
    console.log(JSON.stringify(payload));
    return payload;
  }
}
