"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";

/**
 * Where a failed run-start stopped.
 *
 * - `before_server`: the request never reached the reference server (DNS /
 *   connection failure). The run definitely did not start; a plain retry is
 *   safe and the deployment may be down.
 * - `after_server`: the reference server responded with an error. The run
 *   probably did not start, but the failure is the server's, not the network's
 *   — the message carries the server's own reason.
 *
 * The dashboard renders different copy per phase so the owner knows whether to
 * check their deployment (before) or read the server's reason (after), instead
 * of a single opaque "error".
 */
export type RunStartFailurePhase = "before_server" | "after_server";

export type RunNowResult =
  | { ok: true; run_id: string; trace_id: string }
  | { ok: false; reason: "already_running"; run_id?: string; message: string }
  /**
   * The reference needs a working catalog install to run this connector.
   * `connector_id` is the bare key the owner
   * install route accepts, so the UI can offer to reinstall it in place.
   */
  | { ok: false; reason: "connector_not_installed" | "connector_install_invalid"; connector_id: string; message: string }
  | { ok: false; reason: "saved_key"; message: string }
  | { ok: false; reason: "error"; phase: RunStartFailurePhase; reached_server: boolean; message: string };

export interface RunConnectorNowOptions {
  force?: boolean;
  retryOlderItems?: boolean;
}

const ALREADY_ACTIVE_RE = /already.*active/i;
const RUN_ALREADY_ACTIVE_RE = /run_already_active/i;
const RUN_ID_MATCH_RE = /\brun[_:][A-Za-z0-9]+/;
const CONNECTION_ID_MATCH_RE = /'?\bcin_[A-Za-z0-9_-]+'?/g;

/** Server action: start a connector run. Designed to never throw — the UI
 *  uses the discriminated-union return to render a toast/badge.
 *
 *  Crucially, this preserves connection context (the caller still holds the
 *  connector/connection id and its row) and reports *whether the request
 *  reached the server*. A run-start failure must surface as a row-local toast,
 *  never fall through to the dashboard route error boundary. */
export async function runConnectorNowAction(
  connectorId: string,
  connectionId?: string | null,
  options: RunConnectorNowOptions = {}
): Promise<RunNowResult> {
  // Loaded here, not at the top: Home and the source pages import this file for the button, and the
  // server-only modules below must not load wherever that button is rendered outside Next (tests).
  const { CONNECTOR_NOT_INSTALLED_CODE, runNowRejectionFromError } = await import("../lib/connector-implementation.ts");
  const { runConnectionNow, runConnectorNow } = await import("../lib/operator-runs.ts");
  const { ReferenceServerUnreachableError } = await import("../lib/owner-token.ts");
  try {
    const runOptions = { force: options.force === true };
    const body = (await (connectionId
      ? runConnectionNow(connectionId, {
          ...runOptions,
          ...(options.retryOlderItems === true ? { retryOlderItems: true } : {}),
          runAdmission: "setup",
        })
      : runConnectorNow(connectorId, runOptions))) as {
      run_id?: string;
      trace_id?: string;
    };
    revalidatePath("/data-sources");
    revalidatePath(`/data-sources/${encodeURIComponent(connectionId ?? connectorId)}`);
    return {
      ok: true,
      run_id: body.run_id ?? "",
      trace_id: body.trace_id ?? body.run_id ?? "",
    };
  } catch (err) {
    // Transport failure: the fetch never completed, so the reference server
    // never saw the request. Report it as such (the run was not started) and
    // give a deployment-status / retry hint instead of a raw network string.
    if (err instanceof ReferenceServerUnreachableError) {
      return {
        message:
          "Couldn’t reach the reference server, so the sync was not started. Check the deployment is running, then retry.",
        ok: false,
        phase: "before_server",
        reached_server: false,
        reason: "error",
      };
    }
    const { savedKeyRefusalWords, isSavedKeyRefusal } = await import("../lib/connection-evidence.ts");
    // Typed refusal: no implementation can run this connector. Branch on the
    // envelope code, never the message, and hand back plain copy plus the key
    // the install action needs.
    const rejection = runNowRejectionFromError(err);
    if (rejection.code === CONNECTOR_NOT_INSTALLED_CODE) {
      return {
        connector_id: rejection.connectorId ?? connectorId,
        message: "This data source isn’t installed on this server yet, so it can’t sync.",
        ok: false,
        reason: "connector_not_installed",
      };
    }
    if (isSavedKeyRefusal(rejection.code)) {
      // What the source saved, for the word to use. Unread, the words name sign-in details.
      const { listConnectorSummaries } = await import("../lib/ref-client.ts");
      const saved = connectionId
        ? await listConnectorSummaries({ connectionRouteId: connectionId }).then((list) => list.data[0], () => undefined)
        : undefined;
      return { message: savedKeyRefusalWords(saved), ok: false, reason: "saved_key" };
    }
    // A connection's id means nothing to a person, so no message carries one.
    const message = (err instanceof Error ? err.message : String(err)).replace(CONNECTION_ID_MATCH_RE, "this data source");
    // A developer-local source can produce the same code. Reinstalling a
    // catalog release only repairs the managed install.
    if (rejection.code === "connector_install_invalid" && message.startsWith("Active connector install is invalid for ")) {
      return {
        connector_id: rejection.connectorId ?? connectorId,
        message: "DataConnect couldn’t verify the installed files.",
        ok: false,
        reason: "connector_install_invalid",
      };
    }
    // The controller's 409 surfaces as a thrown Error with message like
    // "Connector already has an active run: run_123…".
    if (ALREADY_ACTIVE_RE.test(message) || RUN_ALREADY_ACTIVE_RE.test(message)) {
      const match = message.match(RUN_ID_MATCH_RE);
      return {
        message: "Sync already in progress.",
        ok: false,
        reason: "already_running",
        run_id: match?.[0],
      };
    }
    // Everything after the transport-failure branch came from the reference
    // server. Keep the server envelope text and mark it separately from a
    // before-server failure so the row can stay local and tell the owner where
    // the failure occurred.
    return { message, ok: false, phase: "after_server", reached_server: true, reason: "error" };
  }
}
