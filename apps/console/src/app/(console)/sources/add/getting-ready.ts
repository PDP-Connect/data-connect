// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface InstallTarget {
  readonly connectorId: string;
  readonly digest: string;
}

export type GettingReadyOutcome =
  | { readonly href: string; readonly kind: "ready" }
  | { readonly kind: "blocked" }
  | { readonly kind: "disk-space" | "download-failed" | "install-failed" | "release-changed" | "unconfirmed" }
  /** `reason` is the sentence that says what was refused. */
  | { readonly kind: "download-refused"; readonly reason: string };

export type ReadinessCheck =
  | { readonly href: string; readonly state: "ready" }
  | { readonly state: "install"; readonly target: InstallTarget }
  | { readonly state: "waiting" | "retry" | "blocked" };

export interface GettingReadyDeps {
  readonly check: () => Promise<ReadinessCheck>;
  /** On a user retry, read the current state before using any install target. */
  readonly checkFirst?: boolean;
  readonly needsInstall: boolean;
  readonly install: (target?: InstallTarget) => Promise<{ ok: true } | { diskSpace?: boolean; downloadFailed?: boolean; refused?: boolean; releaseChanged?: boolean; message?: string; ok: false }>;
  readonly onChecking?: () => void;
  readonly intervalMs?: number;
  readonly maxWaitMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export const GETTING_READY_INTERVAL_MS = 1500;
/** Past the server's own five minute install limit would hide a real failure; two minutes after install is enough to register. */
export const GETTING_READY_MAX_WAIT_MS = 120_000;

export async function getServiceReady(deps: GettingReadyDeps): Promise<GettingReadyOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const intervalMs = deps.intervalMs ?? GETTING_READY_INTERVAL_MS;
  const maxWaitMs = deps.maxWaitMs ?? GETTING_READY_MAX_WAIT_MS;
  try {
    const first = deps.checkFirst ? await deps.check() : null;
    if (first?.state === "ready") return { href: first.href, kind: "ready" };
    if (first?.state === "retry") return { kind: "unconfirmed" };
    if (first?.state === "blocked") return { kind: "blocked" };
    if (first?.state === "install" || (!first && deps.needsInstall)) {
      const installed = await deps.install(first?.target);
      if (!installed.ok) {
        if (installed.releaseChanged) {
          return { kind: "release-changed" };
        }
        if (installed.diskSpace) return { kind: "disk-space" };
        if (installed.refused && installed.message) return { kind: "download-refused", reason: installed.message };
        return { kind: installed.downloadFailed ? "download-failed" : "install-failed" };
      }
    }
    deps.onChecking?.();
    const startedAt = now();
    let result = first?.state === "waiting" ? first : await deps.check();
    for (;;) {
      if (result.state === "ready") return { href: result.href, kind: "ready" };
      if (result.state === "blocked") return { kind: "blocked" };
      if (result.state === "retry" || now() - startedAt >= maxWaitMs) return { kind: "unconfirmed" };
      await sleep(intervalMs);
      result = await deps.check();
    }
  } catch {
    return { kind: "unconfirmed" };
  }
}
