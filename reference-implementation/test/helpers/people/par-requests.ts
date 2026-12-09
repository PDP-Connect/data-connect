// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ActingClient } from "./actors.ts";
import { gmailManifest } from "./world.ts";

/** One app request body and the calls that push it to a server without a signed-in person. */
export function detail(
  instanceId: string | null,
  purpose: string,
  sourceId = gmailManifest().source.id,
) {
  return {
    access_mode: "continuous",
    purpose_code: "https://pdpp.dev/purpose/personalization",
    purpose_description: purpose,
    source: { id: sourceId, kind: "connector" },
    streams: [{ fields: ["id"], ...(instanceId ? { instance_ids: [instanceId] } : {}), name: "messages" }],
    type: "https://pdpp.dev/data-access",
  };
}

export async function push(client: Pick<ActingClient, "as">, instanceId: string | null, purpose: string): Promise<string> {
  const response = await client.as("/oauth/par", {
    body: { authorization_details: [detail(instanceId, purpose)], client_id: "longview" },
    method: "POST",
  });
  assert.equal(response.status, 201, response.text);
  const requestUri = (response.body as { request_uri?: unknown }).request_uri;
  assert.equal(typeof requestUri, "string");
  return requestUri as string;
}

export async function list(client: Pick<ActingClient, "as">) {
  const response = await client.as("/_ref/approvals");
  assert.equal(response.status, 200, response.text);
  return (
    response.body as {
      data: Array<{ approval_id: string; grant_preview: { purpose_description: string | null } | null }>;
    }
  ).data;
}


export async function pushDevice(
  client: Pick<ActingClient, "as">,
  resource: string,
  details: ReturnType<typeof detail>[],
): Promise<void> {
  const response = await client.as("/oauth/device_authorization", {
    body: new URLSearchParams({
      authorization_details: JSON.stringify(details),
      client_id: "longview",
      resource: `${resource}/mcp`,
    }),
    method: "POST",
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(typeof (response.body as { device_code?: unknown }).device_code, "string");
}

