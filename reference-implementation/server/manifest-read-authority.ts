// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Current-manifest authority for all read boundaries. */
export class ManifestReadAuthorityError extends Error {
  readonly code = "stream_not_declared";
  readonly statusCode = 404;

  constructor(stream: string | null) {
    super(
      stream
        ? `Stream '${stream}' is not declared by the current manifest`
        : "A current manifest is required to authorize this read"
    );
    this.name = "ManifestReadAuthorityError";
  }
}

type ManifestLike = { readonly streams?: readonly { readonly name?: unknown }[] } | null | undefined;
export type ManifestReadActor = "client" | "owner" | "internal";

export interface ManifestReadAuthorityOptions {
  readonly actor?: ManifestReadActor;
  /** Owner search filters are discovery filters, not an authority claim. */
  readonly ownerUnknownStream?: "empty" | "reject";
}

function declaredNames(manifest: ManifestLike): Set<string> {
  if (manifest === null || manifest === undefined || !Array.isArray(manifest.streams)) {
    throw new ManifestReadAuthorityError(null);
  }
  return new Set(
    manifest.streams.flatMap((entry) => (typeof entry?.name === "string" && entry.name ? [entry.name] : []))
  );
}

export function assertManifestReadAuthority(
  manifest: ManifestLike,
  stream: string,
  options: ManifestReadAuthorityOptions = {}
): void {
  const declared = declaredNames(manifest);
  if (!(declared.has(stream) || (options.actor === "owner" && options.ownerUnknownStream === "empty"))) {
    throw new ManifestReadAuthorityError(stream);
  }
}

/**
 * The granted streams the current manifest still declares. A connector that stops declaring a stream does not take
 * the rest of the grant down with it: the dropped stream is left out and stays unreadable, and the other streams
 * keep working. A grant whose named streams were all dropped, or a request that names a granted stream the manifest
 * no longer declares, is still a closed rejection, never an empty list. A grant that names no streams returns an
 * empty list without reading the manifest.
 */
export function declaredGrantedStreams<S extends { readonly name?: unknown }>(
  manifest: ManifestLike,
  grant: { readonly streams?: readonly S[] } | null | undefined,
  requestedStreams: readonly string[] | null | undefined
): S[] {
  const granted = grant?.streams ?? [];
  // A grant with no streams authorizes nothing to check, so it reads as empty even when the manifest is missing.
  if (granted.length === 0) return [];
  const declared = declaredNames(manifest);
  const kept = granted.filter((entry) => typeof entry?.name === "string" && declared.has(entry.name));
  for (const stream of requestedStreams ?? []) {
    if (!declared.has(stream) && granted.some((entry) => entry?.name === stream)) {
      throw new ManifestReadAuthorityError(stream);
    }
  }
  const firstDropped = granted.find((entry) => typeof entry?.name === "string" && !declared.has(entry.name));
  if (kept.length === 0 && firstDropped) {
    throw new ManifestReadAuthorityError(firstDropped.name as string);
  }
  return kept;
}

export function assertOwnerSearchFilterAuthority(
  manifest: ManifestLike,
  streams: readonly string[] | null | undefined
): void {
  for (const stream of streams ?? []) {
    assertManifestReadAuthority(manifest, stream, { actor: "owner", ownerUnknownStream: "empty" });
  }
}
