-- Copyright The PDP-Connect Contributors
-- SPDX-License-Identifier: Apache-2.0
--
-- Run this before you start a version of the server from before the statement triggers on "records", and with no
-- server running:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/restore-row-save-triggers.sql
--
-- It gives "records" the row triggers of that version, in one transaction. The saved counts of records stay, because
-- both kinds of trigger count the same changes and the lock lets no write in between. The older server then finds
-- exactly what it installs and changes nothing. Without this script the older server repairs the triggers itself: its
-- counts are right too, but it throws the saved ones away and counts every source again in the background.
--
-- The next start of the newer version puts the statement triggers back, also without a new count.

BEGIN;
SET LOCAL lock_timeout = '30s';
LOCK TABLE records IN ACCESS EXCLUSIVE MODE;

DROP TRIGGER IF EXISTS pdpp_record_live_counts_insert ON records;
DROP TRIGGER IF EXISTS pdpp_record_live_counts_update ON records;
DROP TRIGGER IF EXISTS pdpp_record_live_counts_delete ON records;
DROP TRIGGER IF EXISTS pdpp_source_revision_records_insert ON records;
DROP TRIGGER IF EXISTS pdpp_source_revision_records_update ON records;
DROP TRIGGER IF EXISTS pdpp_source_revision_records_delete ON records;
DROP TRIGGER IF EXISTS pdpp_source_revision_records_truncate ON records;
DROP FUNCTION IF EXISTS pdpp_touch_connector_summary_records();

-- The bodies below are the older version's, to the letter: it compares them.
CREATE OR REPLACE FUNCTION pdpp_record_live_count_row() RETURNS TRIGGER LANGUAGE plpgsql
AS $function$
    BEGIN
      IF TG_OP = 'UPDATE'
         AND OLD.deleted IS NOT DISTINCT FROM NEW.deleted
         AND OLD.connector_instance_id IS NOT DISTINCT FROM NEW.connector_instance_id
         AND OLD.stream IS NOT DISTINCT FROM NEW.stream THEN
        RETURN NULL;
      END IF;
      IF TG_OP <> 'INSERT' AND NOT OLD.deleted THEN
        PERFORM pdpp_record_live_count_apply(OLD.connector_instance_id, OLD.stream, -1);
      END IF;
      IF TG_OP <> 'DELETE' AND NOT NEW.deleted THEN
        PERFORM pdpp_record_live_count_apply(NEW.connector_instance_id, NEW.stream, 1);
      END IF;
      RETURN NULL;
    END;
    $function$;

CREATE OR REPLACE FUNCTION pdpp_touch_connector_summary_source_row() RETURNS TRIGGER LANGUAGE plpgsql
AS $function$
      DECLARE
        new_id TEXT;
        old_id TEXT;
        new_record_id BIGINT;
        old_record_id BIGINT;
        new_row JSONB;
        old_row JSONB;
      BEGIN
        IF TG_OP <> 'DELETE' THEN
          new_row := to_jsonb(NEW);
          new_id := NULLIF(new_row->>'connector_instance_id', '');
          IF TG_TABLE_NAME = 'spine_events' THEN
            new_id := COALESCE(
              new_id,
              NULLIF(new_row->'data_json'->>'connector_instance_id', ''),
              NULLIF(new_row->'data_json'->>'connection_id', '')
            );
          END IF;
          IF TG_TABLE_NAME = 'records' THEN
            new_record_id := NULLIF(new_row->>'id', '')::bigint;
          END IF;
        END IF;
        IF TG_OP <> 'INSERT' THEN
          old_row := to_jsonb(OLD);
          old_id := NULLIF(old_row->>'connector_instance_id', '');
          IF TG_TABLE_NAME = 'spine_events' THEN
            old_id := COALESCE(
              old_id,
              NULLIF(old_row->'data_json'->>'connector_instance_id', ''),
              NULLIF(old_row->'data_json'->>'connection_id', '')
            );
          END IF;
          IF TG_TABLE_NAME = 'records' THEN
            old_record_id := NULLIF(old_row->>'id', '')::bigint;
          END IF;
        END IF;
        IF new_id IS NOT NULL THEN
          PERFORM pdpp_advance_connector_summary_source_revision(new_id);
        END IF;
        IF old_id IS NOT NULL AND old_id IS DISTINCT FROM new_id THEN
          PERFORM pdpp_advance_connector_summary_source_revision(old_id);
        END IF;
        -- A chunk receipt proves only its id prefix. A records append above
        -- the boundary may advance the broad source_revision but leaves that
        -- prefix intact; a mutation at or below it must delete the receipt in
        -- this same writer transaction so the next page restarts from zero.
        IF TG_TABLE_NAME = 'records' THEN
          IF new_id IS NOT NULL AND new_record_id IS NOT NULL THEN
            DELETE FROM connector_summary_evidence_repair_chunk
             WHERE connector_instance_id = new_id
               AND new_record_id <= resume_after_id;
          END IF;
          IF old_id IS NOT NULL AND old_record_id IS NOT NULL THEN
            DELETE FROM connector_summary_evidence_repair_chunk
             WHERE connector_instance_id = old_id
               AND old_record_id <= resume_after_id;
          END IF;
        END IF;
        IF TG_OP = 'DELETE' THEN
          RETURN OLD;
        END IF;
        RETURN NEW;
      END;
      $function$;

DROP TRIGGER IF EXISTS pdpp_record_live_counts ON records;
CREATE TRIGGER pdpp_record_live_counts
  AFTER INSERT OR DELETE OR UPDATE OF deleted, connector_instance_id, stream ON records
  FOR EACH ROW EXECUTE FUNCTION pdpp_record_live_count_row();

DROP TRIGGER IF EXISTS pdpp_source_revision_records ON records;
CREATE TRIGGER pdpp_source_revision_records
  AFTER INSERT OR UPDATE OR DELETE ON records
  FOR EACH ROW EXECUTE FUNCTION pdpp_touch_connector_summary_source_row();

COMMIT;
