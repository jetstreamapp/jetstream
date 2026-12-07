BEGIN;
LOCK TABLE billing_account, team_billing_account IN SHARE ROW EXCLUSIVE MODE;

-- A row with both owners is a pre-existing dispute. Preserve both accounts and their
-- subscriptions for reconciliation; the API requires exactly one owner to authorize access.
CREATE TABLE stripe_customer_owner (
  "customerId" text PRIMARY KEY,
  "userId" uuid,
  "teamId" uuid
);
INSERT INTO stripe_customer_owner
SELECT coalesce(b."customerId", t."customerId"), b."userId", t."teamId"
FROM billing_account b FULL JOIN team_billing_account t USING ("customerId");

-- AFTER triggers run only for rows actually written, including ON CONFLICT and cascades.
-- The primary key serializes opposing inserts. Releasing an old row rolls back with
-- the statement if claiming its replacement fails.
CREATE FUNCTION sync_stripe_customer_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  personal boolean := TG_TABLE_NAME = 'billing_account';
  uid uuid;
  tid uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."customerId" = NEW."customerId" AND to_jsonb(OLD)->>TG_ARGV[0] = to_jsonb(NEW)->>TG_ARGV[0] THEN
      RETURN NULL;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(OLD."customerId", 193741));
    UPDATE stripe_customer_owner SET
      "userId" = CASE WHEN personal THEN NULL ELSE "userId" END,
      "teamId" = CASE WHEN personal THEN "teamId" ELSE NULL END
    WHERE "customerId" = OLD."customerId";
    DELETE FROM stripe_customer_owner WHERE "customerId" = OLD."customerId" AND "userId" IS NULL AND "teamId" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW."customerId", 193741));
    IF personal THEN uid := NEW."userId"; ELSE tid := NEW."teamId"; END IF;
    INSERT INTO stripe_customer_owner VALUES (NEW."customerId", uid, tid);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER sync_stripe_customer_owner AFTER INSERT OR DELETE OR UPDATE OF "userId", "customerId" ON billing_account
FOR EACH ROW EXECUTE FUNCTION sync_stripe_customer_owner('userId');
CREATE TRIGGER sync_stripe_customer_owner AFTER INSERT OR DELETE OR UPDATE OF "teamId", "customerId" ON team_billing_account
FOR EACH ROW EXECUTE FUNCTION sync_stripe_customer_owner('teamId');
COMMIT;
