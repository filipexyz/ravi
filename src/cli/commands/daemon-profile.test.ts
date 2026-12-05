import { afterEach, describe, expect, it } from "bun:test";
import { resetDaemonProcessForTests } from "../../daemon-profile/process-role.js";
import { PROFILE_MAX_SECONDS } from "../../daemon-profile/run.js";
import { getCommandAccessMetadata, getCommandsMetadata } from "../decorators.js";
import { DaemonCommands } from "./daemon.js";
import { daemonProfileReturnSchema } from "./operational-return-schemas.js";

afterEach(() => {
  resetDaemonProcessForTests(false);
});

describe("ravi daemon profile", () => {
  it("refuses outside the daemon, where it would profile the wrong process", async () => {
    resetDaemonProcessForTests(false);
    const run = new DaemonCommands().profile("1", true);
    await expect(run).rejects.toMatchObject({ code: "NOT_IN_DAEMON" });
  });

  it("inside the daemon, returns a report that matches its declared schema", async () => {
    resetDaemonProcessForTests(true);
    const report = await new DaemonCommands().profile("1", true);
    expect(daemonProfileReturnSchema.safeParse(report).success).toBe(true);
    expect(report.forMs).toBeGreaterThanOrEqual(900);
    expect(report.js.samplerActiveSince).not.toBeNull();
  });

  it("refuses a second profile while one runs, with a retryable PROFILE_BUSY, and says when --for was cut", async () => {
    resetDaemonProcessForTests(true);
    const commands = new DaemonCommands();
    const first = commands.profile("0.2", true);
    await expect(commands.profile("1", true)).rejects.toMatchObject({ code: "PROFILE_BUSY" });
    const report = await first;
    expect(report.forMs).toBeGreaterThanOrEqual(900);
    expect(report.requestedSeconds).toBe(0.2);
    expect(daemonProfileReturnSchema.safeParse(report).success).toBe(true);
  });

  it("waits through the gateway longer than the longest window, and is a mutate (it turns sampling on)", () => {
    const profile = getCommandsMetadata(DaemonCommands).find((command) => command.name === "profile");
    expect(profile?.remoteTimeoutMs).toBeGreaterThanOrEqual((PROFILE_MAX_SECONDS + 30) * 1000);
    expect(getCommandAccessMetadata(DaemonCommands).get("profile")?.kind).toBe("mutate");
  });

  it("refuses a --for that is not a number of seconds, before sampling", async () => {
    resetDaemonProcessForTests(true);
    for (const value of ["abc", "Infinity", "", " "]) {
      await expect(new DaemonCommands().profile(value, true)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });
});
