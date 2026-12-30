-- Run by hand on a restored Console database, before the Console starts: README, Upgrade, "Going back by hand"
-- (spec console/authority, rule 7). No script runs it.
--
-- A restored database serves authority documents with the version of the backup, lower than the one a Ravi daemon may
-- already hold from the version that was going back, and a daemon refuses a lower version unless the epoch is higher
-- (spec cloud/authority, rule 3). So every document gets an epoch above both its own and __EPOCH_FLOOR__, which the README
-- sets to the highest of: the highest epoch and the column default of the database being left (what it may have served),
-- the epoch upgrade.sh recorded before the upgrade, and the current Unix time in minutes. The signed copies are dropped,
-- so the next read signs again with the new epoch instead of handing out the old JWS. A document created later gets an
-- epoch above the floor too: the column default is raised with it, as a plain number (__EPOCH_DEFAULT__, the floor plus
-- one), so the next way back can read it.
--
-- __EPOCH_FLOOR__ and __EPOCH_DEFAULT__ are replaced by whole numbers before this runs; it is never run with them in it.
-- Without the table there is nothing to keep above what a daemon holds: it stops, and the README stops before the Console
-- starts.
DO $$
BEGIN
  IF to_regclass('public.authority_documents') IS NULL THEN
    RAISE EXCEPTION 'authority_documents does not exist in the restored database';
  END IF;
  UPDATE authority_documents
     SET epoch = GREATEST(epoch + 1, __EPOCH_FLOOR__ + 1),
         signed_jws = NULL,
         signed_version = NULL,
         signed_kid = NULL,
         signed_expires_at = NULL,
         updated_at = now();
  ALTER TABLE authority_documents ALTER COLUMN epoch SET DEFAULT __EPOCH_DEFAULT__;
END
$$;
