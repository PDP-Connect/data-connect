// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The link of one search hit. It names the connection that holds the record, because a source can have several
 * accounts and a record read must name one. For an app, `projectClientSearchHit` turns that stored id into the
 * app's own `instance_id`.
 */
export function searchRecordUrl(hit: {
  readonly connectorId: string;
  readonly connectorInstanceId?: string | null;
  readonly isOwner: boolean;
  readonly recordKey: string;
  readonly stream: string;
}): string {
  const query = new URLSearchParams({
    ...(hit.isOwner ? { connector_id: hit.connectorId } : {}),
    ...(hit.connectorInstanceId ? { connection_id: hit.connectorInstanceId } : {}),
  }).toString();
  const path = `/v1/streams/${encodeURIComponent(hit.stream)}/records/${encodeURIComponent(hit.recordKey)}`;
  return query ? `${path}?${query}` : path;
}
