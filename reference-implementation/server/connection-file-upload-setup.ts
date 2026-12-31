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
  if (!upload.importDirEnvVar || !directoryField || directoryFields.length !== 1) return null;

  const bindings = manifest.runtime_requirements?.bindings;
  const declarations = normalizeBindingDeclarations(bindings ?? undefined);
  const inputs = declarations.filter((binding) => binding.kind === "filesystem")
    .map(({ declaration }) => normalizeFilesystemInputs(declaration as Parameters<typeof normalizeFilesystemInputs>[0]))
    .filter((list) => list !== undefined);
  // Collection Profile §3.3.5: “A runtime that finds `import_dir_env_var` and no `inputs`
  // SHOULD treat the variable as one `dir` input with `access: "read"`.”
  const folderSelection = inputs.length === 0 || inputs.some((list) => list.some((input) => {
    const slot = input as { access?: unknown; env_var?: unknown; kind?: unknown };
    return slot.kind === "dir" && slot.access === "read" && slot.env_var === upload.importDirEnvVar;
  }));
  return { ...upload, directoryField, capture, folderSelection,
    browserBinding: bindings ? declarations.some(({ kind }) => kind === "browser") : null };
}
