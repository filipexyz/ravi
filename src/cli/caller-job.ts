/** Caller-declared correlation only. Never a credential or a target for a command. */
export const DETACHED_JOB_HEADER = "x-ravi-detached-job";
export function detachedJobId(value: string | undefined | null): string | undefined {
  return value && /^job_[A-Za-z0-9_]{1,64}$/.test(value) ? value : undefined;
}
