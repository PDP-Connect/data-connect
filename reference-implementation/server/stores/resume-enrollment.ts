// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { CollectionScope, DeviceScopeRequest } from "@pdpp/reference-contract/evidence";
import { exec, getOne, referenceQueries, writeTransaction } from "../../lib/db.ts";
import { withConnectorInstanceControlPlaneWrite } from "../connector-instance-write-coordinator.ts";
import {
  assertConnectorLifecycleAvailable, connectorLifecycleDataDir, withConnectorLifecycleLock, withConnectorLifecycleLockSync,
} from "../connector-lifecycle-lock.ts";
import { assertPostgresConnectionOwnerMayWrite, assertSqliteConnectionOwnerMayWrite } from "../connector-instance-admission.ts";
import { getDb } from "../db.ts";
import { resolveEnrollmentScope } from "../enrollment-scope-narrowing.ts";
import { assertActiveEnrollmentTarget, EnrollmentTargetInactiveError } from "../enrollment-target.ts";
import { buildStoredCollectionScope, COLLECTION_SCOPE_STATE_KEY, readStoredCollectionScope } from "../local-collection-scope.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { withPostgresTransaction } from "../postgres-storage.ts";
import { assertNotRecoveredFragment } from "../recovered-fragment.ts";
import { isSameLogicalBindingUnderLegacyKey } from "./connector-instance-store.ts";
import { createPostgresConnectorStateStore, createSqliteConnectorStateStore, StateWriteNotClaimedError } from "./connector-state-store.ts";
import { createPostgresDeviceExporterStore, createSqliteDeviceExporterStore, lockPostgresEnrollmentCode } from "./device-exporter-store.ts";

type Device = { deviceId: string; sourceInstanceId: string };
type Source = {
  owner_subject_id: string;
  connector_id: string;
  source_binding_key: string;
  source_kind: string;
  display_name: string;
  source_binding_json: unknown;
  status: string;
};

export interface ResumeEnrollment {
  person: PersonScope;
  connectorInstanceId: string;
  connectorId: string;
  sourceBindingKey: string;
  sourceKind: string;
  localBindingId: string;
  displayName: string;
  rename: string | null;
  candidateDeviceId: string;
  candidateSourceInstanceId: string;
  collectorProtocolVersion: string | null;
  credentialId: string;
  tokenHash: string;
  enrollmentCodeId: string;
  codeScope: CollectionScope | null;
  deviceScope: DeviceScopeRequest;
  createdAt: string;
  now: string;
  fault: ((point: string) => void | Promise<void>) | null;
}

export class EnrollmentScopeError extends Error {}

function checkSource(input: ResumeEnrollment, source: Source | null | undefined): asserts source is Source {
  if (!source || source.connector_id !== input.connectorId || source.source_kind !== input.sourceKind) {
    throw new EnrollmentTargetInactiveError();
  }
  if (source.source_binding_key !== input.sourceBindingKey && !isSameLogicalBindingUnderLegacyKey(
    source, { connectorId: input.connectorId, ownerSubjectId: input.person.personId, sourceKind: input.sourceKind }, input.localBindingId
  )) throw new EnrollmentTargetInactiveError();
  assertActiveEnrollmentTarget(source.status);
  assertNotRecoveredFragment(input.connectorInstanceId, "any", source.source_binding_json);
}

const scopeRead = { allowedStreams: [COLLECTION_SCOPE_STATE_KEY] };

function scopeChange(input: ResumeEnrollment, previous: Readonly<Record<string, unknown>>) {
  if (!input.codeScope && input.deviceScope.kind === "unspecified" && Object.hasOwn(previous, COLLECTION_SCOPE_STATE_KEY)) {
    return null;
  }
  const result = resolveEnrollmentScope({
    device: input.deviceScope,
    now: input.createdAt,
    serverDeclared: input.codeScope ?? readStoredCollectionScope(previous).scope,
  });
  if (!result.accepted) throw new EnrollmentScopeError(result.reason);
  return { [COLLECTION_SCOPE_STATE_KEY]: buildStoredCollectionScope(result.effective, input.now) };
}

function records(input: ResumeEnrollment, device: Device, displayName: string) {
  const { now, connectorId, connectorInstanceId, sourceKind, localBindingId, credentialId, tokenHash } = input;
  return {
    patch: JSON.stringify({ device_id: device.deviceId, source_instance_id: device.sourceInstanceId, kind: sourceKind, local_binding_name: localBindingId }),
    link: { ...device, connectorId, connectorInstanceId, sourceKind, localBindingId, displayName, createdAt: now, updatedAt: now },
    credential: { credentialId, tokenHash, deviceId: device.deviceId, createdAt: now, rotatedAt: now },
  };
}

// PostgreSQL locks the pending code, source and device in that order, as on first pairing.
// Check the locked source's status and limit before writing the device,
// name and binding, source link, credential, limit and code claim in that order. Any failure rolls back
// the entire repair. SQLite holds BEGIN IMMEDIATE throughout, so no callback here can yield.
export function resumeSqliteEnrollment(input: ResumeEnrollment): Device {
  const { connectorId, connectorInstanceId, now, person } = input;
  const ownerSubjectId = requirePersonScope(person).personId;
  const dir = connectorLifecycleDataDir();
  const step = (point: string) => {
    if (input.fault?.(point)) throw new Error("A SQLite enrollment fault hook must be synchronous");
  };
  return withConnectorLifecycleLockSync(dir, connectorId, () => {
    assertConnectorLifecycleAvailable(dir, connectorId);
    return writeTransaction(() => {
      const source = getOne<Source & { source_binding_json: string }>(referenceQueries.connectorInstancesGetByIdForOwner, [connectorInstanceId, ownerSubjectId]);
      checkSource(input, source);
      const displayName = input.rename ?? source.display_name;
      assertSqliteConnectionOwnerMayWrite(getDb(), connectorInstanceId);
      const target = { connectorId, connectorInstanceId, person };
      const state = createSqliteConnectorStateStore("sync");
      const change = scopeChange(input, state.getStateSync(target, scopeRead).state);
      const devices = createSqliteDeviceExporterStore();
      const device = devices.resolveOrCreateEnrollmentDevice({ ...input, ownerSubjectId });
      step("after_device");
      const { patch, link, credential } = records(input, device, displayName);
      if (source.source_binding_key !== input.sourceBindingKey) {
        exec(referenceQueries.connectorInstancesMigrateLegacyBindingKey, [
          input.rename, source.status, input.sourceBindingKey, source.source_binding_json, now, null, connectorInstanceId,
        ]);
      } else if (input.rename) {
        exec(referenceQueries.connectorInstancesUpdateDisplayName, [displayName, now, connectorInstanceId, ownerSubjectId]);
      }
      exec(referenceQueries.connectorInstancesUpdateSourceBindingPatch, [now, patch, connectorInstanceId]);
      step("after_binding");
      devices.upsertSourceInstance(link);
      step("after_identity_before_consume");
      devices.rotateDeviceCredential(credential);
      step("after_rotation_before_consume");
      if (change) state.putStateSync(target, change);
      step("after_scope");
      if (!devices.enrollmentCodeClaim(input.enrollmentCodeId, device.deviceId, now).sqlite()) throw new StateWriteNotClaimedError();
      step("after_consume");
      return device;
    });
  });
}

export async function resumePostgresEnrollment(input: ResumeEnrollment): Promise<Device> {
  const { connectorId, connectorInstanceId, person, now, fault } = input;
  const ownerSubjectId = requirePersonScope(person).personId;
  const dir = connectorLifecycleDataDir();
  return withConnectorLifecycleLock(dir, connectorId, async () => {
    assertConnectorLifecycleAvailable(dir, connectorId);
    return withConnectorInstanceControlPlaneWrite(connectorInstanceId, () => withPostgresTransaction(async (client) => {
      await assertPostgresConnectionOwnerMayWrite(client, connectorInstanceId);
      if (!(await lockPostgresEnrollmentCode(client, person, input.enrollmentCodeId))) {
        throw new StateWriteNotClaimedError();
      }
      const { rows: [source] } = await client.query<Source>(
        `SELECT owner_subject_id, connector_id, source_binding_key, source_kind, display_name, source_binding_json, status
           FROM connector_instances WHERE connector_instance_id = $1 AND owner_subject_id = $2 FOR UPDATE`,
        [connectorInstanceId, ownerSubjectId]
      );
      checkSource(input, source);
      const displayName = input.rename ?? source.display_name;
      const target = { connectorId, connectorInstanceId, person };
      const state = createPostgresConnectorStateStore(client);
      const change = scopeChange(input, (await state.getState(target, scopeRead)).state);
      const devices = createPostgresDeviceExporterStore(client);
      const device = await devices.resolveOrCreateEnrollmentDevice({ ...input, ownerSubjectId });
      await fault?.("after_device");
      const { patch, link, credential } = records(input, device, displayName);
      await client.query(
        `UPDATE connector_instances SET display_name = $1, updated_at = $2, source_binding_key = $6,
           source_binding_json = COALESCE(source_binding_json, '{}'::jsonb) || $3::jsonb
           WHERE connector_instance_id = $4 AND owner_subject_id = $5`,
        [displayName, now, patch, connectorInstanceId, ownerSubjectId, input.sourceBindingKey]
      );
      await fault?.("after_binding");
      await devices.upsertSourceInstance(link);
      await fault?.("after_identity_before_consume");
      await devices.rotateDeviceCredential(credential);
      await fault?.("after_rotation_before_consume");
      if (change) await state.putState(target, change);
      await fault?.("after_scope");
      if (!(await devices.enrollmentCodeClaim(input.enrollmentCodeId, device.deviceId, now).postgres(client))) {
        throw new StateWriteNotClaimedError();
      }
      await fault?.("after_consume");
      return device;
    }, { lockConnectorInstanceId: connectorInstanceId }));
  });
}
