# Data migration scripts

Run the data migration engine (`@jetstream/data-migration-engine`) without the app, against real orgs. The app uses
the same engine, so anything proven here holds there.

Orgs are `sf` CLI aliases. Writes are refused for any alias that is not on the allow-list in `lib/orgs.mts`
(`ent1.full`, `ent1.partial`) and for any org that is not a sandbox.

```bash
# Create the test records in the source, and make sure the target has none
pnpm migration:seed tree --org ent1.full
pnpm migration:seed tree --org ent1.partial --wipe

# Migrate, then read everything back and compare
pnpm migration:run scripts/migration/recipes/account-tree.json --source ent1.full --target ent1.partial

# Kill the process right after the third write request, then resume the same run
pnpm migration:run scripts/migration/recipes/account-tree.json --source ent1.full --target ent1.partial --run demo --crash-after 3
pnpm migration:run scripts/migration/recipes/account-tree.json --source ent1.full --target ent1.partial --run demo

# Records whose response was lost are not guessed at: confirm the ones that were found, then write what waited for them
pnpm migration:run scripts/migration/recipes/account-tree.json --source ent1.full --target ent1.partial --run demo --stage settle
pnpm migration:run scripts/migration/recipes/account-tree.json --source ent1.full --target ent1.partial --run demo --stage retry

# One stage at a time: extract | preview | load | settle | retry | undo | verify
pnpm migration:run scripts/migration/recipes/account-tree-upsert.json --source ent1.full --target ent1.partial --run demo2 --stage undo

# 60,000 records through the Bulk API
pnpm migration:seed volume --org ent1.full --accounts 20000 --contacts 2
pnpm migration:run scripts/migration/recipes/volume.json --source ent1.full --target ent1.partial
```

A recipe that matches an object on earlier migrations only (`previousRun`) is refused when some of its records were not
migrated before, because they may exist in the target. Pass `--insert-not-migrated-before` to insert those.

Each run keeps its ledger and staged records under `tmp/migration-runs/<run id>/`. What the runs wrote is remembered in
`tmp/migration-runs/id-map.json`, like the app does: a recipe can match on it (`previousRun`), and the undo of a run
keeps records that a later run wrote. Delete the file to forget it, and do not start two runs at the same time. Every seeded record has a name
that starts with `JSMIG <fixture>`, which is how `--wipe` finds it.

## The complex fixture

A migration that uses most of what the tool handles. It needs custom objects, so the metadata is deployed first.
Run the deploys from `scripts/migration/metadata`:

```bash
sf project deploy start --source-dir both -o ent1.full
sf project deploy start --source-dir both -o ent1.partial
# A field and a queue that only the source has
sf project deploy start --source-dir source-only -o ent1.full
```

Then, from the repository root:

```bash
pnpm migration:seed complex --org ent1.full --role source
pnpm migration:seed complex --org ent1.partial --role target

# Back to the starting point: removes the records (and anything a migration created), then seeds again
pnpm migration:seed complex --org ent1.partial --role target
# Remove the records without seeding
pnpm migration:seed complex --org ent1.partial --wipe
```

Seeding creates six users in each org (they are kept by `--wipe`, since Salesforce users cannot be deleted) and
assigns everyone the `JSMIG_Test` permission set. Each user is found in the target a different way:

| Source user | In the target                                      | Expected result        |
| ----------- | -------------------------------------------------- | ---------------------- |
| jsmig.alice | Same username apart from the sandbox suffix        | Found by username      |
| jsmig.bob   | jsmig.robert, with the same federation Id          | Found by federation Id |
| jsmig.carol | jsmig.caroline, with the same email                | Found by email         |
| jsmig.dave  | Does not exist                                     | Not found              |
| jsmig.erin  | Same username, inactive                            | Found, inactive        |
| jsmig.frank | jsmig.frank.one and jsmig.frank.two share an email | Several found          |

Records in the source, all named `JSMIG complex …`: 8 accounts (a hierarchy), 24 contacts, 10 opportunities with
contact roles, 12 cases (a third owned by a queue only the source has), 12 `JSMIG_Project__c` (two record types, an
external Id, two that point at each other), 36 `JSMIG_Project_Task__c` (master-detail), 6 `JSMIG_Tag__c`, 20
`JSMIG_Project_Tag__c` (junction) and 10 tasks.

Already in the target: `JSMIG complex Account 0` with a different phone number, two accounts both named
`JSMIG complex Account 5`, tags 0 to 2, and projects `PRJ-000` and `PRJ-001` under a different name.
