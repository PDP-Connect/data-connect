// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "server-only";

import { unstable_rethrow } from "next/navigation";
import { LEGACY_POLYFILL_OWNER_CLIENT_ID } from "pdpp-reference-implementation/reference-local-defaults";
import { listOwnerIssuedClients } from "../lib/ref-client.ts";
import { loadOwnerSessionInventory } from "../settings/owner-sessions-data.ts";
import { type AppAccess, pendingApprovalAppName } from "./app-access.ts";
import { presentAppRegistrations } from "./app-presentation.ts";

export interface FullAccessToken {
  id: string;
  createdAt: string;
  issuedClientId?: string;
}

export interface FullAccessApp {
  id: string;
  name: string;
  tokens: FullAccessToken[];
  approvalId?: string;
}

export async function loadFullAccess(demo?: string) {
  if (demo) return { apps: [], incomplete: false, isMember: false };
  const [clients, session] = await Promise.all([
    listOwnerIssuedClients().catch((error) => { unstable_rethrow(error); return null; }),
    loadOwnerSessionInventory("/apps").catch((error) => { unstable_rethrow(error); return null; }),
  ]);
  const apps = new Map<string, FullAccessApp>();
  const covered = new Set<string>();
  for (const client of clients?.data ?? []) {
    if (!client.full_access_tokens?.length) continue;
    const tokens = client.full_access_tokens.map((token) => ({ ...token, issuedClientId: client.client_id }));
    for (const token of tokens) covered.add(token.id);
    apps.set(client.client_id, {
      id: client.client_id,
      name: pendingApprovalAppName(client.client_name, "Unnamed app"),
      tokens,
    });
  }
  for (const bearer of session?.bearers ?? []) {
    if (covered.has(bearer.id) || bearer.internal === true || bearer.clientId === LEGACY_POLYFILL_OWNER_CLIENT_ID) continue;
    const id = bearer.clientId ?? bearer.id;
    const app = apps.get(id) ?? { id, name: pendingApprovalAppName(bearer.label, "Unnamed app"), tokens: [] };
    app.tokens.push({ id: bearer.id, createdAt: bearer.createdAt });
    apps.set(id, app);
  }
  return {
    apps: [...apps.values()],
    incomplete: !clients || clients.has_more === true || !session || session.enabled === false ||
      clients.data.some((client) => client.active_token_count > 0 && client.full_access_tokens === undefined),
    isMember: session?.isAdmin !== true,
  };
}

export function groupFullAccess(full: readonly FullAccessApp[], approvals: readonly AppAccess[]) {
  const idsWithFullAccess = new Set(full.map((app) => app.id));
  const stoppedWithFullAccess = approvals.filter((app) =>
    app.state === "stopped" && app.clientIds.some((id) => idsWithFullAccess.has(id)));
  const reading = approvals.filter((app) => app.state === "reading");
  const groups = presentAppRegistrations(reading);
  const groupByApp = new Map(groups.flatMap((group) =>
    [group.hrefId, ...group.earlier.map((app) => app.hrefId)].map((id) => [id, group] as const)));
  const fullRows = new Map<string, FullAccessApp>();
  const promoted = new Set(stoppedWithFullAccess.map((app) => app.hrefId));
  for (const access of full) {
    const approved = reading.find((app) => app.clientIds.includes(access.id));
    const group = approved && groupByApp.get(approved.hrefId);
    if (!group) {
      fullRows.set(`client:${access.id}`, access);
      continue;
    }
    const id = group.hrefId;
    const key = `approval:${id}`;
    const existing = fullRows.get(key);
    if (existing) {
      existing.tokens.push(...access.tokens);
    } else {
      const primary = reading.find((app) => app.hrefId === id);
      fullRows.set(key, { ...access, name: primary?.name ?? access.name, approvalId: id, tokens: [...access.tokens] });
    }
    promoted.add(id);
    for (const earlier of group.earlier) promoted.add(earlier.hrefId);
  }
  return { rows: [...fullRows.values()], promoted };
}

export const fullAccessDetailId = (id: string) => `full-access-${id}`;
