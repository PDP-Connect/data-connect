"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redirect } from "next/navigation";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import {
  approveOwnerBootstrapFlow,
  exchangeOwnerBootstrapToken,
  introspectOwnerBootstrapToken,
  setOwnerBootstrapFlowError,
  startOwnerBootstrapFlow,
} from "../../lib/operator-bootstrap.ts";
import { getAsInternalUrl, referenceFetch, withOwnerSessionCookie } from "../../lib/owner-token.ts";
import { revokeOwnerClientToken, updateOwnerClientName } from "../../lib/ref-client.ts";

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
 * RFC 7592 client deletion. Cascade-revokes the bound bearer on the AS side.
 * The dashboard never holds the bearer string in process memory after issuance,
 * so the only thing to clean up here is the AS state.
 */
export async function revokeOwnerTokenAction(formData: FormData) {
  await requireDashboardAccess("/server-checks/access-for-scripts-and-tools");
  const clientId = asString(formData.get("client_id"));
  if (!clientId) {
    redirect("/server-checks/access-for-scripts-and-tools?error=client_id+required");
  }
  let target = "/server-checks/access-for-scripts-and-tools?notice=revoked";
  try {
    const url = `${getAsInternalUrl()}/oauth/register/${encodeURIComponent(clientId)}`;
    const res = await referenceFetch(
      url,
      await withOwnerSessionCookie({
        cache: "no-store",
        method: "DELETE",
      })
    );
    if (res.status !== 204 && res.status !== 404) {
      target = `/server-checks/access-for-scripts-and-tools?error=${encodeURIComponent(`revoke failed (${res.status})`)}`;
    }
  } catch (err) {
    target = `/server-checks/access-for-scripts-and-tools?error=${encodeURIComponent(errorMessage(err))}`;
  }
  redirect(target);
}
