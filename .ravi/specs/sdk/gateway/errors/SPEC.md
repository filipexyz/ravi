---
id: sdk/gateway/errors
title: "Gateway error observability"
kind: feature
domain: sdk
capability: gateway
feature: errors
tags:
  - errors
  - observability
applies_to:
  - src/sdk/gateway
  - src/cli/agent-contract.ts
  - src/cli/remote-gateway.ts
  - src/cli/codex-hook-transport.ts
  - packages/ravi-os-sdk/src/errors.ts
owners:
  - dev
status: draft
normative: true
---

# Gateway error observability

- Every gateway HTTP 4xx/5xx MUST carry the canonical error envelope: `success:false`, `op`, `exitCode`, `outcome`, and `error:{code,message,retryable,suggestedAction,requestId}`.
- A supplied invalid runtime credential MUST fail authentication before command access, including on `scope=open` command routes. Open routes MAY still omit authentication where their command policy allows it.
- An expired runtime credential MUST produce HTTP 401 with `CONTEXT_EXPIRED` and guidance to renew or reissue the credential. It MUST NOT become `PERMISSION_DENIED` or suggest increasing grants. A valid credential lacking authority MUST continue to produce HTTP 403 with `PERMISSION_DENIED`.
- The Codex pre-tool hook MUST preserve that distinction while returning a fail-closed `deny`: expired credentials identify `CONTEXT_EXPIRED`/401, revoked or unknown credentials identify `AUTH_REQUIRED`/401 with the corresponding sanitized cause, and only live credentials denied at command access identify `PERMISSION_DENIED`/403 and the missing capability. Authentication refusals MUST NOT invent a missing capability or encourage repeated tool attempts or additional grants.
- A rejected context record MAY be inspected to distinguish expiry from revocation, but MUST NOT be reused for authorization. Registry and bridge revocation checks remain authoritative; raw context keys MUST NOT appear in the error envelope.
- Request ids MUST be server-generated UUIDs, isolated across concurrent requests, also exposed as `x-request-id`. Caller-supplied ids MUST NOT be trusted or logged.
- Validation MUST identify fields in `issues[].path`; missing required handler flags (`--flag is required`) MUST additionally carry `field`, `argument`, `VALIDATION_ERROR`, exit 2 and HTTP 422. Schema/body usage errors remain HTTP 400, exit 2.
- CLI and SDK MUST preserve correlation ids and typed field/argument information. The CLI MUST show the request id in text mode as well as JSON mode.
- Local CLI/tool failures without an HTTP request MUST identify the operation without asking for a nonexistent request id. The gateway adds correlation-specific copy with the server-generated id.
- Public expected error messages and suggested actions MUST survive the common remote boundary after bounded sanitization. Arbitrary provider bodies, exception properties, stacks, credentials and secret-bearing paths MUST NOT cross it.
- A complete canonical `usage_error` envelope without validation issues MUST retain its sanitized public message without requiring a known sentence or prefix. HTTP 400/422 MUST NOT turn that reason into a generic input rejection. Structured issues keep priority, and malformed/unstructured responses retain their stricter projection.
- Permission failures MUST retain their declared code, exit taxonomy and server request id: an unknown profile is a usage error; `CONTACT_NOT_FOUND` remains an entity failure. The executor selected by `--agent` MUST NOT change this error projection.
- Generic fallbacks `Remote command failed` and `Inspect redacted remote logs` MUST NOT be rendered. Unusable upstream errors MUST identify the operation, code/status and a concrete next action.
- Unexpected failures before, during or after handler execution MUST produce HTTP 500 with a safe envelope. They MUST NOT escape into Bun's unstructured error response.
- The headline of an unexpected failure MUST state its redacted cause (`<op> failed: <cause>`), the same text the envelope already carries in `cause`. The generic "<op> failed internally" sentence is reserved for failures without a usable cause. Known infrastructure failures (internal bus timeout or unavailability, full disk) MUST be classified (`BUS_TIMEOUT`, `BUS_UNAVAILABLE`, `DISK_FULL`) instead of `UNHANDLED_ERROR`. See `quality/error-contract`.
- Internal error logs MUST retain bounded stack frames and cause chains, correlated by requestId and operation. They MUST NOT copy inputs, headers, argv or arbitrary exception properties, and MUST redact credential tokens, secret assignments and URLs.
- Diagnostics MUST emit the first occurrence at error level, suppress identical repeats for 60 seconds, and include the suppression count on the next emitted occurrence. The cache MUST be bounded (256 signatures). A suppressed response MUST carry `diagnosticRequestId` pointing to the emitted first occurrence. Repeated access logs MUST NOT defeat suppression.
- Validation MUST be non-retryable. Unexpected errors and malformed responses MUST NOT encourage automatic write retries: execution may already have occurred.
- A mutation's result MUST NOT turn into a failure after its effect is applied. When a `mutate` command's handler returns a field its `@Returns` schema does not declare, the gateway MUST remove the field and answer success with the declared shape (the one OpenAPI and the SDKs publish). A declared field that is missing or of the wrong type MUST be omitted from the response and the call still succeed. Each case MUST emit a structured `return_contract_violation` warning (command, requestId, schema paths, removed and invalid fields) and increment a violation counter. Validation keeps running: it is drift telemetry, not an exception. Read commands keep `RETURN_SHAPE_ERROR`/500, because no effect was applied.
- Defect class "handler returns a field the strict schema omits" (2nd occurrence: `pages` #705, `create-thread` #860/#901) is covered by the rule above for mutations. A registry-wide ratchet over mutation commands that declare a return schema is tracked as a follow-up task.
