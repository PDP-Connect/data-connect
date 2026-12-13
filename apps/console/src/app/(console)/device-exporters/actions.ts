"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { unstable_rethrow } from "next/navigation";
import { revalidatePath } from "next/cache";
import { loadLocalCollectorTemplates, requireDeviceSources } from "../lib/load-local-collector-support.ts";
import { resolveLocalCollectorEnrollmentKey } from "../lib/local-collector-support.ts";
import { createDeviceEnrollmentCode, type DeviceEnrollmentCode, revokeDeviceExporter } from "../lib/ref-client.ts";

type EnrollmentActionState =
  | { ok: false; message: string }
  | { code: DeviceEnrollmentCode; deviceLabel: string | null; ok: true }
  | { ok: null };

export async function createEnrollmentCodeAction(
  _previous: EnrollmentActionState,
  formData: FormData
): Promise<EnrollmentActionState> {
  await requireDeviceSources();
  const connectorId = String(formData.get("connector_id") ?? "").trim();
  const localBindingName = String(formData.get("local_binding_name") ?? "").trim();
  const displayName = String(formData.get("display_name") ?? "").trim();
  const expiresRaw = String(formData.get("expires_in_seconds") ?? "").trim();

  if (!(connectorId && localBindingName)) {
    return { message: "Connector id and local binding name are required.", ok: false };
  }
  const templates = await loadLocalCollectorTemplates();
  if (!templates) {
    return { message: "Could not read the connector catalog from the server. Try again.", ok: false };
  }
  const enrollmentKey = resolveLocalCollectorEnrollmentKey(templates, connectorId);
  if (!enrollmentKey) {
    return {
      message:
        "This setup form only creates packaged local collector enrollments. Browser-based sources will use the dashboard browser setup flow when it ships.",
      ok: false,
    };
  }

  const expiresInSeconds = expiresRaw ? Number(expiresRaw) : undefined;
  if (expiresInSeconds !== undefined && !Number.isInteger(expiresInSeconds)) {
    return { message: "Expiration must be a whole number of seconds.", ok: false };
  }

  try {
    const code = await createDeviceEnrollmentCode({
      connector_id: enrollmentKey,
      display_name: displayName || undefined,
      expires_in_seconds: expiresInSeconds,
      local_binding_name: localBindingName,
    });
    revalidatePath("/device-exporters");
    return { code, deviceLabel: displayName || null, ok: true };
  } catch (err) {
    return { message: err instanceof Error ? err.message : String(err), ok: false };
  }
}

export async function revokeDeviceExporterAction(formData: FormData): Promise<void> {
  const deviceId = String(formData.get("device_id") ?? "").trim();
  if (!deviceId || formData.get("confirm_revoke") !== "yes") {
    return;
  }
  await requireDeviceSources();
  await revokeDeviceExporter(deviceId);
  revalidatePath("/device-exporters");
}


export async function revokeUnusedDeviceExportersAction(deviceIds: string[]): Promise<string[]> {
  await requireDeviceSources();
  const failed: string[] = [];
  for (const deviceId of new Set(deviceIds)) {
    try {
      // One revoke per device, through the server's unused-only precondition.
      await revokeDeviceExporter(deviceId, true);
    } catch (error) {
      unstable_rethrow(error);
      failed.push(deviceId);
    }
  }
  revalidatePath("/device-exporters");
  return failed;
}
