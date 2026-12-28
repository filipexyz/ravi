import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { RaviCommandError } from "../../commands/index.js";

import {
  buildSlackCommandEvent,
  isSlackCommandAnsweredInAck,
  parseSlackAgentCommandInvocation,
  parseSlackCommandEvent,
  parseSlackCommandText,
  readSlackCommandPayload,
  SLACK_COMMAND_DEFAULT_IDLE_HOURS,
  SLACK_COMMAND_MAX_TEXT_LENGTH,
  SLACK_COMMAND_RAW_TEXT_CAP,
  slackAgentCommandArgsLength,
  slackAgentCommandArgsTooLong,
  slackAgentCommandText,
  slackCommandAckPayload,
  slackCommandFailureForPeople,
  slackCommandHelpMessage,
  verifySlackCommandOrigin,
} from "./slash-commands.js";

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    token: "legacy-token",
    team_id: "T0TEAM",
    channel_id: "D0CHAT",
    user_id: "U0PERSON",
    user_name: "someone",
    command: "/ravi",
    text: "status",
    api_app_id: "A0APP",
    response_url: "https://hooks.slack.com/commands/T0TEAM/1/secret",
    trigger_id: "13345224609.738474920.8088930838d88f008e0",
    ...overrides,
  };
}

describe("parseSlackCommandText", () => {
  it("reads the subcommands without caring about case", () => {
    expect(parseSlackCommandText("status")).toEqual({ kind: "status" });
    expect(parseSlackCommandText("  THREADS ")).toEqual({ kind: "threads" });
    expect(parseSlackCommandText("stop")).toEqual({ kind: "stop" });
    expect(parseSlackCommandText("")).toEqual({ kind: "help" });
    expect(parseSlackCommandText("HELP")).toEqual({ kind: "help" });
    expect(parseSlackCommandText("?")).toEqual({ kind: "help" });
  });

  it("keeps the case of the thread it is told to close", () => {
    expect(parseSlackCommandText("close Main-T-1795186379128919")).toEqual({
      kind: "close",
      threadRef: "Main-T-1795186379128919",
    });
  });

  it("closes idle threads after 12 hours unless told another number", () => {
    expect(parseSlackCommandText("close idle")).toEqual({
      kind: "close_idle",
      hours: SLACK_COMMAND_DEFAULT_IDLE_HOURS,
    });
    expect(parseSlackCommandText("close idle 6h")).toEqual({ kind: "close_idle", hours: 6 });
    expect(parseSlackCommandText("close idle 48")).toEqual({ kind: "close_idle", hours: 48 });
  });

  it("refuses an hour count that is not one instead of closing everything", () => {
    for (const bad of ["0h", "-3h", "abc", "9999h", "1.5h"]) {
      expect(parseSlackCommandText(`close idle ${bad}`)).toEqual({ kind: "usage", command: "close" });
    }
  });

  it("asks for what to close when nothing is named", () => {
    expect(parseSlackCommandText("close")).toEqual({ kind: "usage", command: "close" });
  });

  it("names a word it does not know, cut short", () => {
    expect(parseSlackCommandText("dance now")).toEqual({ kind: "unknown", word: "dance" });
    const long = parseSlackCommandText(`${"x".repeat(200)} y`);
    expect(long.kind === "unknown" && long.word.length).toBe(40);
  });

  it("does not take the old Portuguese words: the commands are English", () => {
    for (const word of ["ajuda", "fechar", "parar"]) {
      expect(parseSlackCommandText(word).kind).toBe("unknown");
    }
  });

  it("answers help, usage and unknown words in the ack, and nothing else", () => {
    for (const text of ["", "help", "close", "xyz"]) {
      expect(isSlackCommandAnsweredInAck(parseSlackCommandText(text))).toBe(true);
    }
    for (const text of ["status", "threads", "stop", "close t-1", "close idle"]) {
      expect(isSlackCommandAnsweredInAck(parseSlackCommandText(text))).toBe(false);
    }
  });
});

describe("readSlackCommandPayload", () => {
  it("reads only the fields Ravi acts on", () => {
    const read = readSlackCommandPayload(payload());

    expect(read).toEqual({
      teamId: "T0TEAM",
      channelId: "D0CHAT",
      userId: "U0PERSON",
      command: "/ravi",
      text: "status",
      apiAppId: "A0APP",
      triggerId: "13345224609.738474920.8088930838d88f008e0",
      responseUrl: "https://hooks.slack.com/commands/T0TEAM/1/secret",
    });
    expect(JSON.stringify(read)).not.toContain("legacy-token");
    expect(JSON.stringify(read)).not.toContain("someone");
  });

  it("refuses a payload that is not a command", () => {
    expect(readSlackCommandPayload(null)).toBeNull();
    expect(readSlackCommandPayload([])).toBeNull();
    expect(readSlackCommandPayload(payload({ command: "ravi" }))).toBeNull();
    expect(readSlackCommandPayload(payload({ command: "/ravi status" }))).toBeNull();
    expect(readSlackCommandPayload(payload({ user_id: "someone" }))).toBeNull();
    expect(readSlackCommandPayload(payload({ channel_id: "" }))).toBeNull();
    expect(readSlackCommandPayload(payload({ team_id: undefined }))).toBeNull();
  });

  it("holds the text as typed up to Slack's ceiling and cuts nothing a control or a command could read", () => {
    const text = `  status   ${"x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH * 2)}  `;
    const read = readSlackCommandPayload(payload({ text }));
    expect(read?.text).toBe(text);
    expect(read?.textTooLong).toBeUndefined();
  });

  it("says a text past the ceiling was cut, and never passes the cut one as a command", () => {
    const read = readSlackCommandPayload(payload({ text: `resumo ${"x".repeat(SLACK_COMMAND_RAW_TEXT_CAP)}` }));
    expect(read?.text.length).toBe(SLACK_COMMAND_RAW_TEXT_CAP);
    expect(read?.textTooLong).toBe(true);
  });

  it("publishes a control for the daemon cut to what a control needs", () => {
    const read = readSlackCommandPayload(payload({ text: `status ${"x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH * 2)}` }))!;
    const event = buildSlackCommandEvent({
      payload: read,
      accountId: "a",
      routeAccountId: "a",
      instanceId: "i",
      ackedWithHelp: false,
      receivedAt: 1,
    });
    expect(event.text.length).toBe(SLACK_COMMAND_MAX_TEXT_LENGTH);
  });
});

describe("parseSlackAgentCommandInvocation", () => {
  it("takes the first word that is not a control as the bare name and the rest exactly as typed", () => {
    expect(parseSlackAgentCommandInvocation("resumo a reuniao  de hoje")).toEqual({
      name: "resumo",
      args: "a reuniao  de hoje",
      text: "resumo a reuniao  de hoje",
    });
    expect(parseSlackAgentCommandInvocation("  review-pr 123\nlinha dois  ")).toEqual({
      name: "review-pr",
      args: "123\nlinha dois  ",
      text: "review-pr 123\nlinha dois  ",
    });
    expect(parseSlackAgentCommandInvocation("resumo")).toEqual({ name: "resumo", args: "", text: "resumo" });
  });

  it("never takes a control word, in any case or accent, as an invocation", () => {
    for (const word of [
      "help",
      "?",
      "status",
      "Status",
      "STATUS x",
      "STÁTUS",
      "threads",
      "stop",
      "close",
      "close idle",
      "clone x",
      "Clone",
    ]) {
      expect(parseSlackAgentCommandInvocation(word)).toBeNull();
    }
  });

  it("takes nothing that cannot be a bare command name, `#` and namespaces included", () => {
    for (const text of [
      "",
      "   ",
      "foo_bar",
      "a/b",
      "-x",
      "x".repeat(65),
      "#resumo",
      "#Resumo",
      "##resumo",
      "#status",
      "ns:resumo",
    ]) {
      expect(parseSlackAgentCommandInvocation(text)).toBeNull();
    }
  });

  it("counts the argument in Unicode characters and nothing else", () => {
    const at = (args: string) => parseSlackAgentCommandInvocation(`resumo ${args}`)!;
    expect(slackAgentCommandArgsLength(at("😀".repeat(3)))).toBe(3);
    expect(slackAgentCommandArgsTooLong(at("x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH)))).toBe(false);
    expect(slackAgentCommandArgsTooLong(at("x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH + 1)))).toBe(true);
    expect(slackAgentCommandArgsTooLong(at("😀".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH)))).toBe(false);
    // The name and the separator are not the argument: a long name does not shorten what may follow it.
    const long = parseSlackAgentCommandInvocation(`${"n".repeat(64)} ${"x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH)}`)!;
    expect(slackAgentCommandArgsTooLong(long)).toBe(false);
  });

  it("writes the message a person would have typed, character for character", () => {
    const invocation = parseSlackAgentCommandInvocation("  resumo  a b \n  ")!;
    expect(slackAgentCommandText(invocation)).toBe("#resumo  a b \n  ");
  });
});

describe("the ack of a command of the agent", () => {
  const read = (text: string) => readSlackCommandPayload(payload({ text }))!;

  it("is empty for a candidate: the registry is read after the ack, and nothing is called unknown before it", () => {
    expect(slackCommandAckPayload(read("resumo a reuniao"))).toBeUndefined();
    expect(slackCommandAckPayload(read("naoexiste"))).toBeUndefined();
  });

  it("is empty for a candidate whose argument is too long as well: the person is told on the response URL", () => {
    expect(slackCommandAckPayload(read(`resumo ${"x".repeat(SLACK_COMMAND_MAX_TEXT_LENGTH + 1)}`))).toBeUndefined();
  });

  it("still carries the help for a word that cannot be a command name", () => {
    expect(JSON.stringify(slackCommandAckPayload(read("foo_bar")))).toContain("I don't know");
    expect(JSON.stringify(slackCommandAckPayload(read("#status")))).toContain("I don't know");
  });
});

describe("verifySlackCommandOrigin", () => {
  const command = { teamId: "T0TEAM", apiAppId: "A0APP" };

  it("takes a command from this instance's workspace", () => {
    expect(verifySlackCommandOrigin(command, { localTeamId: "T0TEAM" })).toEqual({ ok: true });
  });

  it("refuses a command from another workspace the same socket carries", () => {
    expect(verifySlackCommandOrigin(command, { localTeamId: "T0OTHER" })).toEqual({
      ok: false,
      reason: "team_mismatch",
    });
  });

  it("refuses when it cannot tell its own workspace", () => {
    expect(verifySlackCommandOrigin(command, {})).toEqual({ ok: false, reason: "team_unverified" });
  });

  it("refuses an app other than the one the connection has been seeing", () => {
    expect(verifySlackCommandOrigin(command, { localTeamId: "T0TEAM", pinnedAppId: "A0APP" })).toEqual({ ok: true });
    expect(verifySlackCommandOrigin(command, { localTeamId: "T0TEAM", pinnedAppId: "A0OTHER" })).toEqual({
      ok: false,
      reason: "app_mismatch",
    });
  });
});

describe("the help", () => {
  it("is ephemeral and lists every command under the name it was typed with", () => {
    const help = slackCommandHelpMessage("/hana");

    expect(help.response_type).toBe("ephemeral");
    for (const sub of ["status", "threads", "close <thread>", "close idle", "stop"]) {
      expect(help.text).toContain(`/hana ${sub}`);
    }
    expect(help.text).not.toContain("/ravi");
  });

  it("sends a person to the typed commands, never to the Fechar and Parar buttons that were taken out", () => {
    const { text } = slackCommandHelpMessage("/ravi");

    expect(text).not.toContain("Fechar");
    expect(text).not.toContain("Parar");
    expect(text).not.toContain("button");
    expect(text).toContain("`/ravi close <thread>`");
    expect(text).toContain("`/ravi stop <thread>`");
  });

  it("claims nothing about what Slack accepts in a thread, and only tells to name the thread", () => {
    const { text } = slackCommandHelpMessage("/ravi");

    expect(text).not.toMatch(/does not accept|não aceita/i);
    expect(text).not.toMatch(/payload|thread_ts/i);
    expect(text).toContain("name the thread when you mean one");
  });

  it("reads the channel of the command as its target, whatever thread field a payload carries", () => {
    const read = readSlackCommandPayload({
      team_id: "T0B9FP1H2JE",
      channel_id: "C0CPJ45QEHZ",
      user_id: "U0BAA2B1LTS",
      command: "/ravi",
      text: "close",
      thread_ts: "1796906814.780179",
    });

    expect(read?.channelId).toBe("C0CPJ45QEHZ");
    expect(read).not.toHaveProperty("threadId");
    expect(read).not.toHaveProperty("thread_ts");
  });

  it("falls back to /ravi when the typed name is not a command name", () => {
    expect(slackCommandHelpMessage("`; drop").text).toContain("/ravi status");
  });

  it("names the unknown word without letting it break the text", () => {
    expect(slackCommandHelpMessage("/ravi", { unknown: "a`b" }).text).toContain("I don't know `a'b`");
  });

  it("rides in the ack for static subcommands and never for the ones that need the daemon", () => {
    const read = (text: string) => readSlackCommandPayload(payload({ text }))!;

    expect(slackCommandAckPayload(read(""))?.text).toContain("/ravi status");
    expect(slackCommandAckPayload(read("close"))?.text).toContain("Usage:");
    expect(slackCommandAckPayload(read("status"))).toBeUndefined();
    expect(slackCommandAckPayload(read("stop"))).toBeUndefined();
  });
});

describe("the command event", () => {
  const read = readSlackCommandPayload(payload())!;

  it("carries who, where and what, and neither the token nor the response URL", () => {
    const event = buildSlackCommandEvent({
      payload: read,
      accountId: "ravi-slack",
      routeAccountId: "ravi-slack",
      instanceId: "inst-1",
      envelopeId: "env-1",
      responseUrlId: "handle-1",
      ackedWithHelp: false,
      receivedAt: 1_700_000_000_000,
    });

    expect(event).toMatchObject({
      provider: "slack",
      source: "slack.socket_mode",
      teamId: "T0TEAM",
      channelId: "D0CHAT",
      userId: "U0PERSON",
      command: "/ravi",
      text: "status",
      responseUrlId: "handle-1",
      receivedAt: 1_700_000_000_000,
    });
    expect(JSON.stringify(event)).not.toContain("secret");
    expect(JSON.stringify(event)).not.toContain("legacy-token");
    expect(event.ackedWithHelp).toBeUndefined();
  });

  it("round-trips through the daemon's reader", () => {
    const event = buildSlackCommandEvent({
      payload: read,
      accountId: "ravi-slack",
      routeAccountId: "route-scope",
      instanceId: "inst-1",
      responseUrlId: "handle-1",
      ackedWithHelp: true,
      receivedAt: 5,
    });

    expect(parseSlackCommandEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it("is not trusted by its shape: another provider, a bad id or no time is not a command", () => {
    const good = buildSlackCommandEvent({
      payload: read,
      accountId: "a",
      routeAccountId: "a",
      instanceId: "i",
      ackedWithHelp: false,
      receivedAt: 1,
    });

    expect(parseSlackCommandEvent({ ...good, provider: "discord" })).toBeNull();
    expect(parseSlackCommandEvent({ ...good, source: "somewhere" })).toBeNull();
    expect(parseSlackCommandEvent({ ...good, userId: "someone" })).toBeNull();
    expect(parseSlackCommandEvent({ ...good, command: "ravi" })).toBeNull();
    expect(parseSlackCommandEvent({ ...good, receivedAt: "yesterday" })).toBeNull();
    expect(parseSlackCommandEvent({ ...good, instanceId: "" })).toBeNull();
    expect(parseSlackCommandEvent("nope")).toBeNull();
    expect(parseSlackCommandEvent(null)).toBeNull();
  });

  it("falls back to the account for the route scope an older runner did not send", () => {
    const { routeAccountId: _omitted, ...withoutRoute } = buildSlackCommandEvent({
      payload: read,
      accountId: "acct",
      routeAccountId: "acct",
      instanceId: "i",
      ackedWithHelp: false,
      receivedAt: 1,
    });

    expect(parseSlackCommandEvent(withoutRoute)?.routeAccountId).toBe("acct");
  });
});

describe("the reference manifest in the docs", () => {
  const doc = readFileSync(join(import.meta.dir, "../../../docs/channels/slack.mdx"), "utf8");
  const block = /<Accordion title="Reference manifest">\s*```json\n([\s\S]*?)\n```/.exec(doc)?.[1];

  it("is valid JSON", () => {
    expect(block).toBeDefined();
    expect(() => JSON.parse(block!)).not.toThrow();
  });

  it("registers the command, with the scope it needs, on Socket Mode", () => {
    const manifest = JSON.parse(block!) as {
      features: { slash_commands: Array<{ command: string; usage_hint: string; url?: string }> };
      oauth_config: { scopes: { bot: string[] } };
      settings: { socket_mode_enabled: boolean; interactivity: { is_enabled: boolean } };
    };

    expect(manifest.features.slash_commands.map((entry) => entry.command)).toEqual(["/ravi"]);
    expect(manifest.features.slash_commands[0]?.url).toBeUndefined();
    expect(manifest.oauth_config.scopes.bot).toContain("commands");
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    expect(manifest.settings.interactivity.is_enabled).toBe(true);
  });

  it("names every subcommand the parser knows in its usage hint", () => {
    const manifest = JSON.parse(block!) as { features: { slash_commands: Array<{ usage_hint: string }> } };
    const hint = manifest.features.slash_commands[0]!.usage_hint;

    for (const word of ["help", "status", "threads", "close", "idle", "stop"]) {
      expect(hint).toContain(word);
      expect(parseSlackCommandText(word === "idle" ? "close idle" : word).kind).not.toBe("unknown");
    }
  });

  it("lists the scope in the table the docs tell operators to follow", () => {
    expect(doc).toContain("| `commands` | The `/ravi` slash command |");
  });
});

describe("the false platform limit is not written anywhere in the product", () => {
  const FILES = [
    "src/channels/slack/slash-commands.ts",
    "src/channels/slack/thread-controls.ts",
    "docs/channels/slack.mdx",
    ".ravi/specs/channels/slack/commands/SPEC.md",
    ".ravi/specs/channels/slack/commands/WHY.md",
  ];

  it("no text says Slack does not accept or run a command inside a thread", () => {
    for (const file of FILES) {
      const text = readFileSync(join(import.meta.dir, "../../../", file), "utf8");
      expect(text).not.toMatch(/Slack does not (accept|run|let)[^.]*(inside|within) a thread/i);
      expect(text).not.toMatch(/Slack não aceita comandos dentro de uma thread/i);
      expect(text).not.toMatch(/payload carries no thread|payload has no thread|no `thread_ts`/i);
    }
  });
});

describe("slackCommandFailureForPeople", () => {
  it("never carries a path of the agent's workspace, whatever the core said", () => {
    const duplicate = new RaviCommandError(
      "Command #dup is ambiguous: /home/agente/.ravi/commands/dup.md, /home/agente/.ravi/commands/x/dup.md",
      "duplicate_command",
      "dup",
    );
    const broken = new RaviCommandError(
      "Bad frontmatter in /home/agente/.ravi/commands/dup.md",
      "invalid_frontmatter",
      "dup",
    );
    for (const failure of [duplicate, broken]) {
      const said = slackCommandFailureForPeople(failure);
      expect(said.message).not.toContain("/home/");
      expect(said.message).toContain("`#dup`");
      expect(said.message).toContain("Nenhum turno foi aberto");
      expect(said.code).toBe(failure.code);
    }
  });

  it("says a disabled command and keeps a bad name's own words, which repeat what the person wrote", () => {
    expect(
      slackCommandFailureForPeople(new RaviCommandError("Command #x is disabled.", "disabled_command", "x")).message,
    ).toContain("desativado");
    const badName = new RaviCommandError('Invalid command name "a_b".', "invalid_command_name");
    expect(slackCommandFailureForPeople(badName)).toBe(badName);
  });
});
