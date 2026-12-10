import { afterEach, describe, expect, it } from "bun:test";

import {
  handleSlackRetiredControlTap,
  parseSlackRetiredControlTap,
  retiredControlAnswer,
  SLACK_THREAD_CONTROLS_QUEUE_GROUP,
  SLACK_THREAD_CONTROLS_TOPIC,
  startSlackThreadControls,
  stopSlackThreadControls,
} from "./thread-controls.js";
import { SLACK_CLICK_COMMAND_NAME } from "./thread-shortcuts.js";

const NOW = 1_800_000_000_000;

afterEach(async () => {
  await stopSlackThreadControls();
});

/** A tap on the Fechar or Parar button of an old thread card, as the runner publishes it. */
function click(overrides: Record<string, unknown> = {}) {
  return {
    provider: "slack",
    source: "slack.socket_mode",
    accountId: "ravi-slack",
    instanceId: "slack-instance",
    envelopeId: "env-1",
    interactionType: "block_actions",
    userId: "U0PERSON",
    channelId: "C0CHAN",
    messageTs: "1795189835.360089",
    actionId: "ravi_thread_close",
    blockId: "ravi_thread_controls",
    actionType: "button",
    value: "thread",
    responseUrlId: "handle-1",
    receivedAt: NOW,
    ...overrides,
  };
}

/** A tap on a message shortcut the Slack app may still have registered. */
function shortcut(overrides: Record<string, unknown> = {}) {
  return {
    provider: "slack",
    source: "slack.socket_mode",
    accountId: "ravi-slack",
    instanceId: "slack-instance",
    envelopeId: "env-2",
    interactionType: "message_action",
    callbackId: "ravi_stop_thread",
    userId: "U0PERSON",
    channelId: "C0CHAN",
    messageTs: "1795189999.000200",
    threadTs: "1795189835.360089",
    responseUrlId: "handle-2",
    receivedAt: NOW,
    ...overrides,
  };
}

describe("which taps are a retired thread control", () => {
  it("reads the old Fechar and Parar buttons of the thread card", () => {
    expect(parseSlackRetiredControlTap(click())).toEqual({
      action: "close",
      responseUrlId: "handle-1",
      envelopeId: "env-1",
    });
    expect(parseSlackRetiredControlTap(click({ actionId: "ravi_thread_stop" }))).toMatchObject({ action: "stop" });
  });

  it("reads the buttons of an old confirmation card and the old Fechar and Parar shortcuts", () => {
    expect(parseSlackRetiredControlTap(click({ actionId: "ravi_confirm_close_thread" }))).toMatchObject({
      action: "close",
    });
    expect(parseSlackRetiredControlTap(click({ actionId: "ravi_confirm_stop_thread" }))).toMatchObject({
      action: "stop",
    });
    expect(parseSlackRetiredControlTap(click({ actionId: "ravi_cancel_thread_action" }))).toMatchObject({
      action: "either",
    });
    expect(parseSlackRetiredControlTap(shortcut())).toMatchObject({ action: "stop" });
    // A button answers on its own handle; a retired shortcut also names the private card in its thread.
    expect(parseSlackRetiredControlTap(click())).not.toHaveProperty("privateTo");
    expect(parseSlackRetiredControlTap(shortcut())).toMatchObject({
      privateTo: { accountId: "ravi-slack", chatId: "C0CHAN", userId: "U0PERSON", threadTs: "1795189835.360089" },
    });
    expect(parseSlackRetiredControlTap(shortcut({ callbackId: "ravi_close_thread" }))).toMatchObject({
      action: "close",
    });
  });

  it("does not read the controls that are still served, nor anything else", () => {
    const refused = [
      // The status shortcut and the Responder button are alive.
      shortcut({ callbackId: "ravi_status_thread" }),
      click({ actionId: "ravi_decision_answer" }),
      click({ actionId: "approve:pgr_1" }),
      click({ actionId: undefined }),
      click({ interactionType: "view_submission" }),
      click({ provider: "discord" }),
      click({ source: "other" }),
      // Nowhere to answer: the tap is dropped, never run.
      click({ responseUrlId: undefined }),
      click({ responseUrlId: "" }),
      null,
      "text",
      [],
    ];
    for (const data of refused) expect(parseSlackRetiredControlTap(data)).toBeNull();
  });
});

describe("what a tap on a retired control is told", () => {
  it("names the typed command that does what the button did, and says nothing was done", () => {
    const close = retiredControlAnswer("close");
    const stop = retiredControlAnswer("stop");
    expect(close).toContain(`${SLACK_CLICK_COMMAND_NAME} close <thread>`);
    expect(close).not.toContain(`${SLACK_CLICK_COMMAND_NAME} stop <thread>`);
    expect(stop).toContain(`${SLACK_CLICK_COMMAND_NAME} stop <thread>`);
    expect(stop).not.toContain(`${SLACK_CLICK_COMMAND_NAME} close <thread>`);
    expect(retiredControlAnswer("either")).toContain("close <thread>");
    expect(retiredControlAnswer("either")).toContain("stop <thread>");
    for (const answer of [close, stop, retiredControlAnswer("either")]) {
      // A command typed inside a thread acts on the channel session (its payload has no thread): the answer says to name it.
      expect(answer).toContain("nomeie a thread");
      expect(answer).not.toMatch(/Slack não aceita/);
      expect(answer).toContain("status <thread>");
      expect(answer).toContain("Nada foi feito agora");
    }
  });

  it("answers once, privately, and leaves the card it was tapped on as it is", async () => {
    const responses: Array<{ responseUrlId: string; payload: Record<string, unknown> }> = [];

    const result = await handleSlackRetiredControlTap(click({ actionId: "ravi_thread_stop" }), {
      respond: async (input) => {
        responses.push(input as never);
        return {};
      },
    });

    expect(result).toEqual({ action: "stop", text: retiredControlAnswer("stop") });
    expect(responses).toEqual([
      {
        responseUrlId: "handle-1",
        payload: { response_type: "ephemeral", replace_original: false, text: retiredControlAnswer("stop") },
      },
    ]);
  });

  it("answers a retired shortcut in the thread, privately, and not at channel level", async () => {
    const cards: Array<{ target: unknown; card: { text: string } }> = [];
    const responses: unknown[] = [];

    const result = await handleSlackRetiredControlTap(shortcut(), {
      deliverPrivate: async (target, card) => {
        cards.push({ target, card });
      },
      respond: async (input) => {
        responses.push(input);
        return {};
      },
    });

    expect(result).toEqual({ action: "stop", text: retiredControlAnswer("stop") });
    expect(cards).toEqual([
      {
        target: { accountId: "ravi-slack", chatId: "C0CHAN", userId: "U0PERSON", threadTs: "1795189835.360089" },
        card: expect.objectContaining({ text: retiredControlAnswer("stop") }),
      },
    ]);
    // The response handle posts at channel level: it is only the way out when the card could not be sent.
    expect(responses).toEqual([]);
  });

  it("answers a retired shortcut that came without a response handle by the private card alone", async () => {
    const cards: unknown[] = [];

    expect(parseSlackRetiredControlTap(shortcut({ responseUrlId: undefined }))).toMatchObject({ action: "stop" });
    const result = await handleSlackRetiredControlTap(shortcut({ responseUrlId: undefined }), {
      deliverPrivate: async (_target, card) => {
        cards.push(card);
      },
    });

    expect(result).toEqual({ action: "stop", text: retiredControlAnswer("stop") });
    expect(cards).toHaveLength(1);
  });

  it("says nothing when a retired shortcut has neither a private card that can be sent nor a response handle", async () => {
    const responses: unknown[] = [];

    const result = await handleSlackRetiredControlTap(shortcut({ responseUrlId: undefined }), {
      deliverPrivate: async () => {
        throw new Error("Slack did not confirm the private card");
      },
      respond: async (input) => {
        responses.push(input);
        return {};
      },
    });

    expect(result).toBeNull();
    expect(responses).toEqual([]);
  });

  it("falls back to the response handle, to the same person, when the private card could not be sent", async () => {
    const responses: Array<{ responseUrlId: string }> = [];

    await handleSlackRetiredControlTap(shortcut(), {
      deliverPrivate: async () => {
        throw new Error("Slack did not confirm the private card");
      },
      respond: async (input) => {
        responses.push(input as never);
        return {};
      },
    });

    expect(responses).toMatchObject([{ responseUrlId: "handle-2" }]);
  });

  it("is not a tap of ours: returns null and answers nothing", async () => {
    const responses: unknown[] = [];

    expect(
      await handleSlackRetiredControlTap(shortcut({ callbackId: "ravi_status_thread" }), {
        respond: async (input) => {
          responses.push(input);
          return {};
        },
      }),
    ).toBeNull();
    expect(responses).toEqual([]);
  });
});

describe("the daemon consumer", () => {
  function stream(events: unknown[]) {
    return {
      iterator: {
        async *[Symbol.asyncIterator]() {
          for (const data of events) yield { data };
        },
        return: async () => ({ done: true, value: undefined }),
      },
    };
  }

  it("reads the interaction topic in its own queue group", async () => {
    const subscribed: Array<[string, unknown]> = [];
    await startSlackThreadControls({
      subscribe: (topic: string, options?: unknown) => {
        subscribed.push([topic, options]);
        return stream([]).iterator as never;
      },
    } as never);

    expect(subscribed).toEqual([[SLACK_THREAD_CONTROLS_TOPIC, { queue: SLACK_THREAD_CONTROLS_QUEUE_GROUP }]]);
    expect(SLACK_THREAD_CONTROLS_TOPIC).toBe("ravi.inbound.interaction");
    expect(SLACK_THREAD_CONTROLS_QUEUE_GROUP).toBe("ravi-slack-thread-controls");
  });

  it("answers a tap once even when Slack delivers the same envelope again, and skips what is not ours", async () => {
    const responses: string[] = [];
    const events = stream([
      click(),
      click(),
      click({ envelopeId: "env-3", actionId: "ravi_thread_stop" }),
      { provider: "slack", type: "x" },
      shortcut({ callbackId: "ravi_status_thread" }),
    ]);

    await startSlackThreadControls({ subscribe: () => events.iterator as never } as never, {
      respond: async ({ responseUrlId }) => {
        responses.push(responseUrlId);
        return {};
      },
    });
    for (let attempt = 0; attempt < 50 && responses.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(responses).toEqual(["handle-1", "handle-1"]);
  });
});
