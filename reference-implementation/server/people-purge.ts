// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { lockPersonAccessExclusive } from "./access-keys.ts";
import { isPostgresStorageBackend } from "./postgres-storage.ts";
import { inOneTransaction, recordPersonTokens } from "./stores/grant-lifecycle-operation.ts";
import { realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createPeopleStore,
  PERSON_REMOVAL_RETENTION_SECONDS,
  sqlAll,
  withSqlitePeopleFence,
} from "./stores/people-store.ts";

interface OwnedConnection {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly ownerSubjectId: string;
}

/** Called by the existing maintenance sweep. A failed purge is retried on its next tick. */
export async function purgeExpiredPeople({
  deleteConnection,
  importBaseDir,
  now,
}: {
  readonly deleteConnection: (connection: OwnedConnection) => Promise<void>;
  readonly importBaseDir: string;
  readonly now: number;
}): Promise<void> {
  const cutoff = now - PERSON_REMOVAL_RETENTION_SECONDS;
  const expired = await sqlAll<{ subject_id: string }>(
    `SELECT subject_id FROM people WHERE removed_at <= ? AND purged_at IS NULL
     ORDER BY removed_at, subject_id`,
    [cutoff]
  );
  const failures: unknown[] = [];
  for (const { subject_id: subject } of expired) {
    try {
      const checkReady = "SELECT 1 FROM people WHERE subject_id = ? AND removed_at <= ? AND purged_at IS NULL";
      const ready = isPostgresStorageBackend()
        ? await createPeopleStore().withPeopleWriteFence(["people"], async (tx) => Boolean((await tx.query(checkReady, [subject, cutoff]))[0]))
        : await withSqlitePeopleFence((tx) => Boolean(tx.query(checkReady, [subject, cutoff])[0]));
      if (!ready) continue;
      // While the tokens are still there: an app that asks about a deletion request only later is known by them.
      await inOneTransaction(() => recordPersonTokens(subject));
      // The deadline closes the bring-back route before any deletion is
      // attempted. Fragments go before their canonical connection; the
      // normal connection deletion refuses to orphan a fragment.
      const connections = await sqlAll<{ connector_id: string; connector_instance_id: string }>(
        `SELECT c.connector_id, c.connector_instance_id
           FROM connector_instances c
           LEFT JOIN connector_instance_groups g ON g.connector_instance_id = c.connector_instance_id
          WHERE c.owner_subject_id = ?
          ORDER BY (g.connector_instance_id IS NULL), c.connector_instance_id`,
        [subject]
      );
      for (const connection of connections) {
        await deleteConnection({
          connectorId: connection.connector_id,
          connectorInstanceId: connection.connector_instance_id,
          ownerSubjectId: subject,
        });
      }
      await purgePersonUploads(subject, importBaseDir);
      await finishPurge(subject, cutoff, now);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "could not purge one or more expired people");
}

function isWithin(directory: string, path: string): boolean {
  const fromRoot = relative(directory, path);
  return fromRoot !== "" && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

async function unlinkUpload(importBaseDir: string, file: string): Promise<void> {
  if (!isWithin(resolve(importBaseDir), resolve(file))) {
    throw new Error("manual upload path is outside the import directory");
  }
  try {
    const root = await realpath(importBaseDir);
    const parent = await realpath(dirname(file));
    if (!isWithin(root, join(parent, basename(file)))) {
      throw new Error("manual upload path resolves outside the import directory");
    }
    await unlink(join(parent, basename(file)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function purgePersonUploads(subject: string, importBaseDir: string): Promise<void> {
  const artifacts = await sqlAll<{ final_path: string | null; staging_path: string }>(
    "SELECT staging_path, final_path FROM manual_upload_artifacts WHERE owner_subject_id = ?",
    [subject]
  );
  for (const artifact of artifacts) {
    // Keep the path receipts until all file removals succeeded. Missing files
    // are expected on retry, and when an upload was moved out of staging.
    await unlinkUpload(importBaseDir, artifact.staging_path);
    if (artifact.final_path) await unlinkUpload(importBaseDir, artifact.final_path);
  }
}

function purgeOperations(subject: string, now: number): Array<[string, readonly unknown[]]> {
  const operations: Array<[string, readonly unknown[]]> = [];
  const record = (sql: string, params: readonly unknown[]) => { operations.push([sql, params]); };
    const subscriptions = "SELECT subscription_id FROM client_event_subscriptions WHERE subject_id = ?";
    record(
      `DELETE FROM client_event_attempts WHERE queue_id IN
       (SELECT queue_id FROM client_event_queue WHERE subscription_id IN (${subscriptions}))`,
      [subject]
    );
    record(`DELETE FROM client_event_queue WHERE subscription_id IN (${subscriptions})`, [subject]);
    record("DELETE FROM client_event_subscriptions WHERE subject_id = ?", [subject]);
    record("DELETE FROM device_enrollment_codes WHERE owner_subject_id = ?", [subject]);
    record("DELETE FROM device_exporters WHERE owner_subject_id = ?", [subject]);
    record("DELETE FROM web_push_subscriptions WHERE owner_subject_id = ?", [subject]);
    record("DELETE FROM owner_sessions WHERE subject_id = ?", [subject]);
    record("DELETE FROM consent_challenges WHERE owner_subject_id = ?", [subject]);
    record("DELETE FROM pending_consents WHERE subject_id = ?", [subject]);
    record("DELETE FROM owner_device_auth WHERE subject_id = ?", [subject]);
    record("DELETE FROM oauth_refresh_tokens WHERE subject_id = ?", [subject]);
    record("DELETE FROM tokens WHERE subject_id = ?", [subject]);
    record("DELETE FROM grant_packages WHERE subject_id = ?", [subject]);
    record("DELETE FROM grants WHERE subject_id = ?", [subject]);
    record("DELETE FROM pairwise_identity_handles WHERE subject_id = ?", [subject]);
    record("DELETE FROM manual_upload_artifacts WHERE owner_subject_id = ?", [subject]);
    record("DELETE FROM record_rejection_quota WHERE owner_subject_id = ?", [subject]);
    const formerConnections = "SELECT connector_instance_id FROM connector_instance_tombstones WHERE owner_subject_id = ?";
    record(`DELETE FROM run_history WHERE connector_instance_id IN (${formerConnections})`, [subject]);
    record(`DELETE FROM spine_events WHERE subject_id = ? OR connector_instance_id IN (${formerConnections})`, [subject, subject]);
    record("DELETE FROM connector_instance_tombstones WHERE owner_subject_id = ?", [subject]);
    record("DELETE FROM people_oidc_identities WHERE person_id IN (SELECT person_id FROM people WHERE subject_id = ?)", [subject]);
    // What the service sent about them goes with the link; "not let back in" stays, so the rule still keeps them out.
    record("DELETE FROM people_oidc_last_groups WHERE person_id IN (SELECT person_id FROM people WHERE subject_id = ?)", [subject]);
    record("DELETE FROM people_oidc_rule_joins WHERE person_id IN (SELECT person_id FROM people WHERE subject_id = ?)", [subject]);
    // Only the links made for this person. A link they made as an admin is the Activity history of the person it
    // was for, who is still here; the people row stays as a tombstone below, so that row's helper_id stays valid.
    record(
      "DELETE FROM people_sign_in_help_links WHERE person_id IN (SELECT person_id FROM people WHERE subject_id = ?)",
      [subject]
    );
    record(
      `UPDATE people_oidc_config SET tested_person_id = NULL, tested_oidc_subject = NULL,
         tested_session_id_hash = NULL, tested_until = NULL, tested_name = NULL, tested_contact = NULL,
         tested_groups_json = NULL
       WHERE tested_person_id IN (SELECT person_id FROM people WHERE subject_id = ?)`,
      [subject]
    );
    // Keep only the inactive identity as a tombstone. For the original admin,
    // this also preserves the link to the install's adoption record.
    record(
      `UPDATE people SET name = '', sign_in_name = NULL, verifier_json = NULL, recovery_code_hash = NULL,
                         sign_in_help_on = 0, sign_in_help_notice_link_id = NULL, sign_in_help_device_hash = NULL, sign_in_help_origin = NULL,
                         last_signed_in_at = NULL, is_admin = 0, purged_at = ?
       WHERE subject_id = ?`,
      [now, subject]
    );
  return operations;
}

const PURGE_READY = `SELECT 1 FROM people WHERE subject_id = ? AND removed_at <= ? AND purged_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM connector_instances WHERE owner_subject_id = people.subject_id)`;

async function finishPurge(subject: string, cutoff: number, now: number): Promise<void> {
  if (!isPostgresStorageBackend()) {
    await withSqlitePeopleFence((tx) => {
      if (!tx.query(PURGE_READY, [subject, cutoff])[0]) return;
      for (const [sql, params] of purgeOperations(subject, now)) tx.exec(sql, params);
    });
    return;
  }
  await createPeopleStore().withPeopleWriteFence(["people_oidc_config", "people", "people_oidc_identities"], async (tx) => {
    if (!(await tx.query(PURGE_READY, [subject, cutoff]))[0]) return;
    await lockPersonAccessExclusive((sql, params) => tx.query(sql, params), subject);
    for (const [sql, params] of purgeOperations(subject, now)) await tx.exec(sql, params);
  });
}
