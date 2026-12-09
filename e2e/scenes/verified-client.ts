// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const origin = "https://field-journal.example"

export const verifiedSceneClient = {
  client_id: `${origin}/client.json`,
  client_name: "Field Journal Assistant",
  grant_types: ["authorization_code"],
  redirect_uris: [`${origin}/callback`],
  token_endpoint_auth_method: "none",
}

// Replace only the network. The server still validates the HTTPS URL, resolved
// address, document, and redirect URI before it can display a verified domain.
export const verifiedSceneClientTransport = {
  dnsLookupImpl: async (hostname: string) => hostname === new URL(origin).hostname ? [{ address: "93.184.216.34" }] : [],
  fetchImpl: async (input: unknown) => String(input) === verifiedSceneClient.client_id
    ? Response.json(verifiedSceneClient)
    : new Response(null, { status: 404 }),
}
