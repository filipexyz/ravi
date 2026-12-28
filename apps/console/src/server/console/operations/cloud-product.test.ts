import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import { CLOUD_ALWAYS_ASK_TOOLS } from "@/server/console/cloud-agents/mcp";
import { mcpToolName } from "@/server/mcp/tool-names";

import {
  agentProductOperations,
  BASES_AGENT_FILL_OPERATION_ID,
  INBOX_NOTIFY_OPERATION_ID,
  MAIL_MESSAGES_GET_OPERATION_ID,
  MAIL_MESSAGES_LIST_OPERATION_ID,
  MAIL_SEND_OPERATION_ID,
  PAGES_COMMENTS_REPLY_OPERATION_ID,
} from "./agent-product";
import { CHANNELS_DELIVER_OPERATION_ID, cloudDeliveryOperations } from "./cloud-delivery";
import { operationHandlers } from "./handlers";
import { PAGES_SHIP_OPERATION_ID } from "./pages-ship";
import type { OperationActor } from "./types";
import { testRole } from "@/server/console/authorization/test-helpers";

const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function actor(overrides: Partial<OperationActor> = {}): OperationActor {
  return {
    kind: "member",
    organizationId: "org",
    userId: "user-1",
    email: "ana@acme.test",
    orgRole: testRole("developer"),
    surface: "mcp",
    requestId: "req",
    site: null,
    pagesSessionId: null,
    ...overrides,
  };
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ConsoleApiError);
    return (error as ConsoleApiError).payload;
  }
  throw new Error("expected a rejection");
}

describe("cloud product operations", () => {
  test("the six open product operations are registered together and in order, and the cloud delivery comes with the contributed ones", () => {
    // The open six (`agent-product.ts`) are listed by `handlers.ts` with the other open operations; the delivery
    // (`cloud-delivery.ts`) is a contribution of the cloud-agents module, so it comes after every open operation.
    const open = agentProductOperations().map((handler) => handler.definition.id);
    expect(open).toEqual([
      BASES_AGENT_FILL_OPERATION_ID,
      MAIL_MESSAGES_LIST_OPERATION_ID,
      MAIL_MESSAGES_GET_OPERATION_ID,
      MAIL_SEND_OPERATION_ID,
      PAGES_COMMENTS_REPLY_OPERATION_ID,
      INBOX_NOTIFY_OPERATION_ID,
    ]);
    const registered = operationHandlers().map((handler) => handler.definition.id);
    const start = registered.indexOf(BASES_AGENT_FILL_OPERATION_ID);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(registered.slice(start, start + open.length)).toEqual(open);
    expect(registered.indexOf(CHANNELS_DELIVER_OPERATION_ID)).toBeGreaterThan(start + open.length - 1);
    expect(cloudDeliveryOperations().map((handler) => handler.definition.id)).toEqual([CHANNELS_DELIVER_OPERATION_ID]);
  });

  test("the delivery is a project-bound MCP write that asks and describes its change", () => {
    const [deliver, ...rest] = cloudDeliveryOperations();
    expect(rest).toEqual([]);
    expect(deliver!.definition.id).toBe(CHANNELS_DELIVER_OPERATION_ID);
    expect(deliver!.projectBound).toBe(true);
    expect(deliver!.definition.surfaces).toEqual(["mcp"]);
    expect(deliver!.definition.class).toBe("write");
    expect(deliver!.definition.needsConfirmation).toBe(true);
    expect(deliver!.describeChange!({ text: "oi" })[0]!.label).toBe("ação");
  });

  test("the always-ask list names the MCP tools of the operations that publish, post, reply, mail or notify", () => {
    for (const id of [
      PAGES_SHIP_OPERATION_ID,
      PAGES_COMMENTS_REPLY_OPERATION_ID,
      CHANNELS_DELIVER_OPERATION_ID,
      MAIL_SEND_OPERATION_ID,
      INBOX_NOTIFY_OPERATION_ID,
    ]) {
      expect(CLOUD_ALWAYS_ASK_TOOLS).toContain(mcpToolName(id));
    }
    expect(mcpToolName(CHANNELS_DELIVER_OPERATION_ID)).toBe("ravi_channels_deliver");
    expect(mcpToolName(BASES_AGENT_FILL_OPERATION_ID)).toBe("ravi_bases_rows_agent__fill");
    // The two action tools of the actions workstream stay listed.
    expect(CLOUD_ALWAYS_ASK_TOOLS).toContain("ravi_actions_cursor_launch");
    expect(CLOUD_ALWAYS_ASK_TOOLS).toContain("ravi_actions_devin_start");
  });

  test("channels.deliver is only for a cloud run, inside its call", async () => {
    const [deliver] = cloudDeliveryOperations();
    const run = (who: OperationActor, input: Record<string, unknown>) => deliver!.run({ actor: who, input, idempotencySeed: undefined });
    expect(await rejection(run(actor(), { text: "oi" }))).toMatchObject({ error: "operation_forbidden" });
    expect(await rejection(run(actor({ boundProjectId: PROJECT }), { text: "oi" }))).toMatchObject({ error: "operation_forbidden" });
    expect(await rejection(run(actor({ boundProjectId: PROJECT }), { text: "oi", to: "someone" }))).toMatchObject({
      error: "payload_invalid",
    });
  });
});
