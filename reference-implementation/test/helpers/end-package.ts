// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The owner ends a whole package the way the package page does: each of its permissions by id, each answered. */
export async function endPackage(asUrl: string, packageId: string): Promise<Response> {
  const detail = (await (await fetch(`${asUrl}/_ref/grant-packages/${encodeURIComponent(packageId)}`)).json()) as {
    children: { grant_id: string }[];
  };
  const grantIds = detail.children.map((child) => child.grant_id);
  return fetch(`${asUrl}/_ref/access-endings`, {
    body: JSON.stringify({
      action: "revoke",
      grant_ids: grantIds,
      dispositions: Object.fromEntries(grantIds.map((grantId) => [grantId, "keep"])),
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}
