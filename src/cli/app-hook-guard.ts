/**
 * A `ravi` command run from inside an app hook (spec apps/hooks): the hook child carries RAVI_APP_HOOK=1 and, unless
 * its manifest asked for one and the owner approved it (PR 6), no context key. Without a key the CLI would resolve the
 * operator's default credential or take the operator's terminal path (apply `apps hooks on` without a card, answer
 * `ravi knowledge`), so a hook would act as the operator on every turn, external contacts included: it fails closed
 * before any command runs. With the hook's own key (`RAVI_CONTEXT_KEY`, cut to the turn and the manifest and revoked
 * when the hook ends) the command runs as that key, like any child CLI. The runner strips every RAVI_* variable it
 * inherits, so the only key a hook child can hold is the one the runner gave it.
 */
import { APP_HOOK_PROCESS_ENV } from "../apps/hooks/types.js";
import { CONTRACT_EXIT_POLICY, ContractError } from "./agent-contract.js";

export function runsInsideAppHook(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[APP_HOOK_PROCESS_ENV]?.trim() === "1";
}

/** Inside an app hook and without the hook's own context key: the CLI must refuse before any command runs. */
export function runsInsideAppHookWithoutKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return runsInsideAppHook(env) && !env.RAVI_CONTEXT_KEY?.trim();
}

export function appHookNoRaviAccessError(argv: readonly string[]): ContractError {
  const op = argv.find((arg) => /^[a-z][a-z0-9._-]*$/i.test(arg)) ?? "ravi";
  return new ContractError(
    op,
    "APP_HOOK_NO_RAVI_ACCESS",
    "An app hook without its own context key cannot call Ravi.",
    CONTRACT_EXIT_POLICY,
    {
      cause:
        "This process is an app hook (RAVI_APP_HOOK=1) with no context key of its own, so a Ravi command from it would fall back to the operator's own access; it is refused before it runs.",
      context: { operation: "app hook" },
      suggestedAction:
        "Return the blocks from the data the request already carries (turn, agent, session, chat, actor), or declare hooks.prompt.context: true with the capabilities the hook needs in context.allow and have the owner switch the hook on again (ravi apps hooks on <app> --agent <id> --execute).",
    },
  );
}
