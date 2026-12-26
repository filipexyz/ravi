import { errorDiagnostic, projectDiagnosticContext, type ErrorDiagnostic } from "../utils/error-diagnostic.js";
import { safeDiagnosticField } from "../../packages/ravi-os-sdk/src/diagnostic-redactor.js";
import { stripVTControlCharacters } from "node:util";
import {
  CLOUD_AUTH_ERROR_CODES,
  CloudAuthError,
  ConsoleRequestInterruptedError,
  LocalLoginStoreError,
  isConnectorPolicyCode,
  isRetryableCloudAuthError,
  isAwaitingLoginError,
  RenewalAnswerUnreadableError,
} from "../cloud-auth/errors.js";
import {
  ContractError,
  CONTRACT_EXIT_ERROR,
  CONTRACT_EXIT_POLICY,
  CONTRACT_EXIT_USAGE,
  sanitizePublicContractMessage,
  type ContractErrorDetails,
} from "./agent-contract.js";
import { getContext } from "./context.js";
import { projectPageDomainSetups } from "../pages/domain-setup.js";
import { turnLinkContract } from "../identity-link/turn-link-copy.js";
import { TurnRefusalError, turnRefusalDetails } from "../cloud-auth/turn-refusal.js";
import { payloadInvalidIssues, sanitizePayloadInvalidMessage } from "./payload-error-message.js";
import {
  consoleRefusalNextStep,
  describeConsoleRefusal,
  projectConsoleRefusal,
  CONSOLE_REFUSAL_CODES,
  UNKNOWN_REASON_TITLE,
  type ConsoleRefusal,
} from "./console-refusal.js";

/**
 * The Console answered with a reason of its own (a refusal), whether or not Ravi knows the reason. The response is then a
 * refusal and not a validation made on this machine: its message is never shown, never read for issues, and its body is
 * always marked as discarded.
 */
function consoleNamedAReason(error: CloudAuthError): boolean {
  if (error.status === undefined || !CONSOLE_REFUSAL_CODES.has(error.code)) return false;
  if (error.consoleNamedReason === true) return true;
  const reason = error.details?.reason;
  return typeof reason === "string" && reason.trim() !== "";
}

/** The rule the Console named for this refusal, shape-checked; `undefined` when it named none (an older Console). */
function consoleRefusalOf(error: CloudAuthError): ConsoleRefusal | undefined {
  // An error built on this machine (no HTTP status) never reached the Console: it is not "the Console refused it".
  if (error.status === undefined) return undefined;
  return CONSOLE_REFUSAL_CODES.has(error.code) ? projectConsoleRefusal(error.details) : undefined;
}

export function commandOperation(group: string, command: string): string {
  if (group === "_root") return command;
  return `${group.replaceAll("_", " ")} ${command}`;
}

/** Map provider/auth failures into the global CLI exit taxonomy without losing their stable code. */
export function cloudErrorToContractError(op: string, error: CloudAuthError): ContractError {
  const refusal = consoleRefusalOf(error);
  const remoteRefusal = refusal !== undefined || consoleNamedAReason(error);
  // A refusal the Console named is projected from its closed fields alone: the message of the HTTP response (which can
  // start with any "safe local" prefix, "Console request failed." included) is neither the title nor a source of issues.
  const baseIssues =
    error.code === "PAYLOAD_INVALID" && !remoteRefusal
      ? payloadInvalidIssues(error.message, error.issues)
      : error.issues;
  // The refusal's own field joins the issues the error already has; it is never dropped for them.
  const refusalIssue =
    refusal?.field !== undefined ? { path: [refusal.field], code: refusal.reason, message: refusal.reason } : undefined;
  const issues =
    refusalIssue &&
    !baseIssues?.some((issue) => issue.code === refusalIssue.code && issue.path.join(".") === refusal?.field)
      ? [...(baseIssues ?? []), refusalIssue]
      : baseIssues;
  const connectorTurn = connectorTurnCopy(error);
  const domainSetup =
    error.code === "DOMAIN_SETUP_REQUIRED" ? projectPageDomainSetups(error.details?.setups) : undefined;
  const turnLink = turnLinkErrorCopy(error);
  const turnRefusal = turnRefusalErrorCopy(error);
  const headline =
    interruptedCopy(error) ??
    localLoginStoreCopy(error)?.message ??
    turnRefusal?.message ??
    turnLink?.message ??
    connectorTurn?.message ??
    (remoteRefusal && error.code === "PAYLOAD_INVALID"
      ? refusal
        ? "Console request input was invalid."
        : UNKNOWN_REASON_TITLE
      : publicMessage(error.code, error.message));
  const message = refusal ? `${headline} ${describeConsoleRefusal(refusal)}` : headline;
  return new ContractError(
    op,
    error.code,
    message,
    error.code === "PAYLOAD_INVALID"
      ? CONTRACT_EXIT_USAGE
      : isConnectorPolicyCode(error.code) || connectorTurn?.policy
        ? CONTRACT_EXIT_POLICY
        : CONTRACT_EXIT_ERROR,
    {
      ...cloudFailureDiagnostic(op, error, message, remoteRefusal),
      ...{
        retryable: isRetryableCloudAuthError(error),
        // This process stopped waiting: a Ravi-side outcome, not a decision of the Console. `mayHaveRun` says whether
        // the request was a change the Console may have applied; agents check the state before repeating one.
        // A wait for a new login is not a temporary failure: it lasts until a new login, so it is not `transient`.
        ...(error instanceof ConsoleRequestInterruptedError
          ? { transient: !isAwaitingLoginError(error), mayHaveRun: error.mayHaveRun }
          : {}),
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(issues ? { issues } : {}),
        suggestedAction:
          (refusal && consoleRefusalNextStep(refusal)) ??
          (error instanceof ConsoleRequestInterruptedError
            ? interruptedSuggestedAction(error)
            : error instanceof RenewalAnswerUnreadableError
              ? LOGIN_RENEWAL_UNREADABLE_NEXT_STEP
              : (localLoginStoreCopy(error)?.suggestedAction ?? suggestedAction(error.code))),
        ...(domainSetup ? { domainSetup } : {}),
        // The structured fact that the Console refused this (whatever reason it named): what a reader of the envelope
        // decides on, never a phrase in the message.
        ...(remoteRefusal ? { consoleRefusal: true } : {}),
        ...(connectorTurn?.details ?? {}),
        ...(turnLink?.details ?? {}),
        ...(turnRefusal?.details ?? {}),
      },
    },
  );
}

/**
 * CloudAuthError.message may contain a remote response body, even when the
 * outer headline comes from our catalog. Only local projections and already
 * contracted causes cross this boundary; untyped fetch/provider text has no
 * provenance here and is represented by a marker, not copied into cause.
 */
function cloudFailureDiagnostic(
  op: string,
  error: CloudAuthError,
  message: string,
  /** The message of this HTTP response was replaced by the Console's projected refusal: its body is discarded, always marked. */
  remoteRefusal = false,
): ErrorDiagnostic {
  const messages: string[] = [];
  const seen = new Set<CloudAuthError>();
  let current: unknown = error;
  let inheritedContext = {};
  while (current instanceof CloudAuthError) {
    if (seen.has(current)) {
      messages.push("[circular cause]");
      current = undefined;
      break;
    }
    if (seen.size >= 16) {
      messages.push("[cause chain truncated]");
      current = undefined;
      break;
    }
    seen.add(current);
    const localSelection = localLoginStoreCopy(current);
    if (localSelection) {
      // Made here from a closed set of words: nothing of a response, a path or an id is in it.
      messages.push(localSelection.message);
      current = undefined;
      break;
    }
    if (current instanceof ConsoleRequestInterruptedError) {
      messages.push(interruptedCopy(current) ?? publicMessage(current.code, current.message));
      messages.push(current.causeSummary);
      current = undefined;
      break;
    }
    const local =
      turnRefusalErrorCopy(current)?.message ??
      turnLinkErrorCopy(current)?.message ??
      connectorTurnCopy(current)?.message;
    const projected = current === error ? message : (local ?? publicMessage(current.code, current.message));
    messages.push(projected);
    const discardedRemoteBody = remoteRefusal && current === error;
    const projectedSource =
      !discardedRemoteBody &&
      (local !== undefined ||
        current.code === "DOMAIN_SETUP_REQUIRED" ||
        (current.code === "PAYLOAD_INVALID" && sanitizePayloadInvalidMessage(current.message) !== undefined));
    if (discardedRemoteBody || (!projectedSource && current.message !== projected)) {
      messages.push("[redacted:provider.body]");
    }
    current = safeDiagnosticField(current, "cause");
  }
  if (current instanceof ContractError) {
    const contracted = current.envelope().error;
    messages.push(typeof contracted.cause === "string" ? contracted.cause : contracted.message);
    inheritedContext = projectDiagnosticContext(contracted.context);
  } else if (current !== undefined && current !== null) {
    messages.push("[redacted:provider.body]");
  }
  return errorDiagnostic(messages.join("\nCaused by: "), {
    ...inheritedContext,
    operation: op,
    provider: error instanceof LocalLoginStoreError ? "local" : "console",
    code: error.code,
    ...(error.status !== undefined ? { status: error.status } : {}),
  });
}

/**
 * The saved selection of the active login could not be read (a {@link LocalLoginStoreError}): the words and the next step
 * of what failed on THIS machine. The class is the mark, so a Console response never gets them; the catalog's "Console service
 * is unavailable" for the same code would blame the Console for a local failure and, for a selection that cannot be read,
 * offer a repeat that never helps.
 */
function localLoginStoreCopy(error: CloudAuthError): { message: string; suggestedAction: string } | null {
  return error instanceof LocalLoginStoreError ? { message: error.message, suggestedAction: error.nextStep } : null;
}

/**
 * `ACTOR_UNKNOWN` this side built (a {@link TurnRefusalError}): its reason
 * and the copy for that reason. The class is the mark: a Console response is
 * never one, so a remote `ACTOR_UNKNOWN` keeps the catalog copy whatever its
 * details say.
 */
function turnRefusalErrorCopy(error: CloudAuthError): { message: string; details: ContractErrorDetails } | null {
  if (!(error instanceof TurnRefusalError)) return null;
  const message = sanitizePublicContractMessage(error.message);
  if (!message) return null;
  return { message, details: { ...turnRefusalDetails(error.reason), suggestedAction: error.suggestedAction } };
}

/**
 * `ACTOR_NOT_LINKED` after the client started the person's link: local copy
 * for what was set in motion (a "message me in private" on WhatsApp, a link
 * sent on Slack), with the line to say in the chat.
 */
function turnLinkErrorCopy(error: CloudAuthError): { message: string; details: ContractErrorDetails } | null {
  return error.code === "ACTOR_NOT_LINKED" ? turnLinkContract(error.details?.linkFlow) : null;
}

/** Details a locally built connector-turn error may carry into the public envelope. */
const CONNECTOR_TURN_DETAIL_KEYS = [
  "chatLine",
  "chatLinePt",
  "replyTo",
  "reconnectLink",
  "approvalId",
  "approvalLink",
  "expiresAt",
  "retryWith",
  "consentLink",
  "suggestedAction",
] as const;

/**
 * Connector errors built by the local turn classification (`src/link`) carry
 * their own agent-facing text: what to say in the chat and where, and, when
 * the code's catalog next step would contradict that, their own
 * `suggestedAction`. Errors from Link or Console keep the fixed catalog copy,
 * because their text is remote.
 * A local error may also say it is a policy block (exit 3) when its code is
 * not always one: "the person asking has no account connected" is, while the
 * operator's own missing connection is a plain error.
 */
function connectorTurnCopy(
  error: CloudAuthError,
): { message: string; details: ContractErrorDetails; policy: boolean } | null {
  if (!error.code.startsWith("CONNECTOR_") || error.details?.source !== "connector-turn") return null;
  const message = sanitizePublicContractMessage(error.message);
  if (!message) return null;
  const details: ContractErrorDetails = {};
  for (const key of CONNECTOR_TURN_DETAIL_KEYS) {
    const value = error.details[key];
    if (typeof value === "string" && value.trim()) details[key] = value;
  }
  return { message, details, policy: error.exitCode === CONTRACT_EXIT_POLICY };
}

/**
 * The words of an interruption this process made (the class is the mark: a Console body never builds one). They are made
 * here from a method and a number, so they carry no provider text.
 */
function interruptedCopy(error: CloudAuthError): string | null {
  // A renewal answer that could not be read keeps its own words (status, content type and size made here), not the
  // generic outage text of `SERVER_UNAVAILABLE`: the login stays blocked until a new one is approved.
  return error instanceof ConsoleRequestInterruptedError || error instanceof RenewalAnswerUnreadableError
    ? (sanitizePublicContractMessage(error.message) ?? null)
    : null;
}

/** What a renewal answer that could not be read says to do. Fixed local words. */
export const LOGIN_RENEWAL_UNREADABLE_NEXT_STEP =
  "the command did not run: the Console answered the login renewal but the answer could not be read, and the Console may have renewed the saved login, so it is not sent again; the owner is told in the chat with a link to approve a new login (or run `ravi login` in a terminal)";

/** What a wait for a new login says to do. Fixed local words: the remote relay selects them, it never copies remote text. */
export const LOGIN_RENEWAL_NEXT_STEP =
  "the command did not run: the login renewal did not finish and the Console may have changed the saved login, so it is not sent again; the owner is told in the chat with a link to approve a new login (or run `ravi login` in a terminal), and what was queued for the Console is kept";

function interruptedSuggestedAction(error: ConsoleRequestInterruptedError): string {
  if (error.purpose === "login_refresh") return LOGIN_RENEWAL_NEXT_STEP;
  if (error.code === "CONSOLE_REQUEST_CANCELLED") {
    if (error.beforeSend)
      return "the request was cancelled before it was sent, so that request changed nothing (earlier steps of the command, such as a host, an upload session or files, may have run): run the command again only if the cancel was not intended";
    return error.mayHaveRun
      ? "the request was cancelled after it was sent and the Console may have applied it: read the state first (for pages, `ravi pages published`) before repeating it"
      : "the request was cancelled after it was sent; it only reads data: run the command again only if the cancel was not intended";
  }
  if (error.beforeSend)
    return "the final publish request was not sent (earlier steps may have run, and the page was not changed): repeat the command, with more time if the caller allows it";
  if (!error.mayHaveRun) return "the request only read data: repeat the command";
  if (error.repeatable)
    return "the Console may have applied it, but this request is safe to repeat: repeat the command";
  return "do not repeat it blindly: the Console may have applied the change; read the state first (for pages, `ravi pages published`), and repeat only if it is not there";
}

function publicMessage(code: CloudAuthError["code"], sourceMessage: string): string {
  switch (code) {
    case "AUTH_REQUIRED":
      return "Console authentication is required.";
    case "AUTH_PENDING":
      return "Console authentication is still pending.";
    case "AUTH_EXPIRED":
      return "Console authentication expired.";
    case "INSTALLATION_REVOKED":
      return "Console installation access was revoked.";
    case "ORG_ACCESS_DENIED":
      return "Console organization access was denied.";
    case "PROJECT_ACCESS_DENIED":
      return "Console project access was denied.";
    case "PUBLISH_NOT_ALLOWED":
      return "Console publishing is not allowed.";
    case "DOMAIN_SETUP_REQUIRED":
      return safeDomainSetupMessage(sourceMessage);
    case "PAYLOAD_INVALID":
      return sanitizePayloadInvalidMessage(sourceMessage) ?? "Console request input was invalid.";
    case "CONSOLE_PAYMENT_REQUIRED":
      return "The Console refused the request with HTTP 402: a plan, payment or project limit, not the command input. The operator resolves it in the Console.";
    case "RATE_LIMITED":
      return "Console request was rate limited.";
    case "SERVER_UNAVAILABLE":
      return "Console service is unavailable.";
    case "CONSOLE_REQUEST_TIMEOUT":
      return "This process stopped waiting for the Console; the Console may still have received and finished the request.";
    case "CONSOLE_REQUEST_CANCELLED":
      return "The request to the Console was cancelled before the Console answered; it may still have been received.";
    case "HOST_UNREACHABLE":
      return "Console is unreachable from this provider sandbox. The host CLI can reach Console.";
    case "CREDENTIALS_INVALID":
      return "Console credentials are invalid.";
    case "CLOUD_PUBLISH_NOT_IMPLEMENTED":
      return "Console publishing is unavailable for this command.";
    case "CONTACT_REQUIRED":
      return "ravi link needs the current chat message to come from a known person (a resolved contact).";
    case "ACTOR_BINDING_CONFLICT":
      return "This contact is already linked to a different Console user.";
    case "LOCAL_INSTALLATION_MISSING":
      return "Console does not know this local Ravi installation.";
    case "INSTALLATION_MISMATCH":
      return "The request named a different installation than the current Console session.";
    case "LINK_APPROVAL_REQUIRED":
      return "Linking requires the person's approval in the browser; the direct link call is closed.";
    case "LINK_REQUESTS_UNAVAILABLE":
      return "This Console does not support link approval requests yet.";
    case "LINK_DM_UNSUPPORTED":
      return "Ravi cannot send a private message to this person on this channel.";
    case "LINK_DM_FAILED":
      return "Ravi could not send the private message to the person who asked.";
    case "NOT_FOUND":
      return "Console resource was not found.";
    case "CONFLICT":
      return "Console rejected the request because it conflicts with the current state.";
    case "VERSION_CONFLICT":
      return "Console resource changed since it was read.";
    case "CONNECTOR_GROUP_BLOCKED":
      return "In a group, a personal connection is only used when its owner asks there.";
    case "CONNECTOR_SPEAKER_NOT_OWNER":
      return "This connection only serves its owner's own requests.";
    case "CONNECTOR_DISABLED_BY_ORG":
      return "The organization turned this connector off.";
    case "CONNECTOR_TOOL_BLOCKED":
      return "The account owner or the organization blocked this tool.";
    case "CONNECTOR_APPROVAL_REQUIRED":
      return "The account owner must approve this action first.";
    case "CONNECTOR_APPROVAL_PENDING":
      return "The approval for this action is still waiting for the account owner.";
    case "CONNECTOR_APPROVAL_DENIED":
      return "The account owner denied this action.";
    case "CONNECTOR_APPROVAL_INVALID":
      return "The approval does not match this action.";
    case "CONNECTOR_CONSENT_REQUIRED":
      return "The person asking must allow this agent to use their account first.";
    case "CONNECTOR_NOT_LINKED":
      return "The person asking is not linked to a Console user.";
    case "CONNECTOR_CONNECTION_REQUIRED":
      return "No connected account was found for this service.";
    case "CONNECTOR_REAUTH_REQUIRED":
      return "The connection expired and must be reconnected.";
    case "CONNECTOR_PERMISSION_REQUIRED":
      return "The connection does not allow this action: it is read only or misses a permission.";
    case "CONNECTOR_POLICY_ABOVE_CEILING":
      return "The organization's limit for this tool does not allow that policy.";
    case "CONNECTOR_FORBIDDEN":
      return "Only the owner of this connection can do that.";
    case "ACTOR_NOT_LINKED":
      return "The person asking is not linked to a Console user on this Ravi.";
    case "ACTOR_UNKNOWN":
      return "Ravi could not tell who is asking in this turn, so it will not act on anyone's behalf.";
    case "KNOWLEDGE_TURN_NOT_OPERATOR":
      return "Knowledge answers only the operator's own turns.";
    case "KNOWLEDGE_DISABLED":
      return "Knowledge is not enabled for this organization.";
    case "KNOWLEDGE_UNAVAILABLE":
      return "This Console does not serve Knowledge yet.";
  }
}

/**
 * Local copy for a cloud code, for transports that must not trust remote text.
 * Codes whose copy depends on the source message return undefined.
 */
export function cloudContractCatalogCopy(code: string): { message: string; suggestedAction: string } | undefined {
  if (!isCloudAuthErrorCode(code) || code === "PAYLOAD_INVALID" || code === "DOMAIN_SETUP_REQUIRED") return undefined;
  return { message: publicMessage(code, ""), suggestedAction: suggestedAction(code) };
}

/** Render once for the local CLI. Tools and gateway serialize the returned ContractError themselves. */
export function renderCloudContractError(error: ContractError, asJson: boolean | undefined): void {
  if (getContext({ localOnly: true })?.suppressCliOutput === true) return;
  if (asJson) {
    console.log(JSON.stringify(error.envelope(), null, 2));
    return;
  }
  console.error(`${error.code}: ${error.message}`);
  // A connector line the message refers to without quoting it (one with a link).
  const chatLine = error.details.chatLine;
  if (typeof chatLine === "string" && chatLine.length > 0 && !error.message.includes(chatLine)) {
    console.error(`Chat line: ${chatLine}`);
  }
  const next = error.details.suggestedAction;
  if (typeof next === "string" && next.length > 0) console.error(`Next: ${next}.`);
}

function suggestedAction(code: CloudAuthError["code"]): string {
  switch (code) {
    case "AUTH_REQUIRED":
    case "AUTH_EXPIRED":
    case "CREDENTIALS_INVALID":
      return "run 'ravi login' and retry";
    case "AUTH_PENDING":
      return "complete authentication, then retry";
    case "INSTALLATION_REVOKED":
      return "reconnect the Console installation, then retry";
    case "ORG_ACCESS_DENIED":
    case "PROJECT_ACCESS_DENIED":
    case "PUBLISH_NOT_ALLOWED":
      return "request the required Console access before retrying";
    case "DOMAIN_SETUP_REQUIRED":
      return "complete the displayed DNS action, wait for propagation, then rerun the same command";
    case "PAYLOAD_INVALID":
      return "correct the command input and retry";
    case "CONSOLE_PAYMENT_REQUIRED":
      return "ask the operator to check the plan, payment or limits of the project in the Console; repeating the command does not help";
    case "RATE_LIMITED":
      return "wait for the provider rate limit to reset, then retry";
    case "SERVER_UNAVAILABLE":
      return "retry when the provider is available";
    case "CONSOLE_REQUEST_TIMEOUT":
    case "CONSOLE_REQUEST_CANCELLED":
      return "check the state in the Console before repeating a command that changes it; a read can be repeated; if the message names a login renewal, a new login is needed (the owner approves it in the chat, or run `ravi login` in a terminal)";
    case "HOST_UNREACHABLE":
      return "run the same `ravi pages` command on the host, or retry after the host CLI gateway socket is available";
    case "CLOUD_PUBLISH_NOT_IMPLEMENTED":
      return "use a supported publish path";
    case "CONTACT_REQUIRED":
      return "ask the person to send the request from their own account in a routed chat; ravi link never takes a contact flag";
    case "ACTOR_BINDING_CONFLICT":
      return "run `ravi unlink` from the linked person's chat, or have them revoke it on the Console /link page, then retry";
    case "LOCAL_INSTALLATION_MISSING":
    case "INSTALLATION_MISMATCH":
      return "run 'ravi login' on the daemon host, then retry";
    case "LINK_APPROVAL_REQUIRED":
      return "run `ravi link` from the person's chat turn; Ravi sends them a private approval link";
    case "LINK_REQUESTS_UNAVAILABLE":
      return "update Ravi Console to a version with link approval requests, then retry";
    case "LINK_DM_UNSUPPORTED":
      return "ask the person, in plain words and without error codes, to make the request on Slack or WhatsApp, where Ravi can reach them privately";
    case "LINK_DM_FAILED":
      return "ask the person, in plain words and without error codes, to message you in private, then retry from that private chat";
    case "NOT_FOUND":
      return "check the id or slug against the parent listing, then retry";
    case "CONFLICT":
      return "re-read the resource, resolve the conflict, then retry";
    case "VERSION_CONFLICT":
      return "re-read the resource and retry with its current version";
    case "CONNECTOR_GROUP_BLOCKED":
      return "tell the person in the group that this connection is not theirs; do not retry as is (a person_asking agent uses the asker's own account, a shared one the account granted to the room)";
    case "CONNECTOR_SPEAKER_NOT_OWNER":
      return "tell the person you cannot use the owner's account for their request; do not retry with another flag or connector";
    case "CONNECTOR_DISABLED_BY_ORG":
      return "ask an organization owner or admin to turn the connector on in Console";
    case "CONNECTOR_TOOL_BLOCKED":
      return "the owner can change this tool's policy on the Console Connectors page; do not retry as is";
    case "CONNECTOR_APPROVAL_REQUIRED":
      return "send the approval link to the account owner privately, never in a group, then re-run the same command with --approval <id> after they approve";
    case "CONNECTOR_APPROVAL_PENDING":
      return "wait for the account owner to decide, then re-run the same command with the same --approval <id>";
    case "CONNECTOR_APPROVAL_DENIED":
      return "do not retry; tell the person the account owner declined, so it was not done";
    case "CONNECTOR_APPROVAL_INVALID":
      return "run the same command again without --approval to ask for a new approval";
    case "CONNECTOR_CONSENT_REQUIRED":
      return "send the consent link to that person privately, then retry after they approve";
    case "CONNECTOR_NOT_LINKED":
      return "run `ravi link` from the person's own chat turn; Ravi sends them a private approval link";
    case "KNOWLEDGE_TURN_NOT_OPERATOR":
      return "ask in the operator's private chat or terminal";
    case "KNOWLEDGE_DISABLED":
      return "ask an org owner or admin to enable Knowledge in the Console";
    case "KNOWLEDGE_UNAVAILABLE":
      return "update Ravi Console, then retry";
    case "CONNECTOR_CONNECTION_REQUIRED":
      return "ask the account owner to connect one on the Console Connectors page (`ravi connectors connect google`)";
    case "CONNECTOR_REAUTH_REQUIRED":
      return "tell the account owner privately to reconnect it on the Console Connectors page";
    case "CONNECTOR_PERMISSION_REQUIRED":
      return "tell the account owner privately to allow writing, or reconnect, on the Console Connectors page; do not retry as is";
    case "CONNECTOR_POLICY_ABOVE_CEILING":
      return "pick a stricter policy, or ask an organization owner or admin to raise the limit";
    case "CONNECTOR_FORBIDDEN":
      return "ask the connection's owner to make this change";
    case "ACTOR_NOT_LINKED":
      return "run `ravi link` from the person's own chat turn; Ravi sends them a private approval link";
    case "ACTOR_UNKNOWN":
      return "do not retry from this turn; the person can ask from their own chat, or the operator can run the command in the terminal";
  }
}

export function safeDomainSetupMessage(message: string): string {
  const sanitized = stripVTControlCharacters(message)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
  if (!sanitized) return "Ravi Pages domain setup requires an external DNS action.";
  return sanitized.length > 4096 ? `${sanitized.slice(0, 4093)}...` : sanitized;
}

function isCloudAuthErrorCode(code: string): code is CloudAuthError["code"] {
  return (CLOUD_AUTH_ERROR_CODES as readonly string[]).includes(code);
}
