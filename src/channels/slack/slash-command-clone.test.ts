import { describe, expect, it } from "bun:test";

import { getCommandAccessMetadata } from "../../cli/decorators.js";
import { cloneRefusalResult } from "../../chat-commands/engine.js";
import { type SessionCloneCreated, SessionCloneError } from "../../sessions/clone.js";
import { refusedClone, slackCommandChannel } from "./slash-command-handler.js";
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
      },
      "/ravi",
    );
    expect(message.text).toContain("<#C0NEW>");
    expect(message.text).toContain("`pesquisa`");
    expect(message.text).toContain("12 messages");
    expect(message.text).toContain("secrets masked");
    expect(message.text).toContain("join the channel yourself");
  });

  it("words the refusals a person can fix", () => {
    const invalid = renderSlackCommandResult(
      { kind: "clone_refused", code: "CLONE_NAME_INVALID", message: "" },
      "/ravi",
    );
    expect(invalid.text).toContain("/ravi clone pesquisa-voz");
    const taken = renderSlackCommandResult({ kind: "clone_refused", code: "CLONE_NAME_TAKEN", message: "" }, "/ravi");
    expect(taken.text).toContain("Já existe");
    const unbound = renderSlackCommandResult(
      { kind: "clone_refused", code: "CLONE_ORIGIN_UNBOUND", message: "This session is not bound" },
      "/ravi",
    );
    expect(unbound.text).toBe("Esta sessão não está ligada a um chat, então não há o que clonar.");
    const unsupported = renderSlackCommandResult(
      { kind: "clone_refused", code: "CLONE_CHANNEL_UNSUPPORTED", message: "Cloning is not available" },
      "/ravi",
    );
    expect(unsupported.text).toBe("Ainda não dá para clonar a sessão deste chat.");
    const other = renderSlackCommandResult({ kind: "clone_refused", code: "SOMETHING_ELSE", message: "boom" }, "/ravi");
    expect(other.text).toBe("Não consegui clonar esta sessão. Tente de novo em alguns minutos.");
    const denied = renderSlackCommandResult({ kind: "not_authorized_command", operation: "clone" }, "/ravi");
    expect(denied.text).toContain("clone sessions");
  });

  /** The way a refusal reaches the person: core error → Slack adapter → engine → render. */
  function said(error: SessionCloneError): string {
    const outcome = refusedClone(error);
    if (outcome.kind !== "refused") throw new Error("expected a refusal");
    return renderSlackCommandResult(cloneRefusalResult(outcome), "/ravi").text;
  }

  function seedFailed(created: Partial<Extract<SessionCloneCreated, { stage: "session" }>>): SessionCloneError {
    return new SessionCloneError(
      "CLONE_SEED_NOT_DELIVERED",
      "The chat C0NEW and session pesquisa exist and are routed, but the copied context was not delivered: x".repeat(4),
      {
        stage: "session",
        chatId: "C0NEW",
        sessionName: "pesquisa",
        inviteFailed: false,
        seed: "not_sent",
        ...created,
      },
    );
  }

  it("says it could not confirm, and never asks to paste, when the context may still arrive", () => {
    const text = said(seedFailed({ seed: "unconfirmed" }));
    expect(text).toContain("<#C0NEW>");
    expect(text).toContain("não consegui confirmar");
    expect(text).toContain("ainda pode aparecer");
    expect(text).toContain("confira o canal antes de colar");
    expect(text).not.toContain("cole um resumo");
    expect(text).not.toContain("não foi enviado");
    expect(text).not.toContain("ocupado");
  });

  it("says the context was not sent, and why, only when that is known", () => {
    const notSent = said(seedFailed({ seed: "not_sent" }));
    expect(notSent).toContain("<#C0NEW>");
    expect(notSent).toContain("não respondeu a tempo e o contexto desta conversa não foi enviado");
    expect(notSent).toContain("Não clone de novo");
    expect(notSent).toContain("cole um resumo");
    expect(notSent).not.toContain("could not");
    expect(notSent).not.toContain("…");
    const noTime = said(seedFailed({ seed: "no_time" }));
    expect(noTime).toContain("o prazo do clone terminou antes de eu enviar o contexto");
    expect(noTime).not.toContain("ocupado");
    expect(noTime).not.toContain("fila de mensagens");
  });

  it("tells a person who was not added to the channel to ask for access before writing there", () => {
    expect(said(seedFailed({ inviteFailed: true }))).toContain("Não consegui te adicionar ao canal");
    expect(said(seedFailed({ inviteFailed: false }))).not.toContain("adicionar ao canal");
  });

  it("never sends the person to create another channel when one already exists", () => {
    const unrouted = said(
      new SessionCloneError("CLONE_PROVISION_FAILED", "Channel C0NEW was created but not routed to main.", {
        stage: "chat",
        chatId: "C0NEW",
        inviteFailed: false,
      }),
    );
    expect(unrouted).toContain("<#C0NEW>");
    expect(unrouted).toContain("Não crie outro canal");
    expect(unrouted).toContain("ligar este canal ao agente");
    expect(unrouted).not.toContain("outro nome");
    const unseen = said(
      new SessionCloneError("CLONE_PROVISION_FAILED", "Channel C0NEW was routed, but its route is not visible.", {
        stage: "route",
        chatId: "C0NEW",
        inviteFailed: true,
      }),
    );
    expect(unseen).toContain("<#C0NEW>");
    expect(unseen).toContain("Não crie outro canal");
    expect(unseen).toContain("não consegui terminar a sessão");
    expect(unseen).toContain("Não consegui te adicionar ao canal");
  });

  it("shows no internal code or provider message to the person", () => {
    for (const error of [
      new SessionCloneError("CLONE_PROVISION_FAILED", "Slack did not return the new channel id."),
      new SessionCloneError("CLONE_PROVISION_FAILED", "Channel C0NEW was created but not routed.", {
        stage: "chat",
        chatId: "C0NEW",
        inviteFailed: false,
      }),
      seedFailed({}),
    ]) {
      const text = said(error);
      expect(text).not.toMatch(/CLONE_[A-Z_]+/);
      expect(text).not.toContain("Slack did not return");
      expect(text).not.toContain("not routed");
    }
    expect(said(new SessionCloneError("CLONE_PROVISION_FAILED", "Slack did not return the new channel id."))).toContain(
      "Não consegui criar o canal",
    );
  });

  it("lists clone in the help and explains its usage", () => {
    expect(slackCommandHelpMessage("/ravi").text).toContain("/ravi clone <name>");
    expect(slackCommandHelpMessage("/ravi", { usage: "clone" }).text).toContain("Usage: `/ravi clone <name>`");
  });
});
