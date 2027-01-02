// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isArchivedSource, isRevokedSource, isSetupFailedSource } from "@pdpp/display";
import { fileUploadCopy } from "../connect/static-secret/[connectorId]/file-upload-copy.ts";
import { extraReason } from "./credential-setup-kind.ts";
import { getConnectionSetupStatus, getConnectionUploadSummary, getStaticSecretSetupIfAny, listConnectorSummaries, type RefConnectorSummary } from "./ref-client.ts";

/** The source as the list has it, or undefined when it cannot be read. */
export async function findFolderSource(connectionId: string): Promise<RefConnectorSummary | undefined> {
  const list = await listConnectorSummaries({ connectionRouteId: connectionId }).catch(() => null);
  return list?.data.find((source) => source.connection_id === connectionId);
}

/**
 * Whether a source's own page links to its folder step. The one rule for the page that shows the link and for the pages
 * that send a person to it. An empty source is one not made yet; an unread one (undefined) gets no promise.
 */
export function pageLinksFolder(
  capture: { required?: unknown; sign_in?: unknown } | null | undefined,
  source: Partial<RefConnectorSummary> | undefined
): boolean {
  if (!source || capture?.required !== false || capture.sign_in !== false) return false;
  if (source.source_binding_kind === "provider_auth_account" || source.revoked_at) return false;
  const known = source as RefConnectorSummary;
  return !(isArchivedSource(known) || isRevokedSource(known) || isSetupFailedSource(known));
}

/**
 * The optional extra a source can save, and whether it has one. Only a capture the connector marks as not required can
 * be one, so no other source pays for these reads. A read that fails leaves the page as it was without them.
 */
export async function loadOptionalExtra(
  manifest: object | null | undefined,
  connectorId: string,
  connectionId: string,
  source: Partial<RefConnectorSummary> | undefined
) {
  const setup = (manifest as { setup?: { credential_capture?: { required?: unknown } } } | null | undefined)?.setup;
  // A source signed in at the service keeps that sign-in where an extra would go, so it is offered none.
  if (setup?.credential_capture?.required !== false || source?.source_binding_kind === "provider_auth_account") return null;
  const read = await getStaticSecretSetupIfAny(connectorId).catch(() => null);
  const capture = read?.credential_capture;
  if (capture?.sign_in !== false) return null;
  const [status, uploaded] = await Promise.all([
    getConnectionSetupStatus(connectionId).catch(() => null),
    read?.file_upload ? getConnectionUploadSummary(connectionId).catch(() => null) : null,
  ]);
  const upload = read?.file_upload;
  const folderMethod = upload?.folder_selection ? upload.acquisition_methods.find((method) => method.posture === "secondary") : undefined;
  const folder = upload?.folder_selection && pageLinksFolder({ required: setup.credential_capture.required, sign_in: capture.sign_in }, source) && (uploaded?.canAddFolder || uploaded?.folderNext || uploaded?.unfinishedFolder)
    ? {
      label: folderMethod?.label.replace(/^\d+\.\s+/u, "") || fileUploadCopy.folderLabel,
      unfinished: uploaded.unfinishedFolder ?? null,
      ...(uploaded.folderNext && { next: true }),
    }
    : undefined;
  const reason = extraReason(read?.file_upload?.description ?? capture.description);
  return {
    label: capture.label,
    ...(reason && { reason }),
    saved: uploaded?.saved === true || status?.credential.present === true ? true : status?.credential.present === false && (!upload || uploaded?.saved === false) ? false : null,
    ...(folder && { folder }),
    ...(uploaded?.currentFile && { currentFile: uploaded.currentFile }),
    ...(uploaded?.unfinishedFile && { unfinishedFile: uploaded.unfinishedFile }),
  };
}
