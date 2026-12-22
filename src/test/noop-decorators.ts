/**
 * The CLI decorators as no-ops, for tests that load a command module without
 * registering it. It spreads the real module first, so an export added to
 * `src/cli/decorators.ts` later (as `Entrypoint` was) is still there: a partial
 * mock leaks to later files in the same `bun test` process and breaks them.
 */
import * as realDecorators from "../cli/decorators.js";

const noop = () => () => {};

export const noopDecorators = {
  ...realDecorators,
  Group: noop,
  Command: noop,
  CommandAccess: noop,
  Scope: noop,
  CliOnly: noop,
  Entrypoint: noop,
  Returns: Object.assign(noop, { binary: noop }),
  Arg: noop,
  Option: noop,
};
