import { describe, expect, it } from "bun:test";

import { getCommandAccessMetadata } from "../../cli/decorators.js";
import { SessionCloneError } from "../../sessions/clone.js";
import { cloneOutcomeFromPlan, refusedClone, slackCommandChannel } from "./slash-command-handler.js";
import { renderSlackCommandResult } from "./slash-command-render.js";
import { slackCommandHelpMessage } from "./slash-commands.js";

describe("/ravi clone in Slack", () => {
  it("asks a person what the CLI asks for `sessions clone`: a confirmed, mutating command", async () => {
    const { SessionCommands } = await import("../../cli/commands/sessions.js");
    const access = getCommandAccessMetadata(SessionCommands).get("clone");
    expect(access).toMatchObject({ kind: "mutate", resource: "sessions", action: "clone", requiresConfirmation: true });
    const channel = slackCommandChannel({
      accountId: "ravi-slack",
      instanceId: "ravi-slack",
      channelId: "D0C8BEV8QUR",
      userId: "U0BAA2B1LTS",
      text: "clone x",
      receivedAt: 1,
      command: "/ravi",
      surface: "command",
    } as Parameters<typeof slackCommandChannel>[0]);
    const declared = await channel.cloneAccess?.();
    expect(declared?.group).toBe("sessions");
    expect(declared?.command).toBe("clone");
    expect(declared?.access).toBe(access as NonNullable<typeof access>);
    expect(typeof channel.clone).toBe("function");
  });

  it("says where the clone went and that it goes on by itself", () => {
    const message = renderSlackCommandResult(
      {
        kind: "cloned",
        sessionName: "main",
        cloneName: "pesquisa",
        chatId: "C0NEW",
        messages: 12,
        redacted: true,
        inviteFailed: true,
        seedDelivered: true,
      },
      "/ravi",
    );
    expect(message.text).toContain("<#C0NEW>");
    expect(message.text).toContain("`pesquisa`");
    expect(message.text).toContain("12 messages");
    expect(message.text).toContain("secrets masked");
    expect(message.text).toContain("join the channel yourself");
    expect(message.text).not.toContain("confira o canal");
  });

  it("an unconfirmed seed still links the new channel and asks to check it, never to clone or paste again", () => {
    const message = renderSlackCommandResult(
      {
        kind: "cloned",
        sessionName: "main",
        cloneName: "ravi-music",
        chatId: "C0CS87TG708",
        messages: 20,
        redacted: false,
        inviteFailed: false,
        seedDelivered: false,
      },
      "/ravi",
    );
    expect(message.text).toBe(
      [
        "Cloned `main` into <#C0CS87TG708> (session `ravi-music`).",
        "Não consegui confirmar que o resumo chegou; confira o canal.",
      ].join("\n"),
    );
  });

  it("a refusal that leaves a channel links it and says the whole message", () => {
    const message = renderSlackCommandResult(
      {
        kind: "clone_refused",
        code: "CLONE_PROVISION_FAILED",
        message:
          "The chat C0CS87TG710 exists, but I could not confirm whether the session review-row was created;\n  no recap was sent: review simulated row failure",
        chatId: "C0CS87TG710",
      },
      "/ravi",
    );
    expect(message.text).toBe(
      "The clone did not complete. The channel <#C0CS87TG710> exists: The chat C0CS87TG710 exists, but I could not confirm whether the session review-row was created; no recap was sent: review simulated row failure",
    );
  });

  it("/ravi clone keeps the channel of a core refusal", () => {
    const error = new SessionCloneError("CLONE_PROVISION_FAILED", "m", "C0CS87TG710");
    expect(refusedClone(error)).toEqual({
      kind: "refused",
      code: "CLONE_PROVISION_FAILED",
      message: "m",
      chatId: "C0CS87TG710",
    });
  });

  it("/ravi clone carries an unconfirmed seed from the runner's plan to the reply", () => {
    const outcome = cloneOutcomeFromPlan({
      status: "cloned",
      name: "ravi-music",
      origin: { sessionKey: "agent:main:main", sessionName: "main", channel: "slack" },
      agentId: "main",
      seed: { messages: 20, redacted: false, truncated: false },
      clone: {
        chatId: "C0CS87TG708",
        sessionKey: "agent:main:slack:group:C0CS87TG708",
        sessionName: "ravi-music",
        invited: 1,
        inviteFailed: false,
        seedDelivered: false,
      },
    });
    expect(outcome).toEqual({
      kind: "cloned",
      sessionName: "ravi-music",
      chatId: "C0CS87TG708",
      messages: 20,
      redacted: false,
      inviteFailed: false,
      seedDelivered: false,
    });
  });

  it("words the refusals a person can fix", () => {
    const invalid = renderSlackCommandResult(
      { kind: "clone_refused", code: "CLONE_NAME_INVALID", message: "" },
      "/ravi",
    );
    expect(invalid.text).toContain("/ravi clone pesquisa-voz");
    const taken = renderSlackCommandResult({ kind: "clone_refused", code: "CLONE_NAME_TAKEN", message: "" }, "/ravi");
    expect(taken.text).toContain("already exists");
    const denied = renderSlackCommandResult({ kind: "not_authorized_command", operation: "clone" }, "/ravi");
    expect(denied.text).toContain("clone sessions");
  });

  it("lists clone in the help and explains its usage", () => {
    expect(slackCommandHelpMessage("/ravi").text).toContain("/ravi clone <name>");
    expect(slackCommandHelpMessage("/ravi", { usage: "clone" }).text).toContain("Usage: `/ravi clone <name>`");
  });
});
