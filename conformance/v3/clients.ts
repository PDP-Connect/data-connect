// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Registers the client apps the checks ask as, before the server starts, through the product's own store of
// pre-registered clients. Their ids match `identityClients` in parts/clients.json.
// Usage: node --import tsx clients.ts DATABASE_PATH REDIRECT_URI

import { seedPreRegisteredClients } from "../../reference-implementation/server/auth.ts";
import { closeDb, initDb } from "../../reference-implementation/server/db.ts";

const [databasePath, redirectUri] = process.argv.slice(2);
if (!(databasePath && redirectUri)) {
  throw new Error("usage: clients.ts DATABASE_PATH REDIRECT_URI");
}

initDb(databasePath);
try {
  await seedPreRegisteredClients([
    {
      client_id: "conformance-identity-nameless",
      metadata: { redirect_uris: [redirectUri], token_endpoint_auth_method: "none" },
    },
    {
      client_id: "conformance-identity-named",
      metadata: {
        client_name: "Registered Requester",
        logo_uri: "https://logo.example.com/registered-requester.png",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      },
    },
    {
      // The app whose access the owner ends a few seconds after approval (`clients` "expiry" in parameters.base.json).
      client_id: "lifecycle_expiry",
      metadata: { grant_types: ["authorization_code", "refresh_token"], redirect_uris: [redirectUri], token_endpoint_auth_method: "none" },
    },
  ]);
} finally {
  closeDb();
}
