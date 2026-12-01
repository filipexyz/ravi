import { describe, expect, it } from "bun:test";
import { toTransportChatJid } from "./chat-id.js";
import { WhatsAppTransportError } from "./transport/port.js";

describe("toTransportChatJid", () => {
  it.each([
    ["5511999990001@s.whatsapp.net", "5511999990001@s.whatsapp.net"],
    ["5511999990001:12@s.whatsapp.net", "5511999990001@s.whatsapp.net"],
    ["100000000000001@lid", "100000000000001@lid"],
    ["100000000000001:7@LID", "100000000000001@lid"],
    ["120363000000000001@g.us", "120363000000000001@g.us"],
    ["5511999990001-1600000000@g.us", "5511999990001-1600000000@g.us"],
    ["lid:100000000000001", "100000000000001@lid"],
    ["group:120363000000000001", "120363000000000001@g.us"],
    ["5511999990001", "5511999990001@s.whatsapp.net"],
    ["+5511999990001", "5511999990001@s.whatsapp.net"],
    ["  5511999990001  ", "5511999990001@s.whatsapp.net"],
    ["551199999000199", "551199999000199@s.whatsapp.net"],
  ])("normalizes %s to %s, with no device suffix", (input, expected) => {
    expect(toTransportChatJid(input)).toBe(expected);
  });

  it("gives one chat one form: every device of a number maps to the same key", () => {
    const forms = ["5511999990001@s.whatsapp.net", "5511999990001:3@s.whatsapp.net", "5511999990001:12@s.whatsapp.net"];
    expect(new Set(forms.map(toTransportChatJid)).size).toBe(1);
  });

  it.each([
    "",
    "status@broadcast",
    "U0123ABC",
    "C0CMY3ACT99",
    "slack:C0CMY3ACT99",
    "12345",
    "5511999990001@example.com",
    "120363000000000001",
    "1234567890123456",
    "+1234567890123456",
  ])("refuses %p without echoing it", (input) => {
    const run = () => toTransportChatJid(input);
    expect(run).toThrow(WhatsAppTransportError);
    try {
      run();
    } catch (error) {
      expect(error).toMatchObject({ code: "invalid_target", retryable: false });
      expect((error as Error).message).not.toContain(input === "" ? "\u0000" : input);
    }
  });
});
