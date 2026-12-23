// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Changes to DataConnect's stored state, made while the server is stopped, except the child-write, evidence-write, record-store and history-store faults
// (adapter contract sections 4.12 and 6.4). The
// launcher's `fault` verb runs this; the suite never learns a file name or the schema, and nothing here runs in the product.
//
//   node state-fault.mjs <name> DATA_DIR [argument]                    history-loss, database-copy, database-restore,
//                                                                      store-binding-absent, history-devices,
//                                                                      child-write-arm, child-write-observe,
//                                                                      evidence-write-arm, evidence-write-release,
//                                                                      record-store-fault, record-store-repair,
//                                                                      history-store-fault, history-store-repair
//   node state-fault.mjs --offers <name>                               ends 0 when the name is one of these, 3 when not
//   node state-fault.mjs --change <change> DATA_DIR GRANT [SELECTOR]   one change of one stored grant; prints {before, after}
//
// Exit 0 done, 3 not offered, 1 failed. DataConnect keeps grants, tokens, history and records in one SQLite file. It keeps
// no version of that file, so a fault that damages one is not offered. It keeps a digest of each grant and refuses a grant that
// no longer matches. A change that stands for tampering or damage keeps the old digest, so that check answers it. A change
// that stands for a grant written that way (every `floor-*`, `declaration-revision`, `grant-major`) clears the
// digest, as for a grant written before the server kept one (`fillSqliteGrantDigests`, server/db.ts): the reader under
// test is then the one that answers.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DATABASE = "pdpp.sqlite";
const FILES = [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`];
// Children before parents: the reports and credential links name a row of the history.
const HISTORY = ["pdpp_lifecycle_retained_reports", "pdpp_lifecycle_credential_grants", "pdpp_lifecycle_credentials", "pdpp_lifecycle_grants"];
const UNGRANTED_FIELD = "fixture_field_the_grant_does_not_list";
const UNKNOWN_KIND = "https://fixture.invalid/unrecognized-kind";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function inDatabase(dataDir, work) {
  const db = new DatabaseSync(join(dataDir, DATABASE));
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function storedText(db, grantId) {
  const row = db.prepare("SELECT grant_json FROM grants WHERE grant_id = ?").get(grantId);
  if (!row) throw new Error("the store holds no such grant");
  return row.grant_json;
}
const storedGrant = (db, grantId) => JSON.parse(storedText(db, grantId));

/** Rewrites one stored grant and returns `read` of it before and after, both from the store. */
function changeGrant(db, grantId, edit, read, changed) {
  const document = storedGrant(db, grantId);
  const before = read(document);
  db.prepare("UPDATE grants SET grant_json = ? WHERE grant_id = ?").run(JSON.stringify(edit(document)), grantId);
  const after = read(storedGrant(db, grantId));
  if (!changed(after)) throw new Error("the stored grant did not read back as changed");
  return { after, before };
}

function changeFloor(db, grantId, selector, floorOf, changed) {
  const affected = (stream) => selector === undefined || stream.name === selector;
  const edit = (document) => ({
    ...document,
    streams: document.streams.map((stream) => {
      if (!affected(stream)) return stream;
      const { required_fields: floor = [], ...rest } = stream;
      const next = floorOf(floor, stream.fields ?? []);
      return next === undefined ? rest : { ...rest, required_fields: next };
    }),
  });
  return changeGrant(db, grantId, edit, (document) => document.streams, (streams) => {
    const touched = streams.filter(affected);
    return touched.length > 0 && touched.every((stream) => changed(stream.required_fields));
  });
}

/** The grant then reads as one stored before this server recorded a check value, not as one changed afterwards. */
const unrecorded = (db, grantId) => db.prepare("UPDATE grants SET grant_digest = NULL WHERE grant_id = ?").run(grantId);
const asWritten = (db, grantId, result) => {
  unrecorded(db, grantId);
  return result;
};
/** A stored floor of another shape, written as if the grant had always been stored so: the reader has to notice the shape. */
const writtenFloor = (db, grantId, ...change) => asWritten(db, grantId, changeFloor(db, grantId, ...change));

const without = (key) => (document) => Object.fromEntries(Object.entries(document).filter(([name]) => name !== key));
const removeBinding = (db, grantId) =>
  changeGrant(db, grantId, without("client"), (document) => document.client ?? null, (client) => client === null);

/** The access tokens of a grant, or the one a `token:<sha256>` argument names. */
function tokensOf(db, name) {
  if (name.startsWith("token:")) {
    const digest = name.slice("token:".length);
    const ids = db.prepare("SELECT token_id FROM tokens").all().map((row) => row.token_id);
    // The server stores "tki_" and the digest of a token; an older one stored the token.
    return ids.filter((id) => id === `tki_${digest}` || id === digest || sha256(id) === digest);
  }
  return db.prepare("SELECT token_id FROM tokens WHERE grant_id = ? ORDER BY created_at, token_id").all(name).map((row) => row.token_id);
}

function changeTokens(db, name, column, value) {
  const ids = tokensOf(db, name);
  if (ids.length === 0) throw new Error("the store holds no access token of that name");
  const read = () => ids.map((id) => db.prepare(`SELECT ${column} AS value FROM tokens WHERE token_id = ?`).get(id).value);
  const before = read();
  if (value !== undefined) {
    for (const id of ids) db.prepare(`UPDATE tokens SET ${column} = ? WHERE token_id = ?`).run(value, id);
  }
  return { after: read(), before };
}

const unchanged = (reading) => ({ after: reading, before: reading });

function reading(db, grantId) {
  const text = storedText(db, grantId);
  return {
    scope: JSON.parse(text).streams.flatMap(({ fields = [], name }) => fields.map((field) => `${name}:${field}`)),
    sha256: sha256(text),
  };
}

const isList = (value) => Array.isArray(value);

const CHANGES = {
  "binding-absent": removeBinding,
  "declaration-revision": (db, grantId, version = "9000.1.0") =>
    asWritten(
      db,
      grantId,
      changeGrant(
        db,
        grantId,
        (document) => ({ ...document, source_declaration: { ...document.source_declaration, version } }),
        (document) => document.source_declaration,
        (declaration) => declaration.version === version
      )
    ),
  "family-link": (db, grantId) => changeTokens(db, grantId, "refresh_family_id", undefined),
  "family-unlinked": (db, grantId) => changeTokens(db, grantId, "refresh_family_id", null),
  "floor-absent": (db, grantId, stream) => writtenFloor(db, grantId, stream, () => undefined, (floor) => floor === undefined),
  "floor-duplicate": (db, grantId, stream) =>
    writtenFloor(db, grantId, stream, (floor, fields) => [...floor, floor[0] ?? fields[0] ?? "id", ...(floor.length ? [] : [fields[0] ?? "id"])],
      (floor) => isList(floor) && new Set(floor).size < floor.length),
  "floor-emptied": (db, grantId, stream) => writtenFloor(db, grantId, stream, () => [], (floor) => isList(floor) && floor.length === 0),
  "floor-non-string": (db, grantId, stream) =>
    writtenFloor(db, grantId, stream, (floor) => [...floor, 1], (floor) => isList(floor) && floor.includes(1)),
  "floor-not-array": (db, grantId, stream) =>
    writtenFloor(db, grantId, stream, (floor) => floor[0] ?? "id", (floor) => typeof floor === "string"),
  "floor-not-granted": (db, grantId, stream) =>
    writtenFloor(db, grantId, stream, (floor) => [...floor, UNGRANTED_FIELD], (floor) => isList(floor) && floor.includes(UNGRANTED_FIELD)),
  "grant-major": (db, grantId, version = "9000.1.0") =>
    asWritten(
      db,
      grantId,
      changeGrant(db, grantId, (document) => ({ ...document, version }), (document) => document.version, (after) => after === version)
    ),
  "grant-read": (db, grantId) => unchanged(reading(db, grantId)),
  "grant-shape": (db, grantId) => {
    const { client, streams, version } = storedGrant(db, grantId);
    return unchanged({
      bound: client !== undefined && client !== null,
      floor: isList(streams) && streams.length > 0 && streams.every((stream) => isList(stream.required_fields)),
      version: typeof version === "string" ? version : null,
    });
  },
  "grant-widen": (db, grantId, list = "") => {
    const fields = list.split(",").filter(Boolean);
    if (fields.length === 0) throw new Error("grant-widen needs the wider field list");
    const widened = (document) => ({ ...document, streams: document.streams.map((stream) => ({ ...stream, fields })) });
    const before = reading(db, grantId);
    changeGrant(db, grantId, widened, (document) => document, () => true);
    return { after: reading(db, grantId), before };
  },
  "kind-case": (db, name) => changeTokens(db, name, "token_kind", "Client"),
  "kind-unknown": (db, name) => changeTokens(db, name, "token_kind", UNKNOWN_KIND),
};

function copyFiles(from, to) {
  for (const file of FILES) {
    rmSync(join(to, file), { force: true });
    if (existsSync(join(from, file))) copyFileSync(join(from, file), join(to, file));
  }
}

function copyFolder(dataDir, id) {
  if (!/^[A-Za-z0-9-]+$/u.test(id ?? "")) throw new Error("a copy needs a plain name");
  return join(`${dataDir}.copies`, id);
}

/**
 * The server runs while these act, so they add and drop a trigger and change no row. The trigger refuses to end the
 * grant that would be the n-th one ended from now on.
 */
const CHILD_WRITE = "conformance_child_write";

function whileServing(dataDir, work) {
  const db = new DatabaseSync(join(dataDir, DATABASE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return work(db);
  } finally {
    db.close();
  }
}

function armChildWrite(dataDir, text) {
  const n = Number(text);
  if (!(Number.isInteger(n) && n > 0)) throw new Error("child-write-arm needs the number of a write");
  whileServing(dataDir, (db) => {
    const { ended } = db.prepare("SELECT count(*) AS ended FROM grants WHERE status = 'revoked'").get();
    db.exec(`DROP TRIGGER IF EXISTS ${CHILD_WRITE};
      CREATE TRIGGER ${CHILD_WRITE} BEFORE UPDATE OF status ON grants
      WHEN NEW.status = 'revoked' AND OLD.status <> 'revoked' AND (SELECT count(*) FROM grants WHERE status = 'revoked') = ${ended + n - 1}
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  });
}

/**
 * The history row of a grant is what DataConnect answers a lifecycle question from, and it is written in the transaction
 * that ends the grant. While the trigger stands, no ending or deletion instruction can be written there.
 */
const EVIDENCE_WRITE = "conformance_evidence_write";

function armEvidenceWrite(dataDir) {
  whileServing(dataDir, (db) => {
    for (const act of ["INSERT", "UPDATE"]) {
      db.exec(`CREATE TRIGGER ${EVIDENCE_WRITE}_${act} BEFORE ${act} ON pdpp_lifecycle_grants
        BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    }
  });
}

/**
 * One table out of the server's reach, and back: the next read of it fails in the storage driver. The records table holds
 * the owner's records; the history table is what DataConnect answers a lifecycle question from.
 */
const RECORDS_AWAY = "conformance_records_away";
const HISTORY_TABLE = "pdpp_lifecycle_grants";
const HISTORY_AWAY = "conformance_history_away";
function renameTable(dataDir, from, to) {
  whileServing(dataDir, (db) => {
    // Safe to repeat: a table that already has the name it should get is left alone.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(from)) return;
    // Indexes, triggers and views keep naming the table as it was, so putting the table back leaves the schema as it was.
    db.exec("PRAGMA legacy_alter_table = ON");
    db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  });
}

function releaseEvidenceWrite(dataDir) {
  whileServing(dataDir, (db) => {
    for (const act of ["INSERT", "UPDATE"]) db.exec(`DROP TRIGGER IF EXISTS ${EVIDENCE_WRITE}_${act}`);
  });
}

/**
 * What the failed write left. DataConnect ends the grants of one action in one transaction, so none of them is ended. Which
 * write failed is read by ending the same grants in the same order in a transaction that is then undone. The case sends the
 * same request again with the trigger gone, and only that one goes through: the trigger is what stopped the first.
 */
function observeChildWrite(dataDir, text, instanceId) {
  const { grants } = JSON.parse(text);
  return whileServing(dataDir, (db) => {
    const statusOf = db.prepare("SELECT status FROM grants WHERE grant_id = ?");
    const kept = grants.filter((id) => statusOf.get(id)?.status === "revoked");
    let refused;
    if (kept.length === 0 && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(CHILD_WRITE)) {
      const end = db.prepare("UPDATE grants SET status = 'revoked' WHERE grant_id = ?");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const id of grants) {
          refused = id;
          end.run(id);
          refused = undefined;
        }
      } catch {
        // The refused write is the one this reads.
      } finally {
        db.exec("ROLLBACK");
      }
    }
    db.exec(`DROP TRIGGER IF EXISTS ${CHILD_WRITE}`);
    return refused === undefined ? undefined : { grantId: refused, instanceId, precedingGrantId: null, together: true };
  });
}

const FAULTS = {
  "child-write-arm": armChildWrite,
  "child-write-observe": observeChildWrite,
  "database-copy": (dataDir, id) => {
    mkdirSync(copyFolder(dataDir, id), { recursive: true });
    copyFiles(dataDir, copyFolder(dataDir, id));
  },
  "database-restore": (dataDir, id) => {
    if (!existsSync(join(copyFolder(dataDir, id), DATABASE))) throw new Error("no copy of that name");
    copyFiles(copyFolder(dataDir, id), dataDir);
  },
  "evidence-write-arm": armEvidenceWrite,
  "evidence-write-release": releaseEvidenceWrite,
  "history-devices": (dataDir) => {
    const path = join(dataDir, DATABASE);
    return { files: [{ device: statSync(path, { bigint: true }).dev.toString(), name: "database", read: `st_dev of ${path}` }] };
  },
  "history-store-fault": (dataDir) => renameTable(dataDir, HISTORY_TABLE, HISTORY_AWAY),
  "history-store-repair": (dataDir) => renameTable(dataDir, HISTORY_AWAY, HISTORY_TABLE),
  "history-loss": (dataDir) =>
    inDatabase(dataDir, (db) => {
      for (const table of HISTORY) db.exec(`DELETE FROM ${table}`);
    }),
  "record-store-fault": (dataDir) => renameTable(dataDir, "records", RECORDS_AWAY),
  "record-store-repair": (dataDir) => renameTable(dataDir, RECORDS_AWAY, "records"),
  "store-binding-absent": (dataDir, grantId) => {
    inDatabase(dataDir, (db) => removeBinding(db, grantId));
  },
};

const [name, ...rest] = process.argv.slice(2);
if (name === "--offers") process.exit(Object.hasOwn(FAULTS, rest[0] ?? "") ? 0 : 3);
const [table, fault, args] = name === "--change" ? [CHANGES, rest[0], rest.slice(1)] : [FAULTS, name, rest];
if (!Object.hasOwn(table, fault ?? "")) {
  process.stderr.write(`[state-fault] not offered: ${fault}\n`);
  process.exit(3);
}
try {
  const [dataDir, ...values] = args;
  const result = table === CHANGES ? inDatabase(dataDir, (db) => CHANGES[fault](db, ...values)) : FAULTS[fault](dataDir, ...values);
  if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`[state-fault] ${fault} failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
