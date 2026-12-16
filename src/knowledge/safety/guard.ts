import { errorDiagnostic } from "../../utils/error-diagnostic.js";
// The command gate every `ravi knowledge` command runs first (contract §11.2):
// the turn classifier (§11.1). A refusal is exit 3 with one English line in
// `issues[]` the agent acts on.
//
// There is no installation-wide exposure gate: whether some other agent can
// be reached by outsiders never blocks the operator's own turn (owner
// decision, 07/12/2026). `ravi doctor` still reports outside-reachable agents
// that can read files or run code (`permissions.outside_reachable_exec`,
// a warning), and the turn gate keeps every non-operator turn out.

import { CONTRACT_EXIT_POLICY, ContractError, renderContractError } from "../../cli/agent-contract.js";
import { KNOWLEDGE_ISSUE_TEXT } from "../errors.js";
import type { KnowledgeTurn } from "../types.js";
import { classifyKnowledgeTurn, type KnowledgeTurnVerdict } from "./turn.js";

export function assertKnowledgeAllowed(
  op: string,
  asJson: boolean,
  deps?: { classify?: () => KnowledgeTurnVerdict },
): { turn: KnowledgeTurn } {
  const verdict = (deps?.classify ?? (() => classifyKnowledgeTurn()))();
  if (!verdict.ok) {
    fail(
      new ContractError(
        op,
        "KNOWLEDGE_TURN_NOT_OPERATOR",
        "Knowledge answers only the operator's own turns: the terminal, the operator's direct chat and the operator's routines.",
        CONTRACT_EXIT_POLICY,
        {
          ...errorDiagnostic(
            "Knowledge answers only the operator's own turns: the terminal, the operator's direct chat and the operator's routines.",
            { operation: op },
          ),
          ...{
            retryable: false,
            refusal: verdict.reason,
            issues: [KNOWLEDGE_ISSUE_TEXT.KNOWLEDGE_TURN_NOT_OPERATOR as string],
          },
        },
      ),
      asJson,
    );
  }
  return { turn: verdict.turn };
}

function fail(error: ContractError, asJson: boolean): never {
  renderContractError(error, asJson);
  throw error;
}
