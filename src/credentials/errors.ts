/**
 * Stable, non-secret failure codes for the credential broker. Callers such as
 * the native channel runner map these to health reasons and logs; the message
 * may name the connection but never carries secret material.
 */
export type CredentialBrokerErrorCode =
  | "caller_invalid"
  | "authorization_denied"
  | "approval_required"
  | "connection_not_found"
  | "connection_disabled"
  | "backend_unavailable"
  | "secret_unavailable";

/**
 * Why an `approval_required` refusal happened: a write refused in an agent
 * turn (the operator can run it from their own terminal), or an approval held
 * open by an external permission provider (decided there, never in a chat).
 */
export type CredentialApprovalCause = "refused_in_turn" | "pending_external";

export class CredentialBrokerError extends Error {
  /**
   * Non-secret, human-readable reason for a refusal (for example, why an
   * approval could not be granted). Never derived from backend or parser
   * output, so it may be shown to the caller.
   */
  readonly detail?: string;
  /** Set on `approval_required` only: which kind of approval stopped the call. */
  readonly approval?: CredentialApprovalCause;

  constructor(
    readonly code: CredentialBrokerErrorCode,
    message: string,
    options?: { cause?: unknown; detail?: string; approval?: CredentialApprovalCause },
  ) {
    super(message, options);
    this.name = "CredentialBrokerError";
    this.detail = options?.detail;
    this.approval = options?.approval;
  }
}

export function isCredentialBrokerError(error: unknown): error is CredentialBrokerError {
  return error instanceof CredentialBrokerError;
}
