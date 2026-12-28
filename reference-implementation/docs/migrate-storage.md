# SQLite to PostgreSQL storage migration: limited development tool

**This version cannot move a DataConnect server in use from SQLite to PostgreSQL.**
The migration script moves only 63 durable tables, a logical migration subset.
It does not move all the data and state that an installed server needs. Keep
using the existing SQLite database and keep its backup. Do not change the
server's storage backend on the strength of a successful migration command.

For an installed server, use the supported backup and restore procedure with
the same storage backend. The complete table inventory is maintained in
`server/backup-table-policy.ts`; it is not the migration script's table list.

## What happens to each table

`scripts/migrate-storage/table-treatment.ts` gives every table of the backup
list one treatment: `copied`, `converted`, `built again`, `not moved` or
`NOT YET`. One row in a `NOT YET` table stops the move before the first write,
and the message names the table. A table that is added to the backup list
without a line there fails a test and is treated as `NOT YET`.

Rows of these tables stay in the SQLite file and do not stop the move:

- `connector_lifecycle_locks`: a lock of a process that has ended; PostgreSQL locks without this table
- `connector_maintenance_cursor`: where a background pass stopped; the pass makes the row again and starts at the beginning
- `connector_summary_evidence`: a summary of the records and runs; the server makes a missing one after its start
- `connector_summary_evidence_repair_chunk`: a half-finished count; the count starts at the beginning without it
- `dataset_summary_projection`: a retired total that nothing reads or writes
- `dataset_summary_stream_projection`: a retired total that nothing reads or writes
- `explore_cursor_store`: page positions that last a day; a list that is open in Explore starts again
- `record_live_count_seeds`: says that a count was checked; the server checks each count again after its start
- `record_live_counts`: a count that the target's own trigger makes while the records arrive
- `retained_size_connection`: a measured size; the target stores JSON in another form, so it measures again
- `retained_size_epoch`: counts full measurements on one database; a missing row reads as none
- `retained_size_global`: a retired total that nothing reads or writes
- `retained_size_record_family`: sizes that no code writes any more
- `retained_size_stream`: a measured size; the target stores JSON in another form, so it measures again
- `retained_size_top_rows`: a ranking of the measured sizes; it is made with them
- `search_index_dirty`: work left on the source's search index; the target builds its index from the records

The search index stays too, with its row numbers (`semantic_search_rowid`): the
target builds it from the records.

The target's count of live records is compared with the records that were moved,
in the same transaction. A difference undoes the move.

These rules are for a new, empty target. `--allow-non-empty` skips the check of
the counts, and rows that the target already holds in the tables above stay.

Of `rs_opaque_cursors` only the sync positions (`changes_since`) are moved. A
page position names its place in another form in each database, so the reader
of a half-read list is told to start that list again.

Keep the data folder at the same path. Uploaded files are stored with their full
path, and a server that finds the folder elsewhere does not find them. A search
index that the owner had paused is not paused after the move.

## Tables without a rule

One row in any of these stops the move before the first write. The refusal and
`plan` print the same list.

- `access_token_aliases`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `agent_connect_attempts`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `as_issuance_cohort`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `as_issuance_cutover`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `cimd_client_documents`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `client_domain_verifications`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `client_event_attempts`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `client_event_queue`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `client_event_subscriptions`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `connector_accepted_declarations`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `connector_definition_app_settings`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `connector_instance_config_current`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `connector_instance_config_revisions`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `connector_instance_credentials`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `consent_challenges`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `consent_exchange_codes`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `controller_identity`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `grant_package_members`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `grant_packages`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `oauth_authorization_codes`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `oauth_refresh_tokens`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `owner_device_code_guesses`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_as_instance_authority`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_as_instance_authority_versions`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_identity_deployment`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_identity_handles`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_identity_issuer_migrations`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_identity_legacy_backfills`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_identity_root_keys`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pairwise_trusted_client_sectors`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pdpp_lifecycle_client_assertions`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pdpp_lifecycle_credential_grants`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pdpp_lifecycle_credentials`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pdpp_lifecycle_grants`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pdpp_lifecycle_recovery_codes`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `pdpp_lifecycle_retained_reports`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_invites`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_oidc_admission`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_oidc_config`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_oidc_identities`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_oidc_last_groups`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_oidc_not_let_back`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_oidc_rule_joins`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_oidc_turned_away`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `people_sign_in_help_links`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `presentation_screen_states`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `provider_app_config`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `provider_invalidation_proofs`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own
- `web_push_subscriptions`: no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own

## What the preflight does

Every command (`plan`, `diff`, `execute`, including `--dry-run`, and `verify`)
opens the SQLite source read-only and checks its table inventory before opening
or bootstrapping a PostgreSQL target. If a table outside the migration subset
and its known rebuildable indexes, actual SQLite shadow tables, or SQLite catalog tables contains rows, or
its row count cannot be established, the command exits with status 1. It reports
only table names and row counts (or an unknown count). Nothing was changed.
Keep the SQLite file; do not try to clear the reported tables to make it pass.
The storage migration ledger, which records the upgrades of the stored data that
are done, has its own rule in `scripts/migrate-storage/ledger-rule.ts`. A
receipt that says `blocked`, or that this version does not know, also stops the
move here.

A source on which this check succeeds is not proof of a complete or compatible
server migration. The old tool remains available for development fixtures and
controlled experiments with the limited subset, not for moving a server in use.
There is no option to override the preflight. `--allow-non-empty`, where used in
fixture experiments, is a separate target check and cannot override the source
check.

## Development command reference

Use `node scripts/migrate-storage/cli.ts --help` from
`reference-implementation` to see the command-line syntax. The only implemented
direction is SQLite source to PostgreSQL target. The script does not implement
PostgreSQL-to-SQLite or PostgreSQL-to-PostgreSQL moves.

- `plan` reports counts for the limited subset.
- `diff` compares the subset with the configured PostgreSQL schema.
- `execute` copies only the subset; `--dry-run` previews the copy. It can still
  bootstrap the target schema once the source preflight has passed. The whole
  copy is one transaction. Before it is saved, the command compares the number
  of rows and a checksum over every value of each row, in both databases, for
  every table it copied. A difference, an error or a forced stop undoes the
  whole copy, and the message names the table. After a forced stop, start the
  server on the SQLite file once and stop it again before you repeat the
  command: until then SQLite's side file looks like a server at work.
- `verify` compares subset counts and sample fingerprints. It can also bootstrap
  the target schema once the source preflight has passed.

Neither `diff` nor `verify` should be treated as a read-only command against a
live PostgreSQL server. Use disposable development targets only. A successful
`verify` covers the logical migration subset, not the whole server.

The authoritative migration lists are `TABLES`, `DERIVED_TABLES` and the shadow
catalog rules in `scripts/migrate-storage/schema.ts` and
`server/backup-table-policy.ts`. The preflight uses SQLite’s actual shadow table
classification, not just a similarity in table names. The derived search indexes are rebuilt by the
runtime instead of copied. That does not make all omitted application tables
rebuildable.

## Legacy binary text in development fixtures

The default `--jsonb-nul-policy strict` reports incompatible JSONB string
values. The optional `migrate-to-blobs` policy extracts legacy binary leaves
into content-addressed blobs and records bindings. It is not a remedy for
unmoved source tables and does not make a whole-server migration supported.
