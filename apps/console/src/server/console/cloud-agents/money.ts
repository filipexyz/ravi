// Money of cloud runs: the BRL per USD rate Ravi shows and charges with.
// One source: `RAVI_CLOUD_USD_BRL` (a decimal such as "5.43"). Without it,
// BRL amounts are unknown (null) and credits mode cannot start runs.

export type CloudFx = { rate: number; label: string };

export function cloudFx(env: NodeJS.ProcessEnv): CloudFx | null {
  const raw = env.RAVI_CLOUD_USD_BRL?.trim();
  if (!raw || !/^\d{1,3}(?:\.\d{1,6})?$/.test(raw)) return null;
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return { rate, label: raw };
}

/** US$ to R$, rounded up to the cent; null without a rate. */
export function usdToBrl(usd: number, fx: CloudFx | null): number | null {
  if (!fx) return null;
  return Math.ceil(usd * fx.rate * 100 - 1e-9) / 100;
}

/** US$ micros to R$ cents, rounded up. */
export function usdMicrosToBrlCents(micros: number, fx: CloudFx): number {
  return Math.ceil((micros / 1_000_000) * fx.rate * 100 - 1e-9);
}
