// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { COLLECTION_PROFILE_URI } from "./source-declaration-legacy-collection.ts";

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return candidate;
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(candidate).sort()) {
      sorted[key] = candidate[key];
    }
    return sorted;
  });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function withoutRetiredField(manifest: Record<string, unknown>): Record<string, unknown> {
  const cleaned = { ...manifest };
  delete cleaned.legacy_source_ids;
  const declaration = cleaned.source_declaration;
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) {
    return cleaned;
  }
  const source = declaration as Record<string, unknown>;
  const extensions = source.extensions;
  if (!extensions || typeof extensions !== "object" || Array.isArray(extensions)) {
    return cleaned;
  }
  const extensionMap = extensions as Record<string, unknown>;
  const collection = extensionMap[COLLECTION_PROFILE_URI];
  if (!collection || typeof collection !== "object" || Array.isArray(collection)) {
    return cleaned;
  }
  const oldCollection = collection as Record<string, unknown>;
  if (!Object.hasOwn(oldCollection, "legacy_source_ids")) {
    return cleaned;
  }

  const nextCollection = { ...oldCollection };
  delete nextCollection.legacy_source_ids;
  const nextDeclaration: Record<string, unknown> = {
    ...source,
    extensions: { ...extensionMap, [COLLECTION_PROFILE_URI]: nextCollection },
  };
  const version = source.declaration_version;
  if (typeof version === "string" && version.startsWith("reference.legacy-connector-projection.v1:sha256:")) {
    const content = { ...nextDeclaration };
    delete content.declaration_version;
    const digest = createHash("sha256").update(stableJson(content)).digest("hex");
    nextDeclaration.declaration_version = `reference.legacy-connector-projection.v1:sha256:${digest}`;
  }
  return { ...cleaned, source_declaration: nextDeclaration };
}

export interface RewrittenActivation {
  readonly activationId: string;
  readonly canonicalManifestJson: string;
  readonly manifestRevision: string;
  readonly recordJson: string;
  readonly changed: boolean;
  readonly oldCanonicalManifestJson: string;
}

export function rewriteRetiredSourceFieldActivation(
  recordJson: string,
  canonicalManifestJson: string
): RewrittenActivation {
  const record = JSON.parse(recordJson) as Record<string, unknown>;
  const oldManifest = JSON.parse(canonicalManifestJson) as Record<string, unknown>;
  const manifest = withoutRetiredField(oldManifest);
  const recordManifest =
    record.manifest && typeof record.manifest === "object" && !Array.isArray(record.manifest)
      ? withoutRetiredField(record.manifest as Record<string, unknown>)
      : manifest;
  const nextRecord = { ...record, manifest: recordManifest };
  const nextCanonical = canonicalJson(manifest);
  const manifestRevision = `sha256:${createHash("sha256").update(nextCanonical).digest("hex")}`;
  const activationId = `sha256:${createHash("sha256")
    .update(
      canonicalJson({
        configDigest: record.configDigest,
        digest: record.digest,
        entrypointPath: record.entrypointPath,
        entrypointSha256: record.entrypointSha256,
        manifestRevision,
        manifestSha256: record.manifestSha256,
        provenanceSha256: record.provenanceSha256,
        root: record.root,
      })
    )
    .digest("hex")}`;
  return {
    activationId,
    canonicalManifestJson: nextCanonical,
    manifestRevision,
    recordJson: JSON.stringify(nextRecord),
    changed: nextCanonical !== canonicalJson(oldManifest) ||
      (record.manifest !== undefined && canonicalJson(recordManifest) !== canonicalJson(record.manifest)),
    oldCanonicalManifestJson: canonicalManifestJson,
  };
}

export function rewriteRetiredSourceFieldManifest(json: string): string {
  const manifest = JSON.parse(json) as Record<string, unknown>;
  const rewritten = withoutRetiredField(manifest);
  return canonicalJson(rewritten) === canonicalJson(manifest) ? json : canonicalJson(rewritten);
}
