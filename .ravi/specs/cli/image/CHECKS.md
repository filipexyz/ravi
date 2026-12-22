# Image agent-first CLI contract / CHECKS

## Checks

- `image generate "<prompt>" --json` without a delivery target MUST run without
  `--execute` (async by default; `--sync` calls the provider inline).
- A generate run that will deliver MUST exit 3 without `--execute` before
  artifact, worker, provider and sender side effects.
- Generate and atlas delivery plans MUST NOT contain prompt/caption bytes,
  absolute source/output paths or chat/thread ids. They retain only basename,
  output-directory mode/presence and target presence metadata.
- Internal worker args MUST include `--execute` only for approved delivery.
- Provider-resolution failures (`No image provider configured`) and the
  `--async`+`--sync` conflict, missing local input/source and missing delivery
  target MUST fail with exit 1 BEFORE the brake.
- `image atlas split` MUST run immediately without `--send`; with `--send`, it
  MUST require `--execute` before splitting, artifacts and delivery.
- The `sendCommand` field of each generated image MUST read
  `ravi media send "<path>" --execute`.
- `bun test src/cli/commands/image-contract.test.ts` SHOULD pass after any
  change to the image contract surface.
- A provider failure MUST be classified from a structural sign (HTTP status, SDK
  error class or network code), never from text alone, and only around the
  provider call. A text-only model answer containing "billing", "unavailable" or
  "does not exist" MUST keep its own message and MUST NOT become a typed error.
- A typed provider failure MUST carry `retryable` and `mayHaveRun` in the `--sync
  --json` envelope and in the artifact `errorDetails`; `billing`, `quota`, `auth`,
  `invalid_input` and `model_not_found` MUST NOT be retryable.
- `bun test src/image/` SHOULD pass after any change to provider error handling.
- A default model that belongs to the other provider MUST be skipped with a warning and MUST NOT reach the provider; an explicit `--model` MUST pass through unchanged.
- The generate payload and the artifact metadata MUST carry `warnings` when an option is approximated or ignored, and the async worker MUST keep the warnings the parent recorded.
- `bun test src/image/options.test.ts src/cli/commands/image-contract.test.ts` SHOULD pass after any change to image option resolution.
