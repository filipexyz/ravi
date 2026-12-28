import { describe, expect, it } from "bun:test";
import { syncFilesystem } from "./releases.js";

type Run = Parameters<typeof syncFilesystem>[1];
const fake = (results: Array<{ error?: Error; status?: number }>, calls: Array<[string, string[]]>) =>
  ((bin: string, args: string[]) => {
    calls.push([bin, args]);
    return results.shift() ?? { error: new Error("ENOENT") };
  }) as unknown as Run;

describe("syncFilesystem (one durability barrier per staged release)", () => {
  it("syncs the filesystem of the stage once", () => {
    const calls: Array<[string, string[]]> = [];
    expect(syncFilesystem("/state/stage", fake([{ status: 0 }], calls))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual(process.platform === "linux" ? ["-f", "/state/stage"] : []);
  });

  it("tries the second location, then reports that nothing ran so the caller fsyncs per file", () => {
    const calls: Array<[string, string[]]> = [];
    expect(syncFilesystem("/s", fake([{ error: new Error("ENOENT") }, { error: new Error("ENOENT") }], calls))).toBe(
      false,
    );
    expect(calls.map((c) => c[0])).toEqual(["/usr/bin/sync", "/bin/sync"]);
  });

  it("refuses to commit when the sync itself fails", () => {
    expect(() => syncFilesystem("/s", fake([{ status: 1 }], []))).toThrow("filesystem sync failed");
  });
});
