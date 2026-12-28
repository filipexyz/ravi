// The platform module's implementation of `core/platform-operators` (see `operators.ts` and
// `.ravi/specs/console/modules`). The cloud composition root installs it; the open distribution has no
// platform module and uses the core's default, where nobody is an operator.

import type { PlatformOperatorsService } from "@/server/console/operators";
import {
  applyWorkosUserManagementMetadataToIdentity,
  isPlatformOperator,
  syncPlatformOperatorMirror,
} from "@/server/console/platform-operator";

export const platformOperators: PlatformOperatorsService = {
  async enrichIdentity(identity) {
    const resolved = await applyWorkosUserManagementMetadataToIdentity(identity);
    return { identity: resolved.identity, operatorMetadataResolved: resolved.workosMetadataResolved };
  },
  async mirror({ identity, user, operatorMetadataResolved }) {
    await syncPlatformOperatorMirror({ identity, user, workosMetadataResolved: operatorMetadataResolved });
  },
  isOperator: isPlatformOperator,
};
