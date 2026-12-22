/**
 * The failures of `ravi media send` for an account a native channel owns. They live apart from `media-send.ts` so a
 * command can recognize them without importing the whole sender.
 */

export type NativeMediaSendErrorCode = "invalid_media" | "delivery_failed" | "queue_error";

/** A file for a native account that was refused or that the channel runner failed for good. */
export class NativeMediaSendError extends Error {
  constructor(
    readonly code: NativeMediaSendErrorCode,
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NativeMediaSendError";
  }
}
