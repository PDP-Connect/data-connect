"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import {
  createCimdClientDocument,
  deleteCimdClientDocument,
  type EndAccessInput,
  type EndAccessResult,
  RefRequestError,
  reviewCimdClientDocumentRemoval,
} from "../lib/ref-client.ts";

const CONNECT_PATH = "/connect-an-app";

function asString(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim() : "";
}

function href(params: Record<string, string>): string {
  const query = new URLSearchParams(params);
  return `${CONNECT_PATH}?${query.toString()}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unexpected operator action failure";
}

export async function createCimdClientIdentityAction(formData: FormData) {
  await requireDashboardAccess(CONNECT_PATH);
  const clientName = asString(formData.get("client_name")) || "Custom MCP client";
  const redirectUri = asString(formData.get("redirect_uri"));
  if (!redirectUri) {
    redirect(href({ error: "Redirect URI is required" }));
  }
  let target: string;
  try {
    const doc = await createCimdClientDocument({
      clientName,
      redirectUris: [redirectUri],
    });
    revalidatePath(CONNECT_PATH);
    target = href({ client_identity: doc.document_id, notice: "client_identity_created" });
  } catch (err) {
    target = href({ error: errorMessage(err) });
  }
  redirect(target);
}

export async function reviewCimdRemovalAction(documentId: string) {
  await requireDashboardAccess(CONNECT_PATH);
  return await reviewCimdClientDocumentRemoval(documentId);
}

/** The commit of the remove-identity question. `client_id` carries the document id the question was asked about. */
export async function removeCimdIdentityAction(input: EndAccessInput): Promise<EndAccessResult> {
  await requireDashboardAccess(CONNECT_PATH);
  if (input.action !== "disconnect_client") {
    throw new Error("Removing an identity ends all of its access");
  }
  try {
    await deleteCimdClientDocument(input.client_id, input.dispositions);
  } catch (err) {
    // A permission approved while the person was deciding: the question is read again.
    if (err instanceof RefRequestError && err.status === 409 && err.bodyText.includes("access_changed")) {
      return { complete: false, grants: [] };
    }
    throw err;
  }
  revalidatePath(CONNECT_PATH);
  revalidatePath("/apps");
  return { complete: true, grants: [] };
}
