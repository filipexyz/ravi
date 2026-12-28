import type { VaultInventory, VaultInventoryItem } from "@/server/console/vault-inventory";

export const VAULT_INVENTORY_ENDPOINT = "/api/internal/vault/inventory";

export interface VaultInventoryResponse {
  status: "ok";
  inventories: VaultInventory[];
}

export type StorageTone = "ok" | "warn" | "err" | "neutral";

/** What the backend said about the stored value, in words. Never a value. */
export function storageSummary(item: Pick<VaultInventoryItem, "storage" | "backend">): { label: string; tone: StorageTone } {
  const storage = item.storage;
  if (!storage) return { label: "not checked", tone: "neutral" };
  if (!storage.available) {
    if (storage.reason === "unsupported") return { label: `${item.backend}: no metadata`, tone: "neutral" };
    return { label: `metadata ${storage.reason}`, tone: "warn" };
  }
  if (!storage.exists) return { label: "missing in vault", tone: "err" };
  if (storage.deleted) return { label: `v${storage.version ?? "?"} deleted`, tone: "err" };
  return { label: `v${storage.version ?? "?"}`, tone: "ok" };
}

/** Expired or expiring within 14 days. */
export function expiryState(expiresAt: number | null, now: number): "none" | "ok" | "soon" | "expired" {
  if (expiresAt === null) return "none";
  if (expiresAt <= now) return "expired";
  if (expiresAt - now <= 14 * 24 * 60 * 60 * 1000) return "soon";
  return "ok";
}

/** Shown as plain text; long values are cut for the table (the full text is in the title attribute). */
export function shortText(value: string | null | undefined, max = 60): string {
  if (!value) return "";
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
