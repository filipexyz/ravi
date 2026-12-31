import { describe, expect, it } from "bun:test";
import { concurrencyLimit } from "./concurrency.js";

describe("concurrencyLimit", () => {
  it("never runs more than the limit and runs every task", async () => {
    const limit = concurrencyLimit(3);
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        limit(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 2 + (index % 3)));
          order.push(index);
          active--;
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(order.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, index) => index));
  });

  it("frees the slot when a task throws", async () => {
    const limit = concurrencyLimit(1);
    await expect(limit(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await limit(async () => 7)).toBe(7);
  });

  it("refuses a limit that is not a positive integer", () => {
    expect(() => concurrencyLimit(0)).toThrow(RangeError);
    expect(() => concurrencyLimit(1.5)).toThrow(RangeError);
  });
});
