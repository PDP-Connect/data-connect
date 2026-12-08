// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure link-shape helpers for the connection setup-status page.
 *
 * Extracted from page.tsx so the retry/setup href logic is unit-testable
 * without importing a Next.js page module (JSX, `notFound()`, etc.) into
 * `node:test`. See connect-status-links.test.ts for the regression coverage
 * this closes: `setupHref` for a static-secret connection MUST carry
 * `connection_id` so the "Re-enter credential and retry" CTA lands on the
 * existing connection's REPLACE flow, not a brand-new draft.
 */

import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import { BROWSER_SESSION_CONNECTION_PARAM } from "../../browser-session/browser-session-query.ts";

export interface ConnectStatusLinkStatus {
  readonly connection_id: string;
  readonly connector_id: string;
  readonly setup_kind: string;
  readonly status: string;
}

export function setupHref(status: ConnectStatusLinkStatus, { repair = false } = {}): string {
  const encoded = encodeURIComponent(status.connector_id);
  if (status.status === "revoked") {
    return `${dashboardRoutes.section.addSource}/${encoded}`;
  }
  if (status.setup_kind === "unknown") {
    return sourceDetailHref(status);
  }
  if (status.setup_kind === "manual_upload") {
    return `/connect/manual-upload/${encoded}?connection_id=${encodeURIComponent(status.connection_id)}`;
  }
  if (status.setup_kind === "browser_session") {
    if (repair && status.status === "active") {
      const params = new URLSearchParams({ [BROWSER_SESSION_CONNECTION_PARAM]: status.connection_id });
      return `/connect/browser-session/${encoded}?${params.toString()}`;
    }
    const params = new URLSearchParams({
      [BROWSER_SESSION_CONNECTION_PARAM]: status.connection_id,
      draft: status.status === "draft" ? "1" : "0",
    });
    return `/connect/browser-session/${encoded}/launch?${params.toString()}`;
  }
  // Static-secret retry MUST target the existing connection (connection_id
  // present) so the static-secret page renders `replaceStaticSecretCredentialAction`
  // (preserves connection_id, history, schedule, records, and — critically —
  // admits a run against a draft row via runAdmission: "setup"). Omitting
  // connection_id here sends the owner to `createStaticSecretConnectionAction`
  // instead, which mints an unrelated second draft and orphans this one
  // forever — the exact deadlock this helper exists to prevent.
  const params = new URLSearchParams({ connection_id: status.connection_id });
  return `/connect/static-secret/${encoded}?${params.toString()}`;
}

export function sourceDetailHref(status: Pick<ConnectStatusLinkStatus, "connection_id" | "connector_id">): string {
  const params = new URLSearchParams({ connection_id: status.connection_id });
  return `${dashboardRoutes.connector(status.connector_id)}?${params.toString()}`;
}

export function sourceRecordsHref(status: Pick<ConnectStatusLinkStatus, "connection_id">): string {
  const params = new URLSearchParams({ connection: status.connection_id });
  return `/explore?${params.toString()}`;
}


export function resultHref(connectionId: string, runId?: string, { retryFailed = false } = {}): string {
  const params = new URLSearchParams();
  if (runId) {
    params.set("run_id", runId);
  }
  if (retryFailed) {
    params.set("retry", "failed");
  }
  const query = params.toString();
  return `/connect/status/${encodeURIComponent(connectionId)}${query ? `?${query}` : ""}`;
}
