"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redirect, unstable_rethrow } from "next/navigation";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import {
  approveOwnerBootstrapFlow,
  exchangeOwnerBootstrapToken,
  introspectOwnerBootstrapToken,
  setOwnerBootstrapFlowError,
  startOwnerBootstrapFlow,
} from "../../lib/operator-bootstrap.ts";
import { listOwnerIssuedClients, revokeOwnerClientToken, updateOwnerClientName } from "../../lib/ref-client.ts";

const DEFAULT_SUBJECT_ID = process.env.PDPP_OWNER_SUBJECT_ID || "owner_local";

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function flowHref(flowId: string): string {
  return `/server-checks/access-for-scripts-and-tools?flow=${encodeURIComponent(flowId)}`;
}

function errorHref(message: string): string {
  return `/server-checks/access-for-scripts-and-tools?error=${encodeURIComponent(message)}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected operator action failure";
}

/**
 * Operator-shaped composite action: start → approve → exchange → introspect in
 * one click, landing the user on a flow page with the issued token visible
 * once. The inspector shows the completed steps and the introspection result.
 */
export async function issueOwnerTokenAction(formData: FormData) {
  await requireDashboardAccess("/server-checks/access-for-scripts-and-tools");
  // The form deliberately doesn't expose client_id — per-token DCR registers a
  // fresh public client for every credential. The Name is operator-supplied
  // dashboard metadata; subject is fixed by the operator's session.
  const name = asString(formData.get("name"));
  const subjectId = DEFAULT_SUBJECT_ID;
  if (!name) {
    redirect(errorHref("Token name is required"));
  }
  let target: string;
  try {
    const flow = await startOwnerBootstrapFlow(undefined, name);
    try {
      await approveOwnerBootstrapFlow(flow.flowId, subjectId);
      await exchangeOwnerBootstrapToken(flow.flowId);
      // The page shows the token once and then drops it from the flow store,
      // so check it here, while the server still holds it.
      await introspectOwnerBootstrapToken(flow.flowId);
    } catch (err) {
      await setOwnerBootstrapFlowError(flow.flowId, errorMessage(err));
    }
    target = flowHref(flow.flowId);
  } catch (err) {
    target = errorHref(errorMessage(err));
  }
  redirect(target);
}

/**
 * RFC 7592 client-name update. Renames the owner-facing credential label in
 * place; the AS bumps `updated_at`, so the overview and this page reflect the
 * new label on the next render. Scope and bearer material are untouched.
 */
export async function renameOwnerTokenAction(formData: FormData) {
  await requireDashboardAccess("/server-checks/access-for-scripts-and-tools");
  const clientId = asString(formData.get("client_id"));
  const clientName = asString(formData.get("client_name"));
  if (!clientId) {
    redirect("/server-checks/access-for-scripts-and-tools?error=client_id+required");
  }
  if (!clientName) {
    redirect(errorHref("A credential name is required"));
  }
  let target = "/server-checks/access-for-scripts-and-tools?notice=renamed";
  try {
    await updateOwnerClientName(clientId, clientName);
  } catch (err) {
    target = errorHref(errorMessage(err));
  }
  redirect(target);
}

/**
 * Per-token revoke. Revokes exactly one bearer of a client (addressed by its
 * non-bearer public id) without deleting the client or its other tokens. Used
 * by the per-client token drilldown when `active_token_count > 1`.
 */
export async function revokeOwnerClientTokenAction(formData: FormData) {
  await requireDashboardAccess("/server-checks/access-for-scripts-and-tools");
  const clientId = asString(formData.get("client_id"));
  const tokenIdPublic = asString(formData.get("token_id_public"));
  if (!(clientId && tokenIdPublic)) {
    redirect("/server-checks/access-for-scripts-and-tools?error=token+revoke+requires+client+and+token");
  }
  let target = "/server-checks/access-for-scripts-and-tools?notice=token_revoked";
  try {
    await revokeOwnerClientToken(clientId, tokenIdPublic);
  } catch (err) {
    target = errorHref(errorMessage(err));
  }
  redirect(target);
}

/**
 * Result-returning form of the per-token revoke above, for bulk removal:
 * the caller removes keys one by one (registered keys through here,
 * unregistered keys through the bearer revoke) and needs to know which
 * individual key failed instead of being redirected away mid-list.
 */
export async function revokeOwnerClientTokenResultAction(
  clientId: string,
  tokenIdPublic: string,
): Promise<{ ok: boolean; message?: string }> {
  await requireDashboardAccess("/server-checks/access-for-scripts-and-tools");
  if (!(clientId && tokenIdPublic)) {
    return { ok: false, message: "Token revoke requires client and token." };
  }
  try {
    await revokeOwnerClientToken(clientId, tokenIdPublic);
    return { ok: true };
  } catch (err) {
    unstable_rethrow(err);
    return { ok: false, message: errorMessage(err) };
  }
}

/** End the client’s live full access without ending any of its approvals. */
export async function revokeOwnerTokenAction(formData: FormData) {
  await requireDashboardAccess("/server-checks/access-for-scripts-and-tools");
  const clientId = asString(formData.get("client_id"));
  if (!clientId) {
    redirect("/server-checks/access-for-scripts-and-tools?error=client_id+required");
  }
  let target = "/server-checks/access-for-scripts-and-tools?notice=revoked";
  try {
    const inventory = await listOwnerIssuedClients();
    const client = inventory.data.find((candidate) => candidate.client_id === clientId);
    const tokens = client?.full_access_tokens;
    if (!tokens?.length) throw new Error("Couldn’t find full access for this credential.");
    const results = await Promise.allSettled(tokens.map((token) => revokeOwnerClientToken(clientId, token.id)));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  } catch (err) {
    unstable_rethrow(err);
    target = `/server-checks/access-for-scripts-and-tools?error=${encodeURIComponent(errorMessage(err))}`;
  }
  redirect(target);
}
