// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";
import { fullAccessTokensOf } from "../../apps/app-access.ts";
import { listOwnerIssuedClients } from "../../lib/ref-client.ts";
import { loadOwnerSessionInventory } from "../../settings/owner-sessions-data.ts";
import { tokenGroups } from "./token-model.ts";
export async function loadTokenGroups() {
  const [clients, inventory] = await Promise.all([listOwnerIssuedClients(), loadOwnerSessionInventory()]);
  const fullAccessClients = clients.data.flatMap((client) => {
    const fullAccessTokens = fullAccessTokensOf(client);
    return fullAccessTokens.length ? [{ ...client, active_token_count: fullAccessTokens.length }] : [];
  });
  const details = Object.fromEntries(fullAccessClients.map((client) => [
    client.client_id,
    fullAccessTokensOf(client).map(({ id, createdAt }) => ({ token_id_public: id, created_at: createdAt })),
  ]));
  return tokenGroups(fullAccessClients, details, inventory.bearers);
}
