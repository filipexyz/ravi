// The Ravi actions the default organization roles gained in migration 0075 (spec console/authority). The migration is
// SQL, so it cannot import this; `roles-parity.db.test.ts` checks the seeded rows against it, which keeps the two equal.

import type { RaviAction } from "./catalog";

export const DEFAULT_RAVI_ACTIONS_0075: Readonly<Record<string, readonly RaviAction[]>> = Object.freeze({
  owner: [
    "ravi.exec",
    "ravi.sessions.manage",
    "ravi.automation.manage",
    "ravi.agents.manage",
    "ravi.channels.manage",
    "ravi.apps.use",
    "ravi.apps.manage",
    "ravi.admin",
  ],
  admin: [
    "ravi.exec",
    "ravi.sessions.manage",
    "ravi.automation.manage",
    "ravi.agents.manage",
    "ravi.channels.manage",
    "ravi.apps.use",
    "ravi.apps.manage",
    "ravi.admin",
  ],
  developer: ["ravi.exec", "ravi.sessions.manage", "ravi.automation.manage", "ravi.apps.use"],
});
