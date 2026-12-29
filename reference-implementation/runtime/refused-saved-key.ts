// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a run does with the saved key of its connection when the provider refuses that key: it marks the key
 * `rejected`, so no later run uses it and the person can save a different one.
 *
 * Every path that launches a connector uses this one rule: the controller, and the scheduler's direct launch.
 */

import { type ConnectorManifestLike, isSignInCapture } from "../server/connection-setup-plan.ts";
import type { ConnectorInstanceCredentialStore } from "../server/stores/connector-instance-credential-store.ts";

/** The part of the credential store this rule needs. */
export type SavedKeyStore = Pick<ConnectorInstanceCredentialStore, "getMetadata" | "markRejected">;

interface EndedRun {
  /** What the run got from the saved key; empty when the run used none. */
  readonly env: Readonly<Record<string, string>> | null;
  readonly result: { readonly connector_error?: { readonly code?: unknown; readonly message?: unknown } | null };
}

/** Marks the key the run used, if this ending says that the provider refused it. */
export type MarkKeyIfRefused = (run: EndedRun) => Promise<void>;

/**
 * Notes which key is saved. An optional extra is never marked: a refusal speaks of the source's sign-in. Call it before the run reads the key: a key saved later, while the run is going, is
 * then a different one and is never marked.
 *
 * The run itself never depends on this. A store that cannot be read or written is reported to `warn`, and the key
 * keeps its state.
 */
export async function noteSavedKey(
  store: SavedKeyStore | null | undefined,
  connectorInstanceId: string,
  manifest: ConnectorManifestLike | null | undefined,
  warn: (message: string) => void
): Promise<MarkKeyIfRefused> {
  const report = (err: unknown) => warn(err instanceof Error ? err.message : String(err));
  let saved: Awaited<ReturnType<SavedKeyStore["getMetadata"]>> = null;
  try {
    // Only the two facts the rule needs are read, so a manifest that lacks a label still answers.
    const capture = manifest?.setup?.credential_capture;
    const extra = capture && !isSignInCapture({ kind: capture.kind ?? "", required: capture.required !== false });
    saved = extra ? null : ((await store?.getMetadata(connectorInstanceId)) ?? null);
  } catch (err) {
    report(err);
  }
  return async ({ env, result }) => {
    const error = result.connector_error;
    // The code is the connector's statement that the provider refused the key. A recovery hint is only its
    // suggestion of what to do next, and the runtime must not act on one (Collection Profile, Section 5.11).
    if (!(store && saved && env && Object.keys(env).length > 0 && error?.code === "credential_rejected")) {
      return;
    }
    try {
      await store.markRejected({
        connectorInstanceId,
        fingerprint: saved.fingerprint,
        reason: typeof error.message === "string" ? error.message : null,
        rejectedAt: new Date().toISOString(),
      });
    } catch (err) {
      report(err);
    }
  };
}
