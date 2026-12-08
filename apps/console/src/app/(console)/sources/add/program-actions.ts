"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { pdppEnrolledCollectorRunCommand, pdppLocalCollectorSetupCommand } from "@/lib/pdpp-cli-command.ts";
import { addressReach } from "../../connect/remote-access.ts";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { loadLocalCollectorTemplates } from "../../lib/load-local-collector-support.ts";
import { resolveLocalCollectorEnrollmentKey } from "../../lib/local-collector-support.ts";
import { getReferencePublicOrigin } from "../../lib/owner-token.ts";
import { createDeviceEnrollmentCode, listConnectorSummaries, listDeviceExporterSourceInstances } from "../../lib/ref-client.ts";
import { sourceHasSynced } from "../../lib/schedule-words.ts";
import { forwardReachability } from "../../settings/reachability-forward.ts";
import { hasCurrentRouteProof, routeHeadline, type RouteDisplayInput } from "../../settings/route-display.ts";
import { canonicalConnectorKey } from "pdpp-reference-implementation/connection-setup-plan";

const ENROLLMENT_LIFETIME_MINUTES = 15;

export type ProgramCommandResult =
  | { command: string; displayCommand: string; expiresInMinutes: number; issuedAt: string; kind: "waiting"; reach: "this-computer" | "private-network" | "public" }
  | { kind: "local-only" | "remote-required" }
  | { kind: "failed"; message: string };

export type ProgramProgress =
  | { kind: "not-enrolled" }
  | { kind: "checked-in"; command: string }
  | { kind: "synced"; connectionId: string };

/** Mints a short-lived code and returns the one command to run on the computer that has the data. */
export async function createProgramCommandAction(connectorKey: string, allowLocal = false): Promise<ProgramCommandResult> {
  await requireDashboardAccess("/data-sources/add");
  try {
    const browserOrigin = await getReferencePublicOrigin();
    const browserReach = addressReach(browserOrigin).kind;
    const remoteOrigin = browserReach === "this-computer" && !allowLocal ? await publishedCollectorOrigin() : null;
    const baseUrl = remoteOrigin ?? browserOrigin;
    const reach = addressReach(baseUrl).kind;
    const local = reach === "this-computer";
    if (reach === "unusable") return { kind: "remote-required" };
    if (local && !allowLocal) return { kind: "local-only" };
    const templates = await loadLocalCollectorTemplates();
    const enrollmentKey = templates ? resolveLocalCollectorEnrollmentKey(templates, connectorKey) : null;
    if (!enrollmentKey) return { kind: "failed", message: "The server does not list this program for enrollment." };
    const issuedAt = new Date().toISOString();
    const code = await createDeviceEnrollmentCode({
      connector_id: enrollmentKey,
      expires_in_seconds: ENROLLMENT_LIFETIME_MINUTES * 60,
      local_binding_name: "this-computer",
    });
    const setup = { baseUrl: new URL(baseUrl).origin, connectorId: enrollmentKey };
    return {
      command: pdppLocalCollectorSetupCommand({ ...setup, code: code.enrollment_code }),
      displayCommand: pdppLocalCollectorSetupCommand({ ...setup, code: "••••••" }),
      expiresInMinutes: ENROLLMENT_LIFETIME_MINUTES,
      issuedAt,
      kind: "waiting",
      reach,
    };
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

/** The same currently verified address Remote access can offer to the owner. */
async function publishedCollectorOrigin(): Promise<string | null> {
  if (process.env.PDPP_MANAGED_DESKTOP_HOST !== "1") return null;
  const { result } = await forwardReachability("/state");
  if (!result.ok) return null;
  const state = result.data as { routes?: (RouteDisplayInput & { origin: string | null; published: string | null })[] };
  for (const route of state.routes ?? []) {
    if (!route.origin || !hasCurrentRouteProof(route) || route.cleanup.state === "confirmed" ||
        routeHeadline(route, null, false) !== "On") continue;
    const kind = addressReach(route.origin).kind;
    if (kind === "public" || kind === "private-network") return route.origin;
  }
  return null;
}

/** Look up the enrolled binding, then read the same source summary as Home and Data sources. */
export async function readProgramProgressAction(connectorKey: string, since: string): Promise<ProgramProgress> {
  await requireDashboardAccess("/data-sources/add");
  const wanted = canonicalConnectorKey(connectorKey);
  const sinceMs = Date.parse(since);
  const { data } = await listDeviceExporterSourceInstances();
  const instance = data.find(
    (candidate) => canonicalConnectorKey(candidate.connector_id) === wanted && Date.parse(candidate.created_at) >= sinceMs
  );
  if (!instance?.connector_instance_id) return { kind: "not-enrolled" };
  const connectionId = instance.connector_instance_id;
  const { data: connections } = await listConnectorSummaries({ connectionRouteId: connectionId });
  const source = connections.find((candidate) => candidate.connection_id === connectionId);
  return source && sourceHasSynced(source)
    ? { kind: "synced", connectionId }
    : { kind: "checked-in", command: pdppEnrolledCollectorRunCommand(instance.source_instance_id) };
}
