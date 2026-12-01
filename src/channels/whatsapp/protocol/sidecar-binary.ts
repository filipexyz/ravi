import { join } from "node:path";

/**
 * Where the runner finds the WhatsApp sidecar binary on this machine.
 *
 * The release job builds the sidecar for each supported platform (see `scripts/build-whatsapp-sidecar.sh`) and ships
 * them inside the package under `dist/sidecars/whatsapp/<os>-<arch>/ravi-whatsapp-sidecar[.exe]`. This module is inert:
 * it computes a path and never spawns a process.
 */

export const SIDECAR_BINARY_NAME = "ravi-whatsapp-sidecar";
export const SIDECAR_BINARY_ENV = "RAVI_WHATSAPP_SIDECAR_BIN";

/** Platforms the release job builds. Keep in sync with `scripts/build-whatsapp-sidecar.sh`. */
export const SIDECAR_TARGETS = ["darwin-arm64", "darwin-amd64", "linux-amd64", "linux-arm64"] as const;
export type SidecarTarget = (typeof SIDECAR_TARGETS)[number];

const OS_NAMES: Record<string, string> = { darwin: "darwin", linux: "linux" };
const ARCH_NAMES: Record<string, string> = { arm64: "arm64", x64: "amd64" };

export type SidecarResolution =
  | { ok: true; target: SidecarTarget; path: string; source: "env" | "package" }
  | { ok: false; code: "SIDECAR_UNSUPPORTED_PLATFORM"; platform: string; arch: string };

export interface ResolveSidecarOptions {
  /** Directory that contains `dist/`, i.e. the installed package root. */
  packageRoot: string;
  platform?: string;
  arch?: string;
  env?: Record<string, string | undefined>;
}

/** Maps Node/Bun `process.platform` and `process.arch` to the sidecar target name, or null when unsupported. */
export function sidecarTargetFor(platform: string, arch: string): SidecarTarget | null {
  const os = OS_NAMES[platform];
  const cpu = ARCH_NAMES[arch];
  if (!os || !cpu) return null;
  const target = `${os}-${cpu}`;
  return (SIDECAR_TARGETS as readonly string[]).includes(target) ? (target as SidecarTarget) : null;
}

/** An explicit override wins (development and the shadow runbook); otherwise the packaged binary for this platform. */
export function resolveSidecarBinary(options: ResolveSidecarOptions): SidecarResolution {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const override = options.env?.[SIDECAR_BINARY_ENV]?.trim();
  const target = sidecarTargetFor(platform, arch);
  if (override) {
    // The override is trusted configuration; the target is still reported so health output can name the platform.
    return { ok: true, target: target ?? "linux-amd64", path: override, source: "env" };
  }
  if (!target) return { ok: false, code: "SIDECAR_UNSUPPORTED_PLATFORM", platform, arch };
  return {
    ok: true,
    target,
    path: join(options.packageRoot, "dist", "sidecars", "whatsapp", target, SIDECAR_BINARY_NAME),
    source: "package",
  };
}
