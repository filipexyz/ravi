-- Run by hand on a restored Console database, before the Console starts: README, Upgrade, "Going back by hand"
-- (spec console/authority, rule 7). No script runs it.
--
-- A restored database serves authority documents with the version of the backup, lower than the one a Ravi daemon may
-- already hold, and a daemon refuses a lower version unless the epoch is higher (spec cloud/authority, rule 3). So every
-- document gets an epoch above both its own and __EPOCH_FLOOR__, which the README sets to the highest of the epoch
-- upgrade.sh recorded before the upgrade and the current Unix time in minutes. The signed copies are dropped, so the next
-- read signs again with the new epoch instead of handing out the old JWS. A document created later gets an epoch above the
-- floor too: the column default is raised with it.
--
-- __EPOCH_FLOOR__ is replaced by a whole number before this runs; this file is never run with the placeholder in it.
DO $$
BEGIN
  IF to_regclass('public.authority_documents') IS NOT NULL THEN
    UPDATE authority_documents
       SET epoch = GREATEST(epoch + 1, __EPOCH_FLOOR__ + 1),
           signed_jws = NULL,
           signed_version = NULL,
           signed_kid = NULL,
           signed_expires_at = NULL,
           updated_at = now();
    -- A document the restored database does not hold yet (an installation whose daemon first asked after the backup)
    -- is created with this default, above the epoch that daemon may hold, instead of the schema's 1.
    ALTER TABLE authority_documents ALTER COLUMN epoch SET DEFAULT (__EPOCH_FLOOR__ + 1);
  END IF;
END
$$;
