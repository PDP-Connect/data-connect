// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Child for test/record-derived-repair-sqlite-crash.test.ts. It runs one production derived-repair round
// (`runRecordDerivedRepairRound`) on the SQLite file in argv[2], for the connector in argv[3], at argv[4] rows a
// page. The parent seeds the file and the queue row, parks this child at a crash point, and SIGKILLs it there.
import { armCrashPoints } from "../../helpers/crash-harness.ts";

armCrashPoints();

const { initDb } = await import("../../../server/db.ts");
const { __setSqliteRecordDerivedRepairPageRowsForTest, runRecordDerivedRepairRound } = await import(
  "../../../server/record-derived-repair.ts"
);

const [dbPath, connectorId, pageRows] = process.argv.slice(2) as [string, string, string];
await initDb(dbPath);
__setSqliteRecordDerivedRepairPageRowsForTest(Number(pageRows));
const result = await runRecordDerivedRepairRound({ connectorId });
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
