export type ConsoleApiErrorPayload = {
  error: string;
  fieldErrors?: Record<string, string>;
  reason?: string;
  /** A sentence for callers of the Console API, when the code alone does not say what to do. The CLI adapters do not pass it on. */
  message?: string;
  /** Structured data the client needs to act on the error (e.g. what a confirmation must name). */
  details?: Record<string, unknown>;
};

export class ConsoleApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly payload: ConsoleApiErrorPayload,
  ) {
    super(payload.error);
  }
}
