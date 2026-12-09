// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getDb } from "../../server/db.ts";
import { postgresQuery } from "../../server/postgres-storage.ts";

export function installSqliteEnrollmentScopeWriteLog(): void {
  getDb().exec(`
    CREATE TABLE scope_write_log(connector_instance_id TEXT NOT NULL, state_json TEXT NOT NULL);
    CREATE TRIGGER scope_write_insert AFTER INSERT ON connector_state WHEN NEW.stream = '$collection_scope'
    BEGIN INSERT INTO scope_write_log VALUES(NEW.connector_instance_id, NEW.state_json); END;
    CREATE TRIGGER scope_write_update AFTER UPDATE ON connector_state WHEN NEW.stream = '$collection_scope'
    BEGIN INSERT INTO scope_write_log VALUES(NEW.connector_instance_id, NEW.state_json); END;
  `);
}

export async function installPostgresEnrollmentScopeWriteLog(): Promise<void> {
  await postgresQuery(`
    CREATE TABLE scope_write_log(connector_instance_id TEXT NOT NULL, state_json TEXT NOT NULL);
    CREATE FUNCTION log_scope_write() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      IF NEW.stream = '$collection_scope' THEN
        INSERT INTO scope_write_log VALUES(NEW.connector_instance_id, NEW.state_json::text);
      END IF;
      RETURN NEW;
    END $fn$;
    CREATE TRIGGER scope_write_log AFTER INSERT OR UPDATE ON connector_state
      FOR EACH ROW EXECUTE FUNCTION log_scope_write();
  `);
}
