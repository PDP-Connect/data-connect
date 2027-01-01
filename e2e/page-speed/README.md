# Page speed on a long history

Fills a throwaway PostgreSQL database with a million made-up records, starts the real server and the built console on it,
and times the owner's pages: Home, Data sources, one source's page, Explore and Messages. It also times the two answers
a program with full access asks for first, `/v1/streams` and `/v1/schema`. Run it before and after a
change that touches one of those reads. It is not part of any test suite.

## Run it

From the repository root, with dependencies installed. The console must be built first (`pnpm --dir apps/console build`).

1. Start PostgreSQL with plans logged. The port and the database name must pass the test-database guard
   (`reference-implementation/server/postgres-test-database-guard.ts`), so the fill can never reach a real server.

   ```sh
   docker run -d --name page-speed-pg --cpus 3 --memory 5g --shm-size 1g -p 127.0.0.1:55447:5432 \
     -v page-speed-pgdata:/var/lib/postgresql/data -e POSTGRES_PASSWORD=made-up pgvector/pgvector:pg16 postgres \
     -c shared_buffers=1GB -c max_wal_size=1GB -c shared_preload_libraries=auto_explain -c track_io_timing=on \
     -c auto_explain.log_min_duration=40 -c auto_explain.log_analyze=on -c auto_explain.log_buffers=on -c auto_explain.log_timing=off
   export DATABASE=pdpp_test_page_speed_00000001_1
   docker exec page-speed-pg createdb -U postgres "$DATABASE"
   export URL="postgresql://postgres:made-up@127.0.0.1:55447/$DATABASE"
   ```

2. Fill it: about two minutes and 4 GB for a million records. The guard refuses a database that already holds records,
   so filling again needs a new database (change the last number).

   ```sh
   node e2e/page-speed/fill.ts --database "$URL" --records 1000000
   ```

   That makes 16,500 syncs. Fill a second time with a long sync history and few records, because some reads get slow only
   there: `--records 100000 --runs 220000`. PostgreSQL drops some fast plans when a list outgrows its memory, so a read
   that is fast on a short history says nothing about a long one.

3. Measure: about ten minutes for five rounds.

   ```sh
   cd e2e && node --import tsx page-speed/measure.ts --database "$URL" --container page-speed-pg --out ~/page-speed.json
   ```

4. Remove both: `docker rm -f page-speed-pg` and `docker volume rm page-speed-pgdata`.

## Read the result

- A page's time ends when its own rows are visible, not its frame. An answer's time ends with its last byte. **Cold** is the first view after PostgreSQL, the
  server and the console all restarted. **Warm** is a later view with nothing else running on the server.
- The table compares each cold and warm median against the proposed limits in `limits.ts`: 3,000 ms cold and 1,000 ms warm. It says `ok` at or below the limit, and `over by N ms` above it. The list of over-limit timings includes the slowest logged statement, if any.
- Add `--check` to the measure command to give exit code 1 if any measured median is over. Without it, slow timings are reported without changing the exit code.
- Compare runs only at a similar load. The report prints the machine's load; on a busy machine every time grows.
- Under the table are the slowest statements that finished while each page was open. `--out` has their plans. The
  server's own background work can be among them.
- A fast statement can still grow with the history. In a plan, compare the rows and buffers read with the rows returned.

## How the data differs from a real server's

- `shape.ts` holds the spread: one very large mailbox, a second one, chat, coding agents and many small sources, several
  of them connected twice. Change it to look for what this spread hides.
- There are no search index rows, and search is not timed.
- Every record has one version and none was ever deleted, so tables and indexes are tighter than after years of use.
- The apps make all their reads when the first round starts, not over years.
- The connectors are registered but not installed, so nothing syncs while the pages are timed.

## SQLite, without the console or a browser

Build the workspace packages as for reference-server tests, then run from
`reference-implementation/`:

```sh
node --import tsx ../e2e/page-speed/fill-sqlite.ts --records 200000
node --import tsx ../e2e/page-speed/measure-sqlite.ts --records 200000
node --import tsx --test ../e2e/page-speed/fill-sqlite.test.ts
```

The fill prints the new temporary folder, counts, size-relevant row counts and
elapsed time. It accepts no database path. The measure command makes its own
fresh fixture and removes it when done; it starts the real reference server
on loopback, signs into its synthetic owner, and reads the nine page requests.
Test runs use 3,000 records. Each named read has its first request time and
the median of five following requests, counts of SQL executions, and the
three slowest distinct statements with their query plans (when still
available). The SQL counts cover all executions during that request window,
including background work. The server builds its search index after the first
start; the measuring starts when that is done (`restAfterMs`). The database has
no statistics from `ANALYZE`, as on a real server: with them, SQLite sorts
whole histories for one page of Explore. These are server response
times, not rendered page timings; no browser or connector is launched. Grants have no
synthetic grant history yet, so this read measures the empty-grant path.

For a separate diagnostic run, add `--trace --rounds 2` to the measure command.
The last round enables statement duration logging for the server connections.
The report adds `traces` for the first warm lap, with completed browser requests
and PostgreSQL statements that finished in each view. Use the default PostgreSQL
UTC log prefix. Logging changes the timings, so compare normal runs without this flag.

`sqlMs` adds PostgreSQL durations including parse and bind. `busyMs` counts
overlapping intervals only once. The rest of the view falls before, between
or after them (`beforeMs`, `gapsMs`, `afterMs`). These include network, server,
browser and test waits. PostgreSQL timestamps have millisecond precision and
can include background work. Use this only on the synthetic database.
