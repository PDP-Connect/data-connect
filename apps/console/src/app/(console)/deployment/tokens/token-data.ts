// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";
import { listOwnerIssuedClients } from "../../lib/ref-client.ts";
import { loadOwnerSessionInventory } from "../../settings/owner-sessions-data.ts";
import { tokenGroups } from "./token-model.ts";
export async function loadTokenGroups() {
  const [clients, inventory] = await Promise.all([listOwnerIssuedClients(), loadOwnerSessionInventory()]);
  const fullAccessClients = clients.data.flatMap((client) =>
    !client.full_access_only && client.full_access_tokens?.length ? [{ ...client, active_token_count: client.full_access_tokens.length }] : []);
  const details = Object.fromEntries(fullAccessClients.map((client) => [
    client.client_id,
    (client.full_access_tokens ?? []).map(({ id, createdAt }) => ({ token_id_public: id, created_at: createdAt })),
  ]));
  return tokenGroups(fullAccessClients, details, inventory.bearers);
}
