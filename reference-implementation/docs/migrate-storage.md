# SQLite to PostgreSQL storage migration: limited development tool

**This version cannot move a DataConnect server in use from SQLite to PostgreSQL.**
The migration script moves only 52 durable tables, a logical migration subset.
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
For the binary-content invariant and developer implementation details, see
`docs/reference/binary-content-invariant-design-brief.md`.
