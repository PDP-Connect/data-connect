// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface EnrollmentConnection {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly displayName: string;
  readonly ownerSubjectId: string;
  readonly sourceBinding?: unknown;
  readonly status: string;
}

// Read the stable `local_binding_name` out of a connection's stored
// source_binding. Only that field (with `kind`) determines which connection an
// enrollment resolves to — `device_id`/`source_instance_id` in the same object
// are per-enrollment and deliberately ignored here.
function connectionLocalBindingName(instance: EnrollmentConnection): string | null {
  const binding = instance.sourceBinding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return null;
  }
  const value = (binding as { local_binding_name?: unknown }).local_binding_name;
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Both routes look up the source with getForOwner so foreign and missing ids
 * have the same result. Only the binding name is stable across devices.
 * The code carries it to enrollment, where it reproduces the source identity.
 */
export function resolveOwnedEnrollmentTarget(instance: EnrollmentConnection | null):
  | { code: "not_found" | "invalid_request"; message: string; status: 404 | 409 }
  | { connectorId: string; displayName: string; localBindingId: string } {
  if (!instance) {
    return { code: "not_found", message: "Connection not found", status: 404 };
  }
  if (instance.status !== "active") {
    return {
      code: "invalid_request",
      message: "Connection is not active; reactivate it before enrolling a device",
      status: 409,
    };
  }
  const localBindingId = connectionLocalBindingName(instance);
  if (!localBindingId) {
    return { code: "invalid_request", message: "Connection has no local device binding to enroll against", status: 409 };
  }
  // The manifest remains authoritative for the source kind at enrollment.
  return { connectorId: instance.connectorId, displayName: instance.displayName, localBindingId };
}

/** Both the binding update and spending a pending code must see an active source. */
export class EnrollmentTargetInactiveError extends Error {
  constructor() {
    super("This source is no longer active. Check the source before pairing again.");
  }
}

export function assertActiveEnrollmentTarget(status: string | undefined): void {
  if (status !== "active") throw new EnrollmentTargetInactiveError();
}
