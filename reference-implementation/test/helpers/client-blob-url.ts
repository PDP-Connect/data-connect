// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The file link an app builds for a blob when it holds a token but no record that names the blob: the app reads its
 * own stream list for the instance handle it was given, then asks for the blob in that instance. (An app with a
 * record uses the record's own `fetch_url`.) Core, "Get a blob": every blob request names the instance.
 */
export async function clientBlobUrl(rsUrl: string, token: string, blobId: string): Promise<string> {
  const listed = await fetch(`${rsUrl}/v1/streams`, { headers: { Authorization: `Bearer ${token}` } });
  const body = (await listed.json()) as { data?: { instance_id?: string }[] };
  const handle = body.data?.find((row) => typeof row.instance_id === "string")?.instance_id;
  if (!handle) {
    throw new Error(`no instance handle in the stream list: ${JSON.stringify(body)}`);
  }
  return `${rsUrl}/v1/blobs/${encodeURIComponent(blobId)}?instance_id=${encodeURIComponent(handle)}`;
}
