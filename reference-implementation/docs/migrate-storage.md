# SQLite to PostgreSQL storage migration: limited development tool

**This version cannot move a DataConnect server in use from SQLite to PostgreSQL.**
The migration script moves only 30 durable tables, a logical migration subset.
It does not move all the data and state that an installed server needs. Keep
using the existing SQLite database and keep its backup. Do not change the
server's storage backend on the strength of a successful migration command.

For an installed server, use the supported backup and restore procedure with
the same storage backend. The complete table inventory is maintained in
`server/backup-table-policy.ts`; it is not the migration script's table list.

## What the preflight does

Every command (`plan`, `diff`, `execute`, including `--dry-run`, and `verify`)
opens the SQLite source read-only and checks its table inventory before opening
or bootstrapping a PostgreSQL target. If a table outside the migration subset
and its known rebuildable indexes, actual SQLite shadow tables, or SQLite catalog tables contains rows, or
its row count cannot be established, the command exits with status 1. It reports
only table names and row counts (or an unknown count). Nothing was changed.
Keep the SQLite file; do not try to clear the reported tables to make it pass.
In particular, the storage migration ledger is not a rebuildable index.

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
  bootstrap the target schema once the source preflight has passed.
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
