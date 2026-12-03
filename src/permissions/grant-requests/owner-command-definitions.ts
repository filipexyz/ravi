/**
 * Every operator command a turn may ask the owner to run, registered in any
 * process that decides grant requests. Imported by the grant-request service so
 * an approval never meets an unknown command.
 */
import "../../bridge/owner-commands.js";
import "../../apps/store/sign-owner-command.js";
import "../../db/prune-owner-command.js";
import "../../apps/hooks/owner-command.js";
