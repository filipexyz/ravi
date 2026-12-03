/**
 * A `ravi` command run from inside an app hook (spec apps/hooks): the hook child carries RAVI_APP_HOOK=1 and no
 * context key. Without this guard the CLI would resolve the operator's default credential or take the operator's
 * terminal path (apply `apps hooks on` without a card, answer `ravi knowledge`), so a hook would act as the operator on
 * every turn, external contacts included. It fails closed before any command runs.
 */
import { APP_HOOK_PROCESS_ENV } from "../apps/hooks/types.js";
import { CONTRACT_EXIT_POLICY, ContractError } from "./agent-contract.js";

export function runsInsideAppHook(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[APP_HOOK_PROCESS_ENV]?.trim() === "1";
}

export function appHookNoRaviAccessError(argv: readonly string[]): ContractError {
  const op = argv.find((arg) => /^[a-z][a-z0-9._-]*$/i.test(arg)) ?? "ravi";
  return new ContractError(
    op,
    "APP_HOOK_NO_RAVI_ACCESS",
    "An app hook cannot call Ravi in this version.",
    CONTRACT_EXIT_POLICY,
    {
      cause:
        "This process is an app hook (RAVI_APP_HOOK=1). A hook runs without a context key, so a Ravi command from it would fall back to the operator's own access; it is refused before it runs.",
      context: { operation: "app hook" },
      suggestedAction:
        "Return the blocks from the data the request already carries (turn, agent, session, chat, actor). Calling Ravi from a hook needs the hook's own context key, planned for a later version.",
    },
  );
}
