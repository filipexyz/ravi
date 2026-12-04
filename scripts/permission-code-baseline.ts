#!/usr/bin/env bun
/**
 * The baseline of the permission architecture ratchet (src/permissions/source/code-baseline.json).
 *
 *   bun scripts/permission-code-baseline.ts            check: exit 1 when code reads permission outside the source
 *   bun scripts/permission-code-baseline.ts --update   rewrite the baseline DOWN to the current counts
 *   bun scripts/permission-code-baseline.ts --update --allow-raise   also accept higher counts (say why in the PR)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  compareToBaseline,
  describeRatchetViolation,
  inventoryToBaseline,
  slackInBaseline,
  withAllowlistCarried,
  type PermissionCodeBaseline,
} from "../src/permissions/source/code-ratchet.js";
import { scanPermissionCode } from "../src/permissions/source/inventory-code.js";

const root = resolve(import.meta.dir, "..");
const baselinePath = join(root, "src/permissions/source/code-baseline.json");
const update = process.argv.includes("--update");
const allowRaise = process.argv.includes("--allow-raise");

const inventory = scanPermissionCode(root);
const existing = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, "utf8")) as PermissionCodeBaseline) : null;
const next = withAllowlistCarried(inventoryToBaseline(inventory), existing);

if (update) {
  if (!allowRaise && existsSync(baselinePath)) {
    const current = JSON.parse(readFileSync(baselinePath, "utf8")) as PermissionCodeBaseline;
    const violations = compareToBaseline(inventory, current);
    if (violations.length > 0) {
      console.error("Refusing to raise the baseline (pass --allow-raise only with a reason in the PR):");
      for (const violation of violations) console.error(`  ${describeRatchetViolation(violation)}`);
      process.exit(1);
    }
  }
  writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Baseline written: ${baselinePath}`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as PermissionCodeBaseline;
const violations = compareToBaseline(inventory, baseline);
const slack = slackInBaseline(inventory, baseline);
if (violations.length > 0) {
  console.error("Code reads or decides permission outside src/permissions/source/ beyond the baseline:");
  for (const violation of violations) console.error(`  ${describeRatchetViolation(violation)}`);
  console.error("Ask the PermissionSource instead (decide()), or move the code behind it.");
  process.exit(1);
}
console.log(`Permission architecture ratchet: ok (${slack} line(s) of slack in the baseline can be lowered with --update).`);
