/**
 * The one rule for reading a stored `runtimePermissions.contactSandbox` value, shared by the codex
 * runtime, the break-glass guard and the storage sink, so that what turns the contact sandbox on is
 * also what it takes break-glass to turn off.
 *
 * Absent, empty or `"agent"` = the agent's own sandbox (the default since 02/12/2026). `"restricted"`,
 * or any other stored value nobody understands (a typo, `true`, `false`, a future version) = the
 * restricted contact sandbox: the only key that turns a protection on fails closed.
 */
export type ContactSandboxMode = "agent" | "restricted";

export function contactSandboxModeOfValue(raw: unknown): ContactSandboxMode {
  if (raw === undefined || raw === null || raw === "agent") return "agent";
  if (typeof raw === "string" && raw.trim() === "") return "agent";
  return "restricted";
}

/** True when a stored value is neither absent nor one of the two known modes. */
export function isUnknownContactSandboxValue(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "agent" || raw === "restricted") return false;
  return !(typeof raw === "string" && raw.trim() === "");
}
