import { describe, expect, test } from "bun:test";

import { BILLABLE_METRIC_KEYS, billableMetric, billingUnit, usageInBillingUnits } from "./metrics";

describe("billable metrics", () => {
  test("cloud agents bill runs, run time and active agents, never the provider's list cost", () => {
    expect(BILLABLE_METRIC_KEYS).toEqual(expect.arrayContaining(["cloud_agents.runs", "cloud_agents.running_seconds", "cloud_agents.active_agents"]));
    expect(billableMetric("cloud_agents.list_cost_usd_micros")).toBeUndefined();
    expect(billingUnit("cloud_agents.runs", "run")?.size).toBe(1);
    expect(billingUnit("cloud_agents.running_seconds", "minute")?.size).toBe(60);
    expect(billingUnit("cloud_agents.running_seconds", "hour")?.size).toBe(3_600);
    expect(billingUnit("cloud_agents.active_agents", "agent")?.size).toBe(1);
  });

  test("run time is recorded in seconds and billed in minutes or hours", () => {
    expect(usageInBillingUnits("cloud_agents.running_seconds", "minute", 90)).toBe(1.5);
    expect(usageInBillingUnits("cloud_agents.running_seconds", "hour", 5_400)).toBe(1.5);
    expect(usageInBillingUnits("cloud_agents.runs", "run", 12)).toBe(12);
  });
});
