// A distinct module in the same Bun process. Observe evaluation even if no test body runs.
import { expect, it } from "bun:test";
import { appendFileSync } from "node:fs";

const marker = process.env.RAVI_STATE_ISOLATION_MARKER;
if (marker) appendFileSync(`${marker}.events`, "peer-module\n");

it("also receives the isolated state in a multi-file run", () => {
  if (marker) appendFileSync(`${marker}.events`, "peer-test\n");
  expect(process.env.RAVI_STATE_DIR).toBeTruthy();
});
