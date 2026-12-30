// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { normalizeBindingDeclarations } from "../runtime/binding-declarations.ts";
import { normalizeFilesystemInputs } from "../runtime/connector-binding-grammar.mjs";
import { type ConnectorManifestLike, isSignInCapture, readManualUploadMetadata, staticSecretCredentialCaptureFromManifest } from "./connection-setup-plan.ts";

/** An optional source file can fill one field in the existing capture bundle. */
export function staticSecretFileUploadFromManifest(manifest: ConnectorManifestLike | null | undefined) {
  if (manifest?.setup?.modality !== "static_secret" || !manifest.setup.manual_or_upload) return null;
  const capture = staticSecretCredentialCaptureFromManifest(manifest);
  if (!capture || isSignInCapture(capture)) return null;

  const upload = readManualUploadMetadata(manifest);
  const directoryFields = capture.fields.filter((field) =>
    field.type === "text" && field.env.some((alias) => alias === upload.importDirEnvVar)
  );
  const directoryField = directoryFields[0];
  if (!directoryField || directoryFields.length !== 1) return null;

  const folderSelection = normalizeBindingDeclarations(manifest.runtime_requirements?.bindings ?? undefined)
    .filter((binding) => binding.kind === "filesystem")
    .some(({ declaration }) => {
      const inputs = normalizeFilesystemInputs(declaration as Parameters<typeof normalizeFilesystemInputs>[0]);
      return inputs?.some((input) => {
        const slot = input as { access?: unknown; env_var?: unknown; kind?: unknown };
        return slot.kind === "dir" && slot.access === "read" && slot.env_var === upload.importDirEnvVar;
      });
    });
  return { ...upload, directoryField, capture, folderSelection };
}
