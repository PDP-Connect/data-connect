"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { redirect } from "next/navigation";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { readDashboardOwnerAccountScope } from "../../lib/owner-account-scope.ts";
import {
  approveGrantRequestWorkspace,
  denyGrantRequestWorkspace,
  registerGrantRequestClient,
  setGrantRequestWorkspaceError,
  stageGrantRequest,
  updateGrantRequestWorkspaceDraft,
} from "../../lib/operator-grant-request.ts";

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function asSourceKind(value: FormDataEntryValue | null): "connector" | "provider_native" {
  return asString(value) === "provider_native" ? "provider_native" : "connector";
}

function asRetentionOnExpiry(value: FormDataEntryValue | null): "delete" | "anonymize" | "" {
  const action = asString(value);
  if (action === "" || action === "delete" || action === "anonymize") {
    return action;
  }
  throw new Error("Invalid retention on-expiry action");
}

function readDraft(formData: FormData) {
  return {
    accessMode: asString(formData.get("access_mode")),
    clientId: asString(formData.get("client_id")),
    clientName: asString(formData.get("client_name")),
    clientUri: asString(formData.get("client_uri")),
    connectionId: asString(formData.get("connection_id")),
    fields: asString(formData.get("fields")),
    purposeCode: asString(formData.get("purpose_code")),
    purposeDescription: asString(formData.get("purpose_description")),
    redirectUri: asString(formData.get("redirect_uri")),
    retention: asString(formData.get("retention")),
    retentionOnExpiry: asRetentionOnExpiry(formData.get("retention_on_expiry")),
    sourceId: asString(formData.get("source_id")),
    sourceKind: asSourceKind(formData.get("source_kind")),
    streamName: asString(formData.get("stream_name")),
    view: asString(formData.get("view")),
  };
}

function workspaceHref(workspaceId: string): string {
  return `/apps/request?workspace=${encodeURIComponent(workspaceId)}`;
}

function workspaceReturnTo(workspaceId: string | undefined): string {
  return workspaceId ? workspaceHref(workspaceId) : "/apps/request";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected grant-request action failure";
}

async function currentPersonScope(returnTo: string): Promise<string> {
  await requireDashboardAccess(returnTo);
  const account = await readDashboardOwnerAccountScope();
  if (!account?.preferencesScope.trim()) {
    throw new Error("The current person could not be verified for this workspace.");
  }
  return account.preferencesScope;
}

export async function saveGrantRequestDraftAction(formData: FormData) {
  const workspaceId = asString(formData.get("workspace_id")) || undefined;
  const personScope = await currentPersonScope(workspaceReturnTo(workspaceId));
  const workspace = updateGrantRequestWorkspaceDraft(personScope, workspaceId, readDraft(formData));
  redirect(workspaceHref(workspace.workspaceId));
}

export async function registerGrantRequestClientAction(formData: FormData) {
  const workspaceId = asString(formData.get("workspace_id")) || undefined;
  const personScope = await currentPersonScope(workspaceReturnTo(workspaceId));
  const draft = readDraft(formData);
  const workspace = updateGrantRequestWorkspaceDraft(personScope, workspaceId, draft);
  let target: string;
  try {
    const registered = await registerGrantRequestClient(personScope, workspace.workspaceId, draft);
    target = workspaceHref(registered.workspaceId);
  } catch (err) {
    setGrantRequestWorkspaceError(personScope, workspace.workspaceId, errorMessage(err));
    target = workspaceHref(workspace.workspaceId);
  }
  redirect(target);
}

export async function stageGrantRequestAction(formData: FormData) {
  const workspaceId = asString(formData.get("workspace_id")) || undefined;
  const personScope = await currentPersonScope(workspaceReturnTo(workspaceId));
  const draft = readDraft(formData);
  const workspace = updateGrantRequestWorkspaceDraft(personScope, workspaceId, draft);
  let target: string;
  try {
    const staged = await stageGrantRequest(personScope, workspace.workspaceId, draft);
    target = workspaceHref(staged.workspaceId);
  } catch (err) {
    setGrantRequestWorkspaceError(personScope, workspace.workspaceId, errorMessage(err));
    target = workspaceHref(workspace.workspaceId);
  }
  redirect(target);
}

export async function approveGrantRequestAction(formData: FormData) {
  const workspaceId = asString(formData.get("workspace_id"));
  const expectedRequestUri = asString(formData.get("expected_request_uri"));
  if (asString(formData.get("decision_confirmation")) !== "yes") {
    redirect(workspaceReturnTo(workspaceId));
  }
  const personScope = await currentPersonScope(workspaceReturnTo(workspaceId));
  try {
    await approveGrantRequestWorkspace(personScope, workspaceId, expectedRequestUri, formData.get("confirm_reviewed_decision") === "1", asString(formData.get("approval_review_revision")));
  } catch (err) {
    setGrantRequestWorkspaceError(personScope, workspaceId, errorMessage(err));
  }
  redirect(workspaceHref(workspaceId));
}

export async function denyGrantRequestAction(formData: FormData) {
  const workspaceId = asString(formData.get("workspace_id"));
  const expectedRequestUri = asString(formData.get("expected_request_uri"));
  if (asString(formData.get("decision_confirmation")) !== "yes") {
    redirect(workspaceReturnTo(workspaceId));
  }
  const personScope = await currentPersonScope(workspaceReturnTo(workspaceId));
  try {
    await denyGrantRequestWorkspace(personScope, workspaceId, expectedRequestUri);
  } catch (err) {
    setGrantRequestWorkspaceError(personScope, workspaceId, errorMessage(err));
  }
  redirect(workspaceHref(workspaceId));
}
