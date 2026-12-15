// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The read URL the server puts on a record's `blob_ref`. A blob id is unique only within one instance, so the URL
 * names the instance (Core, "Get a blob"): the instance id of the token that reads it (the app's handle for a client
 * token, the stored id for an owner token). With no instance the URL is the bare form older replies carried.
 */
export function blobFetchUrl(blobId: string, instanceId: string | null): string {
  const base = `/v1/blobs/${encodeURIComponent(blobId)}`;
  return instanceId ? `${base}?instance_id=${encodeURIComponent(instanceId)}` : base;
}
