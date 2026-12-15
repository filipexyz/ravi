import { describe, expect, it } from "bun:test";
import { describeSchedule, hasExplicitOffset, parseDateTime, parseScheduleInput } from "./schedule.js";

// 2026-12-15 02:00 on the wall clock of each zone, as an absolute instant.
const UTC_0200 = Date.UTC(2026, 11, 15, 2, 0, 0);
const SAO_PAULO_0200 = Date.UTC(2026, 11, 15, 5, 0, 0); // America/Sao_Paulo is UTC-3 in December 2026

describe("--at time zone", () => {
  it("reads a time without an offset in --tz UTC", () => {
    expect(parseDateTime("2026-12-15T02:00", "UTC")).toBe(UTC_0200);
    expect(parseScheduleInput("2026-12-15T02:00", "UTC")).toEqual({ type: "at", at: UTC_0200 });
  });

  it("reads a time without an offset in --tz America/Sao_Paulo", () => {
    expect(parseDateTime("2026-12-15T02:00", "America/Sao_Paulo")).toBe(SAO_PAULO_0200);
    expect(parseDateTime("2026-12-15T02:00:30", "America/Sao_Paulo")).toBe(SAO_PAULO_0200 + 30_000);
  });

  it("does not depend on the timezone of the machine", () => {
    const original = process.env.TZ;
    try {
      for (const machineZone of ["UTC", "America/Sao_Paulo", "Asia/Tokyo"]) {
        process.env.TZ = machineZone;
        expect(parseDateTime("2026-12-15T02:00", "UTC")).toBe(UTC_0200);
        expect(parseDateTime("2026-12-15T02:00", "America/Sao_Paulo")).toBe(SAO_PAULO_0200);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("parseScheduleInput carries --tz into the one-shot time whatever the machine zone is", () => {
    const original = process.env.TZ;
    try {
      process.env.TZ = "Asia/Tokyo";
      expect(parseScheduleInput("2026-12-15T02:00", "America/Sao_Paulo")).toEqual({ type: "at", at: SAO_PAULO_0200 });
      expect(parseScheduleInput("2026-12-15T02:00", "UTC")).toEqual({ type: "at", at: UTC_0200 });
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("lets an explicit offset win over --tz", () => {
    expect(parseDateTime("2026-12-15T02:00:00Z", "America/Sao_Paulo")).toBe(UTC_0200);
    expect(parseDateTime("2026-12-15T02:00:00-03:00", "UTC")).toBe(SAO_PAULO_0200);
    expect(hasExplicitOffset("2026-12-15T02:00:00Z")).toBe(true);
    expect(hasExplicitOffset("2026-12-15T02:00:00+0300")).toBe(true);
    expect(hasExplicitOffset("2026-12-15T02:00")).toBe(false);
    expect(hasExplicitOffset("2026-12-15T02:00:00")).toBe(false);
  });

  it("follows daylight saving rules of the zone", () => {
    // New York is UTC-5 in winter and UTC-4 in summer.
    expect(parseDateTime("2026-01-15T12:00", "America/New_York")).toBe(Date.UTC(2026, 0, 15, 17, 0, 0));
    expect(parseDateTime("2026-07-15T12:00", "America/New_York")).toBe(Date.UTC(2026, 6, 15, 16, 0, 0));
  });

  it("without --tz keeps reading the time in the machine timezone", () => {
    expect(parseDateTime("2026-12-15T02:00")).toBe(new Date("2026-12-15T02:00").getTime());
  });

  it("does not validate --tz when an explicit offset makes it irrelevant", () => {
    expect(parseDateTime("2026-12-15T02:00:00Z", "Mars/Olympus")).toBe(Date.parse("2026-12-15T02:00:00Z"));
  });

  it("reads local midnight, ISO end of day and long fractions", () => {
    expect(parseDateTime("2026-12-15T00:00", "UTC")).toBe(Date.parse("2026-12-15T00:00:00Z"));
    expect(parseDateTime("2026-12-15T21:00", "America/Sao_Paulo")).toBe(Date.parse("2026-12-16T00:00:00Z"));
    expect(parseDateTime("2026-12-15T00:00", "America/Sao_Paulo")).toBe(Date.parse("2026-12-15T03:00:00Z"));
    expect(parseDateTime("2026-12-15T24:00", "UTC")).toBe(Date.parse("2026-12-16T00:00:00Z"));
    expect(parseDateTime("2026-12-31T24:00", "UTC")).toBe(Date.parse("2027-01-01T00:00:00Z"));
    expect(parseDateTime("2026-12-15T02:00:00.123456", "UTC")).toBe(Date.parse("2026-12-15T02:00:00.123Z"));
    expect(() => parseDateTime("2026-12-15T24:01", "UTC")).toThrow("Invalid date/time format");
    expect(() => parseDateTime("2026-12-15T24:00:00.5", "UTC")).toThrow("Invalid date/time format");
    expect(() => parseDateTime("2026-12-15T24:00:00.0001", "UTC")).toThrow("Invalid date/time format");
    expect(() => parseDateTime("2026-12-15T24:00:00.0000001", "UTC")).toThrow("Invalid date/time format");
    expect(parseDateTime("2026-12-15T24:00:00.000", "UTC")).toBe(Date.parse("2026-12-16T00:00:00Z"));
    expect(parseDateTime("2026-12-15T24:00:00.0000", "UTC")).toBe(Date.parse("2026-12-16T00:00:00Z"));
    expect(parseDateTime("2026-12-15T23:59:59.0001", "UTC")).toBe(Date.parse("2026-12-15T23:59:59.000Z"));
    expect(() => parseDateTime("2026-12-15T02:60", "UTC")).toThrow("Invalid date/time format");
    expect(() => parseDateTime("2026-02-30T02:00", "UTC")).toThrow("Invalid date/time format");
    expect(() => parseDateTime("0026-12-15T02:00", "UTC")).toThrow("Invalid date/time format");
  });

  it("refuses an unknown timezone and an impossible time", () => {
    expect(() => parseDateTime("2026-12-15T02:00", "Mars/Olympus")).toThrow("Invalid timezone: Mars/Olympus");
    expect(() => parseDateTime("2026-13-45T02:00", "UTC")).toThrow("Invalid date/time format");
  });

  it("shows the one-shot time in UTC next to the local time", () => {
    const text = describeSchedule({ type: "at", at: SAO_PAULO_0200 });
    expect(text).toContain("2026-12-15T05:00:00.000Z UTC");
  });
});
